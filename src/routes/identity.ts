import { Router, Request, Response } from 'express';
import prisma from '../lib/prisma';
import { AppError } from '../lib/errors';
import { asyncHandler } from '../lib/asyncHandler';
import { authenticate, requireRole } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { identitySubmitSchema } from '../schemas';
import { notifyAdmins } from '../socket';
import { cleanNin, forCustomerApp, looksLikeNin, ninHash, sealNin } from '../lib/identity';

// A customer's identity check: they send their NIN, staff approve or reject it in the admin
// (routes/admin.ts). Riders have their own, fuller check under /riders/verification.

const router = Router();
router.use(authenticate, requireRole('CUSTOMER'));

// A day's worth of tries: enough for honest typing mistakes, too few for guessing someone's number.
const MAX_TRIES_A_DAY = 5;
const DAY = 24 * 60 * 60 * 1000;

router.get(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const check = await prisma.customerVerification.findUnique({ where: { userId: req.user!.userId } });
    res.json({ success: true, data: forCustomerApp(check) });
  })
);

router.post(
  '/',
  validate(identitySubmitSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user!.userId;
    const nin = cleanNin(req.body.nin);
    if (!looksLikeNin(nin)) throw new AppError('A NIN has 11 digits. Please check the number and try again.', 400);

    const mine = await prisma.customerVerification.findUnique({ where: { userId } });
    if (mine?.status === 'APPROVED') throw new AppError('Your account is already verified.', 400);
    if (mine?.status === 'PENDING') throw new AppError('Your NIN is already under review. We will tell you as soon as it is done.', 409);

    const recent = mine && Date.now() - mine.submittedAt.getTime() < DAY;
    if (mine && recent && mine.attempts >= MAX_TRIES_A_DAY) {
      throw new AppError('That is too many tries for one day. Please try again tomorrow, or contact support.', 429);
    }

    const hash = ninHash(nin);
    const taken = await prisma.customerVerification.findFirst({
      where: { ninHash: hash, userId: { not: userId }, status: { in: ['PENDING', 'APPROVED'] } },
      select: { id: true },
    });
    if (taken) throw new AppError('This NIN is already linked to another account. If it is yours, please contact support.', 409);

    const fresh = { status: 'PENDING' as const, idType: 'NIN', ninCipher: sealNin(nin), ninHash: hash, ninLast4: nin.slice(-4), rejectionReason: null, submittedAt: new Date(), reviewedAt: null };
    const check = await prisma.customerVerification.upsert({
      where: { userId },
      create: { userId, ...fresh },
      update: { ...fresh, attempts: recent ? { increment: 1 } : 1 },
    });

    const who = await prisma.user.findUnique({ where: { id: userId }, select: { firstName: true, lastName: true } });
    const name = [who?.firstName, who?.lastName].filter(Boolean).join(' ') || 'A customer';
    notifyAdmins({
      type: 'SYSTEM',
      title: 'Customer verification to review',
      body: `${name} sent a NIN for review.`,
      data: { kind: 'CUSTOMER_VERIFICATION', userId },
    });

    res.status(201).json({ success: true, data: forCustomerApp(check) });
  })
);

export default router;
