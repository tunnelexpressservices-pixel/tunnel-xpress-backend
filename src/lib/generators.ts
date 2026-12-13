import prisma from './prisma';

/**
 * Generate an order tag like ORD001, ORD002, etc: the number of orders so far, plus one.
 *
 * Two orders made in the same moment count the same number and so get the same tag; the database
 * refuses the second. The caller then asks again with `retry` 1, 2, ...: a few numbers further on
 * each time, and after that with two random letters added, which cannot keep clashing.
 */
export async function generateOrderTag(retry = 0): Promise<string> {
  const count = await prisma.delivery.count();
  const num = count + 1 + retry;
  const tail = retry >= 3 ? Math.random().toString(36).slice(2, 4).toUpperCase().padEnd(2, 'X') : '';
  return `ORD${num.toString().padStart(3, '0')}${tail}`;
}

/**
 * Generate a 4-digit hand-off verification code (pickup / dropoff).
 */
export function generateCode(): string {
  return String(Math.floor(1000 + Math.random() * 9000));
}

/**
 * Generate a referral code from user name or random
 */
export function generateReferralCode(firstName?: string): string {
  const prefix = firstName ? firstName.slice(0, 4).toUpperCase() : 'TUNL';
  const suffix = Math.random().toString(36).substring(2, 6).toUpperCase();
  return `${prefix}${suffix}`;
}
