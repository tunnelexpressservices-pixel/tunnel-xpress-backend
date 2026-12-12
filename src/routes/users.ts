import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import prisma from '../lib/prisma';
import { AppError } from '../lib/errors';
import { asyncHandler } from '../lib/asyncHandler';
import { authenticate } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { emailConfirmSchema, emailStartSchema, updateProfileSchema, updateSettingsSchema } from '../schemas';
import { createOTP, verifyOTP } from '../lib/otp';
import { sendOtpEmail } from '../lib/email';

const router = Router();

// All routes require authentication
router.use(authenticate);

// ─── CHANGE PASSWORD ────────────────────────────────────
router.patch(
  '/password',
  asyncHandler(async (req: Request, res: Response) => {
    const currentPassword = String(req.body?.currentPassword ?? '');
    const newPassword = String(req.body?.newPassword ?? '');
    if (newPassword.length < 8) throw new AppError('New password must be at least 8 characters', 400);

    const user = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { passwordHash: true } });
    if (!user?.passwordHash) throw new AppError('This account has no password set', 400);
    const ok = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!ok) throw new AppError('Current password is incorrect', 401);

    await prisma.user.update({
      where: { id: req.user!.userId },
      data: { passwordHash: await bcrypt.hash(newPassword, 12) },
    });
    res.json({ success: true, message: 'Password updated' });
  })
);

// ─── GET PROFILE ────────────────────────────────────────

router.get(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const user = await prisma.user.findUnique({
      where: { id: req.user!.userId },
      select: {
        id: true,
        email: true,
        phone: true,
        firstName: true,
        lastName: true,
        avatarUrl: true,
        role: true,
        isEmailVerified: true,
        isPhoneVerified: true,
        referralCode: true,
        createdAt: true,
        wallet: { select: { balance: true, currency: true } },
      },
    });

    if (!user) throw new AppError('User not found', 404);

    res.json({ success: true, data: user });
  })
);

// ─── ADD OR CHANGE THE ACCOUNT'S EMAIL ──────────────────
// An email goes onto an account only once its owner has typed the code sent to it: an address
// nobody has proved is theirs must never become a way into the account (it could be used to
// reset the password). The same two steps serve "Verify Account" (a phone-only account gaining an
// email and a first password) and changing the email from the profile.

router.post(
  '/email/start',
  validate(emailStartSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const email = (req.body.email as string).trim().toLowerCase();
    const taken = await prisma.user.findFirst({ where: { email, NOT: { id: req.user!.userId } }, select: { id: true } });
    if (taken) throw new AppError('That email is already on another account.', 409);
    const code = await createOTP(email);
    if (!(await sendOtpEmail(email, code)).sent) throw new AppError("We couldn't send your verification code. Please try again in a moment.", 502);
    res.json({ success: true, message: 'A code has been sent to that email.' });
  })
);

router.post(
  '/email/confirm',
  validate(emailConfirmSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const email = (req.body.email as string).trim().toLowerCase();
    const password: string | undefined = req.body.password;
    if (!(await verifyOTP(email, req.body.code))) throw new AppError('Invalid or expired OTP', 400);

    const taken = await prisma.user.findFirst({ where: { email, NOT: { id: req.user!.userId } }, select: { id: true } });
    if (taken) throw new AppError('That email is already on another account.', 409);

    const me = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { passwordHash: true } });
    if (!me) throw new AppError('User not found', 404);
    // A first password may be set here (an account made with a phone number has none). An account
    // that already has one keeps it: changing it asks for the current one (PATCH /users/password).
    const firstPassword = password && !me.passwordHash ? await bcrypt.hash(password, 12) : null;

    const user = await prisma.user.update({
      where: { id: req.user!.userId },
      data: { email, isEmailVerified: true, ...(firstPassword ? { passwordHash: firstPassword } : {}) },
      select: { id: true, email: true, phone: true, firstName: true, lastName: true, avatarUrl: true, isEmailVerified: true, isPhoneVerified: true },
    });
    res.json({ success: true, data: { ...user, passwordSet: !!firstPassword } });
  })
);

// ─── UPDATE PROFILE ─────────────────────────────────────

router.patch(
  '/',
  validate(updateProfileSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { firstName, lastName, phone, email } = req.body;

    // Check uniqueness if changing email or phone
    if (email) {
      const existing = await prisma.user.findFirst({
        where: { email, NOT: { id: req.user!.userId } },
      });
      if (existing) throw new AppError('Email already in use', 409);
    }

    if (phone) {
      const existing = await prisma.user.findFirst({
        where: { phone, NOT: { id: req.user!.userId } },
      });
      if (existing) throw new AppError('Phone number already in use', 409);
    }

    const before = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { phone: true, email: true } });
    const user = await prisma.user.update({
      where: { id: req.user!.userId },
      data: {
        ...(firstName && { firstName }),
        ...(lastName && { lastName }),
        // "Not verified" only when the value really changes: the app sends the phone number with
        // every save, and a save of the same number must not undo its verification.
        ...(phone && phone !== before?.phone && { phone, isPhoneVerified: false }),
        ...(email && email.toLowerCase() !== (before?.email ?? '').toLowerCase() && { email, isEmailVerified: false }),
      },
      select: {
        id: true,
        email: true,
        phone: true,
        firstName: true,
        lastName: true,
        avatarUrl: true,
        isEmailVerified: true,
        isPhoneVerified: true,
      },
    });

    res.json({ success: true, data: user });
  })
);

// ─── UPDATE AVATAR ──────────────────────────────────────

router.patch(
  '/avatar',
  asyncHandler(async (req: Request, res: Response) => {
    const { avatarUrl } = req.body;
    if (!avatarUrl) throw new AppError('Avatar URL is required', 400);

    const user = await prisma.user.update({
      where: { id: req.user!.userId },
      data: { avatarUrl },
      select: { id: true, avatarUrl: true },
    });

    res.json({ success: true, data: user });
  })
);

// ─── GET SETTINGS ───────────────────────────────────────

router.get(
  '/settings',
  asyncHandler(async (req: Request, res: Response) => {
    let settings = await prisma.userSettings.findUnique({
      where: { userId: req.user!.userId },
    });

    if (!settings) {
      settings = await prisma.userSettings.create({
        data: { userId: req.user!.userId },
      });
    }

    res.json({ success: true, data: settings });
  })
);

// ─── UPDATE SETTINGS ────────────────────────────────────

router.patch(
  '/settings',
  validate(updateSettingsSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const settings = await prisma.userSettings.upsert({
      where: { userId: req.user!.userId },
      update: req.body,
      create: { userId: req.user!.userId, ...req.body },
    });

    res.json({ success: true, data: settings });
  })
);

// ─── DELETE ACCOUNT ─────────────────────────────────────

router.delete(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user!.userId;

    // Play/NDPA-compliant deletion: strip personal data and deactivate.
    // Delivery/payment records stay (bookkeeping + dispute resolution, per
    // the privacy policy) but are no longer linked to a reachable identity.
    await prisma.$transaction([
      prisma.savedLocation.deleteMany({ where: { userId } }),
      prisma.user.update({
        where: { id: userId },
        data: {
          email: null,
          phone: null,
          firstName: 'Deleted',
          lastName: 'User',
          avatarUrl: null,
          passwordHash: null,
          isActive: false,
        },
      }),
    ]);

    res.json({ success: true, message: 'Account deleted' });
  })
);

export default router;
