import { Router, Request, Response } from 'express';
import { AppError } from '../lib/errors';
import { asyncHandler } from '../lib/asyncHandler';
import { authenticate, requireRole } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { riderOptionSchema, walletDefaultPaymentSchema, walletTopUpSchema, walletVerifySchema } from '../schemas';
import { confirmTopUp, requireWallet, saveDefaultPayment, startTopUp, walletHistory, walletSummary } from '../lib/customerWallet';
import { RIDER_TOP_UP_METHODS, requireRiderWallet, riderWalletSummary, saveRiderOption } from '../lib/riderWallet';

// The wallet of whoever is signed in: balance, adding money, history, and the saved choice.
//  - A customer's wallet pays for deliveries (lib/customerWallet.ts).
//  - A rider's wallet pays the company's commission on orders where the customer paid the rider
//    directly (lib/riderWallet.ts).
// Same addresses for both; what comes back depends on who is asking.

const router = Router();

router.use(authenticate);
router.use(requireRole('CUSTOMER', 'RIDER'));
router.use((req, _res, next) => {
  requireWallet();
  if (req.user!.role === 'RIDER') requireRiderWallet();
  next();
});

const isRider = (req: Request) => req.user!.role === 'RIDER';

// ─── BALANCE AND SAVED CHOICE ───────────────────────────

router.get(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const data = isRider(req) ? await riderWalletSummary(req.user!.userId) : await walletSummary(req.user!.userId);
    res.json({ success: true, data });
  })
);

// ─── HISTORY ────────────────────────────────────────────

router.get(
  '/history',
  asyncHandler(async (req: Request, res: Response) => {
    const page = Math.max(1, parseInt(String(req.query.page ?? '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? '30'), 10) || 30));
    const { entries, meta } = await walletHistory(req.user!.userId, page, limit, isRider(req) ? 'RIDER' : 'CUSTOMER');
    res.json({ success: true, data: entries, meta });
  })
);

// ─── ADD MONEY ──────────────────────────────────────────

router.post(
  '/topups',
  validate(walletTopUpSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { amount, method } = req.body;
    if (isRider(req) && !(RIDER_TOP_UP_METHODS as readonly string[]).includes(method)) {
      throw new AppError('Riders fund their wallet by bank transfer, Opay or USSD.', 400);
    }
    res.status(201).json({ success: true, data: await startTopUp(req.user!.userId, amount, method) });
  })
);

router.post(
  '/topups/verify',
  validate(walletVerifySchema),
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user!.userId;
    const result = await confirmTopUp(req.body.reference, userId);
    const wallet = result.status !== 'SUCCESS' ? undefined : isRider(req) ? await riderWalletSummary(userId) : await walletSummary(userId);
    res.json({ success: true, data: { ...result, balance: wallet?.balance } });
  })
);

// ─── SAVED CHOICE ───────────────────────────────────────

// A customer: when and how they pay for new orders.
router.put(
  '/default-payment',
  requireRole('CUSTOMER'),
  validate(walletDefaultPaymentSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { timing, method } = req.body;
    res.json({ success: true, data: await saveDefaultPayment(req.user!.userId, timing, method) });
  })
);

// A rider: paid by customers directly ("Get Paid As You Go"), or by the company ("Daily Payment").
router.put(
  '/rider-option',
  requireRole('RIDER'),
  validate(riderOptionSchema),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await saveRiderOption(req.user!.userId, req.body.option) });
  })
);

export default router;
