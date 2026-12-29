import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import prisma from '../lib/prisma';
import { AppError } from '../lib/errors';
import { asyncHandler } from '../lib/asyncHandler';
import { validate } from '../middleware/validate';
import { authenticate } from '../middleware/auth';
import { generateTokenPair, verifyRefreshToken } from '../lib/tokens';
import { createOTP, verifyOTP } from '../lib/otp';
import { sendOtpEmail } from '../lib/email';
import { sendOtpSms, smsProviderConfigured } from '../lib/sms';
import { generateReferralCode } from '../lib/generators';
import { REFERRAL_BONUS } from '../lib/referralReward';

const SEND_FAIL = "We couldn't send your verification code. Please try again in a moment.";
import {
  registerEmailSchema,
  registerGoogleSchema,
  registerPhoneSchema,
  loginEmailSchema,
  loginPhoneSchema,
  verifyOTPSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  resetCodeSchema,
  refreshTokenSchema,
} from '../schemas';

const router = Router();

/** Google OAuth client IDs (web, Android, iOS) allowed to sign users in. */
const GOOGLE_CLIENT_IDS = (process.env.GOOGLE_CLIENT_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);

/** Verify a Google ID token with Google and return the account it proves. */
async function verifyGoogleIdToken(idToken: string): Promise<{ email: string; givenName?: string; familyName?: string; picture?: string }> {
  if (!GOOGLE_CLIENT_IDS.length) throw new AppError('Google sign-in is not available yet', 503);
  if (!idToken) throw new AppError('Google sign-in failed: missing token', 401);
  let info: any = null;
  try {
    const r = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
    info = r.ok ? await r.json() : null;
  } catch {
    info = null;
  }
  const issuerOk = info && (info.iss === 'accounts.google.com' || info.iss === 'https://accounts.google.com');
  const notExpired = info && Number(info.exp) * 1000 > Date.now();
  if (!info || !issuerOk || !notExpired || !GOOGLE_CLIENT_IDS.includes(info.aud) || String(info.email_verified) !== 'true' || !info.email) {
    throw new AppError('Google sign-in failed', 401);
  }
  return { email: String(info.email).toLowerCase(), givenName: info.given_name, familyName: info.family_name, picture: info.picture };
}

// ─── REGISTER OR LOGIN WITH GOOGLE ─────────────────────

router.post(
  '/register/google',
  validate(registerGoogleSchema),
  asyncHandler(async (req: Request, res: Response) => {
    // SECURITY: this endpoint used to sign in whoever's email was posted, with
    // no proof of owning it (any account, including admins, could be taken
    // over). Now the email comes only from a Google ID token that Google
    // confirms was issued for one of our OAuth client IDs.
    const google = await verifyGoogleIdToken(String(req.body?.idToken || ''));
    const email = google.email;
    const firstName = req.body?.firstName ?? google.givenName;
    const lastName = req.body?.lastName ?? google.familyName;
    const avatarUrl = req.body?.avatarUrl ?? google.picture;

    const existing = await prisma.user.findUnique({ where: { email } });
    // Never let a Google sign-in open a staff account.
    if (existing && existing.role === 'ADMIN') throw new AppError('Sign in with your email and password', 403);

    let user;
    if (existing) {
      user = await prisma.user.update({
        where: { id: existing.id },
        data: {
          firstName: firstName ?? existing.firstName,
          lastName: lastName ?? existing.lastName,
          avatarUrl: avatarUrl ?? existing.avatarUrl,
          authProvider: 'GOOGLE',
          isEmailVerified: true,
        },
      });
    } else {
      const refCode = generateReferralCode(firstName || 'user');
      user = await prisma.user.create({
        data: {
          email,
          firstName,
          lastName,
          avatarUrl,
          authProvider: 'GOOGLE',
          isEmailVerified: true,
          referralCode: refCode,
          settings: { create: {} },
          wallet: { create: {} },
        },
      });
    }

    if (!user.isActive) throw new AppError('Account is deactivated', 403);

    const tokens = generateTokenPair({ userId: user.id, role: user.role });

    res.json({
      success: true,
      message: 'Google authentication successful',
      data: {
        user: {
          id: user.id,
          email: user.email,
          phone: user.phone,
          firstName: user.firstName,
          lastName: user.lastName,
          role: user.role,
          avatarUrl: user.avatarUrl,
          isEmailVerified: user.isEmailVerified,
          isPhoneVerified: user.isPhoneVerified,
          referralCode: user.referralCode,
        },
        ...tokens,
      },
    });
  })
);

// ─── REGISTER WITH EMAIL ────────────────────────────────

router.post(
  '/register/email',
  validate(registerEmailSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { email: rawEmail, password, firstName, lastName, referralCode, role, phone: rawPhone } = req.body;
    const email = rawEmail.trim().toLowerCase();

    const reply = (user: any, status: number, message: string) =>
      res.status(status).json({
        success: true,
        message,
        data: {
          user: {
            id: user.id,
            email: user.email,
            phone: user.phone,
            firstName: user.firstName,
            lastName: user.lastName,
            role: user.role,
            isEmailVerified: user.isEmailVerified,
            referralCode: user.referralCode,
          },
          ...generateTokenPair({ userId: user.id, role: user.role }),
        },
      });

    // Send the verification code. Never fails the sign-up: the account is
    // saved either way and the app has a Resend button.
    const sendCode = async () => {
      try {
        await sendOtpEmail(email, await createOTP(email));
      } catch (err) {
        console.error('[register/email] verification code step failed for', email, err);
      }
    };

    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      // A sign-up cut off half way (lost connection, server error) leaves an
      // unverified account. The same person retrying with the same password
      // simply carries on instead of being told the email is taken.
      const samePerson =
        !existing.isEmailVerified && existing.passwordHash && (await bcrypt.compare(password, existing.passwordHash));
      if (!samePerson) throw new AppError('This email already has an account. Sign in instead.', 409);
      if (!existing.isActive) throw new AppError('Account is deactivated', 403);
      await sendCode();
      return reply(existing, 200, 'Account created. Please verify your email.');
    }

    // The phone number from the form, as +234XXXXXXXXXX. Saved only if no
    // other account uses it.
    let phone: string | undefined;
    const digits = String(rawPhone || '').replace(/\D/g, '').replace(/^234/, '').replace(/^0/, '');
    if (digits.length === 10) {
      const taken = await prisma.user.findUnique({ where: { phone: `+234${digits}` }, select: { id: true } });
      if (!taken) phone = `+234${digits}`;
    }

    const passwordHash = await bcrypt.hash(password, 12);

    let referrerId: string | undefined;
    if (referralCode) {
      const referrer = await prisma.user.findUnique({ where: { referralCode: String(referralCode).trim().toUpperCase() } });
      if (referrer) referrerId = referrer.id;
    }

    // Account + referral record in one transaction: either both are saved or
    // neither, so a failure never leaves a half-made account behind. A clash on
    // the generated referral code just picks a new one.
    let user: any;
    for (let attempt = 0; attempt < 3 && !user; attempt++) {
      try {
        user = await prisma.$transaction(async (tx) => {
          const created = await tx.user.create({
            data: {
              email,
              phone,
              passwordHash,
              firstName,
              lastName,
              authProvider: 'EMAIL',
              ...(role === 'RIDER' && { role: 'RIDER' as const, riderProfile: { create: { isApproved: false, availability: 'OFFLINE' as const } } }),
              referralCode: generateReferralCode(firstName),
              referredBy: referrerId,
              settings: { create: {} },
              wallet: { create: {} },
            },
          });
          if (referrerId) {
            await tx.referral.create({ data: { referrerId, referredId: created.id, bonusAmount: REFERRAL_BONUS } });
          }
          return created;
        });
      } catch (err: any) {
        const target = String(err?.meta?.target ?? '');
        if (err?.code === 'P2002' && target.includes('referral')) continue;
        if (err?.code === 'P2002' && target.includes('email')) {
          throw new AppError('This email already has an account. Sign in instead.', 409);
        }
        console.error('[register/email] creating the account failed for', email, err);
        throw err;
      }
    }
    if (!user) throw new AppError('Could not create your account. Please try again.', 500);

    await sendCode();
    return reply(user, 201, 'Account created. Please verify your email.');
  })
);

// ─── REGISTER WITH PHONE ────────────────────────────────

router.post(
  '/register/phone',
  validate(registerPhoneSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { phone, firstName, lastName, referralCode, role } = req.body;

    const existing = await prisma.user.findUnique({ where: { phone } });
    if (existing && existing.isPhoneVerified) throw new AppError('Phone number already registered. Sign in instead.', 409);
    if (existing) {
      // Signed up before but never entered the code (wrong code, closed the
      // app...). Send a fresh code instead of locking the number out.
      const code = await createOTP(phone);
      await sendOtpSms(phone, code);
      return res.status(200).json({
        success: true,
        message: 'OTP sent to your phone.',
        data: { phone, otpSent: true, ...(smsProviderConfigured() ? {} : { devCode: code }) },
      });
    }

    const refCode = generateReferralCode(firstName);

    let referrerId: string | undefined;
    if (referralCode) {
      const referrer = await prisma.user.findUnique({ where: { referralCode } });
      if (referrer) referrerId = referrer.id;
    }

    const user = await prisma.user.create({
      data: {
        phone,
        firstName,
        lastName,
        authProvider: 'PHONE',
        ...(role === 'RIDER' && { role: 'RIDER' as const, riderProfile: { create: { isApproved: false, availability: 'OFFLINE' as const } } }),
        referralCode: refCode,
        referredBy: referrerId,
        settings: { create: {} },
        wallet: { create: {} },
      },
    });

    if (referrerId) {
      await prisma.referral.create({
        data: { referrerId, referredId: user.id, bonusAmount: REFERRAL_BONUS },
      });
    }

    // Send OTP via SMS (Termii). When no provider is configured, surface the
    // code so the account can still be verified during testing.
    const otpCode = await createOTP(phone);
    await sendOtpSms(phone, otpCode);

    res.status(201).json({
      success: true,
      message: 'OTP sent to your phone.',
      data: { phone, otpSent: true, ...(smsProviderConfigured() ? {} : { devCode: otpCode }) },
    });
  })
);

// ─── LOGIN WITH EMAIL ───────────────────────────────────

router.post(
  '/login/email',
  validate(loginEmailSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { email: rawEmail, password } = req.body;
    const email = rawEmail.trim().toLowerCase();

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user || !user.passwordHash) {
      throw new AppError('Invalid email or password', 401);
    }

    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) throw new AppError('Invalid email or password', 401);

    if (!user.isActive) throw new AppError('Account is deactivated', 403);

    const tokens = generateTokenPair({ userId: user.id, role: user.role });

    res.json({
      success: true,
      data: {
        user: {
          id: user.id,
          email: user.email,
          phone: user.phone,
          firstName: user.firstName,
          lastName: user.lastName,
          role: user.role,
          avatarUrl: user.avatarUrl,
          isEmailVerified: user.isEmailVerified,
          isPhoneVerified: user.isPhoneVerified,
          referralCode: user.referralCode,
        },
        ...tokens,
      },
    });
  })
);

// ─── LOGIN WITH PHONE (OTP) ─────────────────────────────

router.post(
  '/login/phone',
  validate(loginPhoneSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { phone } = req.body;

    const user = await prisma.user.findUnique({ where: { phone } });
    if (!user) throw new AppError('Phone number not registered', 404);
    if (!user.isActive) throw new AppError('Account is deactivated', 403);

    const otpCode = await createOTP(phone);
    const smsSent = await sendOtpSms(phone, otpCode);
    if (smsProviderConfigured() && !smsSent) throw new AppError(SEND_FAIL, 502);

    res.json({
      success: true,
      message: 'OTP sent to your phone.',
      data: { phone, otpSent: true, ...(smsProviderConfigured() ? {} : { devCode: otpCode }) },
    });
  })
);

// ─── VERIFY OTP ─────────────────────────────────────────

router.post(
  '/verify-otp',
  validate(verifyOTPSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { identifier, code } = req.body;

    const isValid = await verifyOTP(identifier, code);
    if (!isValid) throw new AppError('Invalid or expired OTP', 400);

    // Find user and update verification status
    const isEmail = identifier.includes('@');
    const user = await prisma.user.findFirst({
      where: isEmail ? { email: identifier } : { phone: identifier },
    });

    if (!user) throw new AppError('User not found', 404);

    await prisma.user.update({
      where: { id: user.id },
      data: isEmail ? { isEmailVerified: true } : { isPhoneVerified: true },
    });

    const tokens = generateTokenPair({ userId: user.id, role: user.role });

    res.json({
      success: true,
      message: 'Verification successful',
      data: {
        user: {
          id: user.id,
          email: user.email,
          phone: user.phone,
          firstName: user.firstName,
          lastName: user.lastName,
          role: user.role,
          isEmailVerified: isEmail ? true : user.isEmailVerified,
          isPhoneVerified: !isEmail ? true : user.isPhoneVerified,
        },
        ...tokens,
      },
    });
  })
);

// ─── RESEND OTP ─────────────────────────────────────────

router.post(
  '/resend-otp',
  asyncHandler(async (req: Request, res: Response) => {
    const { identifier } = req.body;
    if (!identifier) throw new AppError('Email or phone is required', 400);

    const otpCode = await createOTP(identifier);
    const isEmail = identifier.includes('@');
    const sent = isEmail
      ? (await sendOtpEmail(identifier, otpCode)).sent
      : (await sendOtpSms(identifier, otpCode)) || !smsProviderConfigured();
    if (!sent) throw new AppError(SEND_FAIL, 502);

    res.json({
      success: true,
      message: 'OTP resent successfully',
      data: !isEmail && !smsProviderConfigured() ? { devCode: otpCode } : undefined,
    });
  })
);

// ─── FORGOT PASSWORD ────────────────────────────────────

router.post(
  '/forgot-password',
  validate(forgotPasswordSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const email = (req.body.email as string).trim().toLowerCase();

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      // Don't reveal if email exists
      return res.json({
        success: true,
        message: 'If the email is registered, a reset OTP has been sent.',
      });
    }

    const otpCode = await createOTP(email);
    if (!(await sendOtpEmail(email, otpCode)).sent) throw new AppError(SEND_FAIL, 502);

    res.json({
      success: true,
      message: 'If the email is registered, a reset OTP has been sent.',
    });
  })
);

// ─── RESET PASSWORD: is this the code? ──────────────────
// The app asks for the code first and the new password next. This only says whether the code is
// right, so a wrong one is caught before the customer types a password; the reset below uses it up.

router.post(
  '/reset-password/check',
  validate(resetCodeSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const raw = req.body.identifier as string;
    const identifier = raw.includes('@') ? raw.trim().toLowerCase() : raw.trim();
    if (!(await verifyOTP(identifier, req.body.code, { keep: true }))) throw new AppError('Invalid or expired OTP', 400);
    res.json({ success: true });
  })
);

// ─── RESET PASSWORD ─────────────────────────────────────

router.post(
  '/reset-password',
  validate(resetPasswordSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { identifier: rawIdentifier, code, newPassword } = req.body;
    const identifier = rawIdentifier.includes('@') ? rawIdentifier.trim().toLowerCase() : rawIdentifier.trim();

    const isValid = await verifyOTP(identifier, code);
    if (!isValid) throw new AppError('Invalid or expired OTP', 400);

    const passwordHash = await bcrypt.hash(newPassword, 12);

    await prisma.user.update({
      where: { email: identifier },
      data: { passwordHash },
    });

    res.json({
      success: true,
      message: 'Password reset successfully',
    });
  })
);

// ─── REFRESH TOKEN ──────────────────────────────────────

router.post(
  '/refresh-token',
  validate(refreshTokenSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { refreshToken } = req.body;

    // 401, not 500: the apps sign a person out only on a clear "this sign-in is over".
    let decoded: ReturnType<typeof verifyRefreshToken>;
    try {
      decoded = verifyRefreshToken(refreshToken);
    } catch {
      throw new AppError('Your session has ended. Please sign in again.', 401);
    }
    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: { id: true, role: true, isActive: true },
    });

    if (!user || !user.isActive) {
      throw new AppError('User not found or deactivated', 401);
    }

    const tokens = generateTokenPair({ userId: user.id, role: user.role });

    res.json({
      success: true,
      data: tokens,
    });
  })
);

// ─── GET CURRENT USER ───────────────────────────────────

router.get(
  '/me',
  authenticate,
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
        // The app reads the coupon balance from here to decide whether it can be used to pay.
        wallet: { select: { balance: true, currency: true } },
      },
    });

    res.json({ success: true, data: user });
  })
);

export default router;
