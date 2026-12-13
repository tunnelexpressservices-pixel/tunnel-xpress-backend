import prisma from './prisma';
import { metaOf } from './payMarks';

/**
 * Keeping a card for later payments. Paystack holds the card itself; what is stored here is its
 * permission code ("authorization"), the last four digits and the brand, so the customer can pay
 * again with one tap. The card number, expiry and CVV never reach this server.
 *
 * A card is kept only when the customer asked for it on the payment they were making
 * (`metadata.saveCard`, set from the "Save card for future" tick). Older app versions never ask.
 */

type Authorization = {
  authorization_code?: string;
  reusable?: boolean;
  last4?: string;
  brand?: string;
  card_type?: string;
  exp_month?: string;
  exp_year?: string;
  bank?: string;
} | null | undefined;

export type CardOutcome = 'saved' | 'already' | 'not_asked' | 'not_reusable';

export async function rememberCard(payment: { userId: string; metadata?: unknown }, auth: Authorization): Promise<CardOutcome> {
  if (metaOf(payment as { metadata?: never }).saveCard !== true) return 'not_asked';
  if (!auth?.reusable || !auth.authorization_code || !auth.last4) return 'not_reusable';
  const brand = (auth.brand || auth.card_type || 'card').trim();
  const existing = await prisma.savedCard.findFirst({ where: { userId: payment.userId, last4: auth.last4, brand } });
  if (existing) {
    // The same card paid again: keep its newest permission code.
    await prisma.savedCard.update({ where: { id: existing.id }, data: { authCode: auth.authorization_code } });
    return 'already';
  }
  const first = (await prisma.savedCard.count({ where: { userId: payment.userId } })) === 0;
  await prisma.savedCard.create({
    data: {
      userId: payment.userId,
      last4: auth.last4,
      brand,
      expMonth: parseInt(auth.exp_month || '0', 10) || 0,
      expYear: parseInt(auth.exp_year || '0', 10) || 0,
      authCode: auth.authorization_code,
      bank: auth.bank || null,
      isDefault: first,
    },
  });
  return 'saved';
}
