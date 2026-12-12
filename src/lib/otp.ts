import crypto from 'crypto';
import prisma from './prisma';
import { config } from '../config';

/** Generate a 6-digit OTP */
export function generateOTPCode(): string {
  return crypto.randomInt(100000, 999999).toString();
}

/** Create and store an OTP for email or phone */
export async function createOTP(identifier: string): Promise<string> {
  // Invalidate existing unused OTPs for this identifier
  await prisma.oTP.updateMany({
    where: { identifier, isUsed: false },
    data: { isUsed: true },
  });

  const code = generateOTPCode();
  const expiresAt = new Date(Date.now() + config.otp.expiryMinutes * 60 * 1000);

  await prisma.oTP.create({
    data: { identifier, code, expiresAt },
  });

  return code;
}

/** A code stops working after this many wrong guesses (stops brute force). */
const MAX_OTP_ATTEMPTS = 5;

/**
 * Verify an OTP code. A right code is used up, unless `keep` is set: that is for a step that only
 * checks the code (the password reset asks for it before the new password), leaving it for the
 * step that acts on it. Wrong guesses count either way.
 */
export async function verifyOTP(identifier: string, code: string, { keep = false }: { keep?: boolean } = {}): Promise<boolean> {
  // Only the newest live code for this phone/email counts.
  const live = await prisma.oTP.findFirst({
    where: { identifier, isUsed: false, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: 'desc' },
  });
  if (!live) return false;

  if (live.code !== code) {
    const attempts = live.attempts + 1;
    await prisma.oTP.update({
      where: { id: live.id },
      data: { attempts, ...(attempts >= MAX_OTP_ATTEMPTS ? { isUsed: true } : {}) },
    });
    return false;
  }
  const otp = live;
  if (keep) return true;

  await prisma.oTP.update({
    where: { id: otp.id },
    data: { isUsed: true },
  });

  return true;
}
