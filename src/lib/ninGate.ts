import { Request } from 'express';
import prisma from './prisma';
import { AppError } from './errors';
import { getSettings, type Gate } from './settings';
import { isReviewUser } from './reviewAccounts';

/**
 * Who must have a verified NIN before they can work or order (owner's decision, 12 December 2026:
 * "nin verification will unlock everything. a rider cannot go live without it").
 *
 * A person sends their NIN from the app (routes/identity.ts) and staff approve it in the admin
 * console. The rule itself is a setting (lib/settings.ts), one for riders and one for customers:
 *   'off'  nobody is held back
 *   'new'  only people whose app can send a NIN. App versions made before the NIN screens cannot,
 *          so holding their users back would lock them out with no way in; they are let through.
 *   'all'  everybody, once the new app is the one people have.
 *
 * The app stores' own test accounts are let through (lib/reviewAccounts.ts): a reviewer has no NIN
 * to give, and those accounts only ever see each other's orders. Apple is told so in the review notes.
 */

/** The app says what it can do in this header; versions made before 13 December 2026 send nothing. */
export const canSendNin = (req: Request): boolean =>
  String(req.headers['x-app-features'] || '')
    .split(',')
    .map((f) => f.trim())
    .includes('nin');

const applies = (gate: Gate, req: Request): boolean => gate === 'all' || (gate === 'new' && canSendNin(req));

export type NinStatus = 'NONE' | 'PENDING' | 'APPROVED' | 'REJECTED';

export async function ninStatusOf(userId: string): Promise<NinStatus> {
  const check = await prisma.customerVerification.findUnique({ where: { userId }, select: { status: true } });
  return (check?.status as NinStatus) ?? 'NONE';
}

/** For the apps: where this person's NIN stands, and whether it is holding them back right now. */
export async function ninFacts(req: Request, userId: string, who: 'rider' | 'customer') {
  const [{ nin }, status, reviewer] = await Promise.all([getSettings(), ninStatusOf(userId), isReviewUser(userId)]);
  const required = !reviewer && applies(who === 'rider' ? nin.riderGate : nin.customerGate, req);
  return { status, required, blocked: required && status !== 'APPROVED' };
}

const WORDS: Record<'rider' | 'customer', Record<Exclude<NinStatus, 'APPROVED'>, string>> = {
  rider: {
    NONE: 'A verified NIN is needed before you can go online. Add yours now: it takes a minute.',
    PENDING: 'Your NIN is still under review. You can go online as soon as it is approved.',
    REJECTED: 'Your NIN was not approved. Check the number and send it again.',
  },
  customer: {
    NONE: 'Please verify your account with your NIN before sending a package. Open Account, then NIN Verification.',
    PENDING: 'Your NIN is still under review. You can send a package as soon as it is approved.',
    REJECTED: 'Your NIN was not approved. Please send it again from Account, then NIN Verification.',
  },
};

/** Throws, with words for the person, when the rule applies to this request and their NIN is not approved. */
export async function requireNin(req: Request, userId: string, who: 'rider' | 'customer'): Promise<void> {
  const { nin } = await getSettings();
  if (!applies(who === 'rider' ? nin.riderGate : nin.customerGate, req)) return;
  if (await isReviewUser(userId)) return;
  const status = await ninStatusOf(userId);
  if (status !== 'APPROVED') throw new AppError(WORDS[who][status], 403);
}
