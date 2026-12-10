import { Router, Request, Response } from 'express';
import { asyncHandler } from '../lib/asyncHandler';
import { authenticate, requireRole } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { walletDefaultPaymentSchema, walletTopUpSchema, walletVerifySchema } from '../schemas';
import { confirmTopUp, requireWallet, saveDefaultPayment, startTopUp, walletHistory, walletSummary } from '../lib/customerWallet';

// The customer wallet: balance, adding money, history, and the saved payment choice.
// What the wallet does and why is in lib/customerWallet.ts.

const router = Router();

router.use(authenticate);
// Riders do not have this wallet: theirs (prepaid, for the commission) is a different thing.
router.use(requireRole('CUSTOMER'));
router.use((_req, _res, next) => {
  requireWallet();
  next();
});

// ─── BALANCE AND SAVED PAYMENT CHOICE ───────────────────

router.get(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await walletSummary(req.user!.userId) });
  })
);

// ─── HISTORY ────────────────────────────────────────────

router.get(
  '/history',
  asyncHandler(async (req: Request, res: Response) => {
    const page = Math.max(1, parseInt(String(req.query.page ?? '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? '30'), 10) || 30));
    const { entries, meta } = await walletHistory(req.user!.userId, page, limit);
    res.json({ success: true, data: entries, meta });
  })
);

// ─── ADD MONEY ──────────────────────────────────────────

router.post(
  '/topups',
  validate(walletTopUpSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { amount, method } = req.body;
    res.status(201).json({ success: true, data: await startTopUp(req.user!.userId, amount, method) });
  })
);

router.post(
  '/topups/verify',
  validate(walletVerifySchema),
  asyncHandler(async (req: Request, res: Response) => {
    const result = await confirmTopUp(req.body.reference, req.user!.userId);
    const wallet = result.status === 'SUCCESS' ? await walletSummary(req.user!.userId) : undefined;
    res.json({ success: true, data: { ...result, balance: wallet?.balance } });
  })
);

// ─── SAVED PAYMENT CHOICE ───────────────────────────────

router.put(
  '/default-payment',
  validate(walletDefaultPaymentSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { timing, method } = req.body;
    res.json({ success: true, data: await saveDefaultPayment(req.user!.userId, timing, method) });
  })
);

export default router;
