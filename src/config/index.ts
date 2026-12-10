import dotenv from 'dotenv';
dotenv.config();

/** A whole number from the environment, kept inside sensible bounds; the fallback when unset or not a number. */
function wholeNumber(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name]);
  if (process.env[name] === undefined || process.env[name] === '' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export const config = {
  env: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT || '3000', 10),

  db: {
    url: process.env.DATABASE_URL!,
  },

  jwt: {
    secret: process.env.JWT_SECRET || 'dev-secret',
    refreshSecret: process.env.JWT_REFRESH_SECRET || 'dev-refresh-secret',
    expiresIn: process.env.JWT_EXPIRES_IN || '15m',
    refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '7d',
  },

  otp: {
    expiryMinutes: parseInt(process.env.OTP_EXPIRY_MINUTES || '10', 10),
  },

  paystack: {
    secretKey: process.env.PAYSTACK_SECRET_KEY || '',
    publicKey: process.env.PAYSTACK_PUBLIC_KEY || '',
    // Only ever changed by tests, which point it at a stand-in server.
    apiUrl: (process.env.PAYSTACK_API_URL || 'https://api.paystack.co').replace(/\/+$/, ''),
  },

  // Rider withdrawals: a rider sends their own earnings to their bank through Paystack Transfers.
  // OFF unless WITHDRAWALS_ENABLED=true; while off, riders are paid by hand as before.
  withdrawals: {
    enabled: process.env.WITHDRAWALS_ENABLED === 'true',
    // An earning can be withdrawn this long after the delivery. Limits what a fake delivery can cash out.
    holdHours: wholeNumber('WITHDRAWAL_HOLD_HOURS', 24, 0, 24 * 30),
    // Smallest withdrawal, in naira. Each one costs a transfer fee, so tiny ones are not worth sending.
    minAmount: wholeNumber('WITHDRAWAL_MIN_NGN', 1000, 100, 1_000_000),
    // Withdrawals one rider can make in any 24 hours.
    perDay: wholeNumber('WITHDRAWALS_PER_DAY', 3, 1, 50),
    // The most one rider can withdraw in any 24 hours, in naira.
    riderDailyLimit: wholeNumber('WITHDRAWAL_RIDER_DAILY_NGN', 100_000, 1000, 100_000_000),
    // The most all riders together can withdraw in any 24 hours, in naira. A brake, in case something goes wrong.
    totalDailyLimit: wholeNumber('WITHDRAWAL_TOTAL_DAILY_NGN', 500_000, 1000, 1_000_000_000),
    // After the bank account changes, withdrawals wait this long.
    accountChangeHoldHours: 24,
  },

  // Rider documents that are plainly wrong (not a camera photo, no face in the selfie, an ID that cannot
  // be read at all, under 18, expired permit) are sent back to the rider by the checker itself, so they
  // never reach the review list. DOCUMENT_AUTO_SEND_BACK=off leaves every submission to a person.
  documentCheck: {
    autoSendBack: process.env.DOCUMENT_AUTO_SEND_BACK !== 'off',
    // After this many automatic send-backs in a row, the next submission goes to a person whatever it
    // looks like, so a rider is never stuck behind a checker that is wrong about them.
    autoSendBackLimit: 2,
  },

  // When the customer pays. On (the default): orders from app 1.1.16 and later go to riders first and
  // the customer pays once a rider has accepted (lib/orderPayment.ts). PAY_AFTER_RIDER=off makes every
  // order pay first again, with no app release. Older app versions always pay first.
  payAfterRider: {
    enabled: process.env.PAY_AFTER_RIDER !== 'off',
    // Minutes the customer has to pay once a rider has accepted, before the rider is let go.
    windowMinutes: wholeNumber('PAY_WINDOW_MINUTES', 10, 2, 60),
    // Minutes an unpaid order looks for a rider before it is closed (nothing was charged).
    findRiderMinutes: wholeNumber('FIND_RIDER_MINUTES', 30, 5, 24 * 60),
  },

  // The customer wallet: money a customer pays in and spends on deliveries (lib/customerWallet.ts).
  // OFF unless CUSTOMER_WALLET=on. It keeps customers' money in two new tables, and the old Render
  // service (see lib/schemaGuard.ts) deletes everything newer than its own schema each time it wakes.
  // Switch it on only once that service is gone.
  customerWallet: {
    enabled: process.env.CUSTOMER_WALLET === 'on',
    minTopUp: wholeNumber('WALLET_MIN_TOPUP_NGN', 100, 50, 100_000),
    maxTopUp: wholeNumber('WALLET_MAX_TOPUP_NGN', 500_000, 1_000, 10_000_000),
  },

  // "Pay after delivery": the customer pays the rider directly (cash or transfer) and the company's
  // commission is taken from the rider's prepaid wallet when the order is delivered
  // (lib/riderWallet.ts). OFF unless PAY_RIDER=on, and only with the wallet on: the rider wallet
  // lives in the same two tables. While it is off, riders have no wallet and no such order is taken.
  payRider: {
    enabled: process.env.PAY_RIDER === 'on' && process.env.CUSTOMER_WALLET === 'on',
    // Below this the rider's app says "Wallet balance is low". (What a rider needs to accept an
    // order is that order's commission, whatever this is set to.)
    lowBalance: wholeNumber('RIDER_WALLET_LOW_NGN', 500, 0, 100_000),
  },

  // The company's cut of each delivery fee, in percent; the rider keeps the rest. It applies to deliveries
  // completed from now on: what a rider earned on an earlier delivery is recorded and never recalculated.
  commissionPercent: wholeNumber('COMMISSION_PERCENT', 10, 0, 50),

  google: {
    mapsApiKey: process.env.GOOGLE_MAPS_API_KEY || '',
  },

  cloudinary: {
    cloudName: process.env.CLOUDINARY_CLOUD_NAME || '',
    apiKey: process.env.CLOUDINARY_API_KEY || '',
    apiSecret: process.env.CLOUDINARY_API_SECRET || '',
    folder: process.env.CLOUDINARY_FOLDER || 'tunnel-express',
    get enabled() {
      return Boolean(this.cloudName && this.apiKey && this.apiSecret);
    },
  },

  pricing: {
    baseFee: parseFloat(process.env.BASE_FEE_NGN || '500'),
    perKmFee: parseFloat(process.env.PER_KM_FEE_NGN || '100'),
    surgeMultiplier: parseFloat(process.env.SURGE_MULTIPLIER || '1.0'),
  },

  cors: {
    origin: process.env.FRONTEND_URL || 'http://localhost:8081',
  },

  termii: {
    apiKey: process.env.TERMII_API_KEY || '',
    senderId: process.env.TERMII_SENDER_ID || 'TunnelXpr',
  },

  smtp: {
    host: process.env.SMTP_HOST || '',
    port: parseInt(process.env.SMTP_PORT || '587', 10),
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.SMTP_FROM || 'Tunnel Express <no-reply@tunnel-xpress.com>',
  },
};
