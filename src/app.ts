import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import path from 'path';
import { config } from './config';
import { errorHandler, notFound } from './lib/errors';

// Route imports
import authRoutes from './routes/auth';
import userRoutes from './routes/users';
import deliveryRoutes from './routes/deliveries';
import paymentRoutes, { handlePaystackWebhook } from './routes/payments';
import walletRoutes from './routes/wallet';
import identityRoutes from './routes/identity';
import notificationRoutes from './routes/notifications';
import referralRoutes from './routes/referrals';
import locationRoutes from './routes/locations';
import supportRoutes from './routes/support';
import promoRoutes from './routes/promos';
import uploadRoutes from './routes/uploads';
import adminRoutes from './routes/admin';
import riderRoutes from './routes/riders';
import ratingRoutes from './routes/ratings';
import bankRoutes from './routes/banks';
import geocodeRoutes from './routes/geocode';
import { referralPage, reports } from './routes/public';
import { roadDistanceState } from './lib/roadDistance';
import { noteChange } from './lib/orderPayment';
import { verifyEmailTransport, sendEmail, lastEmailFailure } from './lib/email';

const app = express();

// ─── SECURITY ───────────────────────────────────────────

app.use(helmet());
app.use(cors({
  origin: config.cors.origin === '*' ? true : config.cors.origin,
  credentials: true,
}));

// ─── RATE LIMITING ──────────────────────────────────────

// Behind Render's load balancer: without this, req.ip is the proxy address and
// every client shares ONE rate-limit bucket (one tester can lock out everyone).
app.set('trust proxy', 1);

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 600, // per client IP — the app polls tracking/notifications frequently
  // Riders' position updates are frequent and many riders share one mobile-network address, so they
  // have their own limit per rider (routes/riders.ts) and must not use up the budget that signing in
  // or accepting an order needs.
  skip: (req) => req.method === 'POST' && req.originalUrl.split('?')[0] === '/api/riders/location',
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests, please try again later.' },
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30, // per client IP
  skipSuccessfulRequests: true, // only failed attempts count toward the limit
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many auth attempts, please try again later.' },
});

app.use('/api/', limiter);
app.use('/api/auth/', authLimiter);

// ─── BODY PARSING ───────────────────────────────────────

// Tells the order timers there may be something to check (they leave the database asleep otherwise).
app.use('/api/', (req, _res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') noteChange();
  next();
});

// Paystack webhook needs raw body for signature verification
app.post('/api/webhooks/paystack', express.raw({ type: 'application/json' }), handlePaystackWebhook);

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// ─── STATIC FILES ───────────────────────────────────────

app.use('/uploads', express.static(path.join(__dirname, '../uploads')));

// ─── HEALTH CHECK ───────────────────────────────────────

// ?send=1 sends one real test email to our own sender address (at most once a
// minute) and returns the provider's answer: the token check alone can pass
// while real sends are refused (no credits, sender not verified...).
let lastTestSend = 0;
app.get('/api/health/email', async (req, res) => {
  const r = await verifyEmailTransport();
  let testSend: unknown;
  if (req.query.send === '1') {
    if (Date.now() - lastTestSend < 60_000) testSend = { skipped: 'one test per minute' };
    else {
      lastTestSend = Date.now();
      const m = /<([^>]+)>/.exec(process.env.ZEPTOMAIL_FROM || config.smtp.from || '');
      const to = m ? m[1] : (process.env.ZEPTOMAIL_FROM || config.smtp.from || '').trim();
      testSend = to ? await sendEmail({ to, subject: 'Tunnel Express email check', text: 'Email sending works.' }) : { skipped: 'no sender address' };
    }
  }
  res.status(r.ok ? 200 : 503).json({ success: r.ok, ...r, lastFailure: lastEmailFailure, testSend });
});

app.get('/api/health', (_req, res) => {
  res.json({
    success: true,
    message: 'Tunnel Express API is running',
    env: config.env,
    // Which of the new payment features are open (no secrets: the app shows the same to everyone).
    wallet: config.customerWallet.enabled,
    payRider: config.payRider.enabled,
    // Prices use the distance by road: 'on', or 'off'/'failing' when it is being estimated.
    roadDistance: roadDistanceState(),
    // Which commit is running (Render sets this), so a deploy can be checked from outside.
    version: (process.env.RENDER_GIT_COMMIT || 'local').slice(0, 7),
    timestamp: new Date().toISOString(),
  });
});

// ─── API ROUTES ─────────────────────────────────────────

app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/deliveries', deliveryRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/wallet', walletRoutes);
app.use('/api/identity', identityRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/referrals', referralRoutes);
app.use('/api/locations', locationRoutes);
app.use('/api/support', supportRoutes);
app.use('/api/promos', promoRoutes);
app.use('/api/uploads', uploadRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/riders', riderRoutes);
app.use('/api/ratings', ratingRoutes);
app.use('/api/banks', bankRoutes);
app.use('/api/geocode', geocodeRoutes);
// Opened in a browser, with no sign-in: the earnings report file and the referral link's page.
app.use('/api/reports', reports);
app.use('/r', referralPage);

// ─── ERROR HANDLING ─────────────────────────────────────

app.use(notFound);
app.use(errorHandler);

export default app;
