import prisma from './prisma';
import { config } from '../config';
import { isFunded, refundToWallet } from './customerWallet';
import { isPayRider } from './payMarks';
import { couponReturnedOf, returnCouponPart } from './couponPart';

/** 'wallet' is the COUPON balance (the name older apps know); 'walletBalance' is money the customer paid into their wallet. */
export type RefundOutcome = 'none' | 'wallet' | 'walletBalance' | 'paystack' | 'failed';

/**
 * Refund a cancelled delivery's payment in full, if it was paid.
 * Coupon payments go back to the coupon balance and wallet payments to the wallet; everything else
 * is refunded through Paystack to the original payment method. Marking the payment
 * REFUNDED makes a repeat call a no-op.
 */
export async function refundDeliveryPayment(deliveryId: string): Promise<RefundOutcome> {
  const payment = await prisma.payment.findUnique({ where: { deliveryId } });
  if (!payment || payment.status !== 'SUCCESS') return 'none';
  // The customer paid the rider for this one. The company never held that money: nothing to send back.
  if (isPayRider({ payment })) return 'none';

  // Part of it was paid with coupon balance (lib/couponPart.ts): that part goes back there, once.
  // What follows refunds the rest, the way it was paid.
  const couponBack = await returnCouponPart(deliveryId);
  // Nothing was paid any other way: an order a promotion made free, or (never in practice) a
  // coupon part that covered everything.
  if (payment.amount <= 0) {
    await prisma.payment.updateMany({ where: { id: payment.id, status: 'SUCCESS' }, data: { status: 'REFUNDED' } });
    return couponBack > 0 ? 'wallet' : 'none';
  }

  if (payment.method === 'WALLET' && isFunded(payment)) {
    return (await refundToWallet(payment)) ? 'walletBalance' : 'none';
  }

  if (payment.method === 'WALLET') {
    await prisma.$transaction([
      prisma.wallet.upsert({
        where: { userId: payment.userId },
        update: { balance: { increment: payment.amount } },
        create: { userId: payment.userId, balance: payment.amount },
      }),
      prisma.payment.update({ where: { id: payment.id }, data: { status: 'REFUNDED' } }),
    ]);
    return 'wallet';
  }

  if (!config.paystack.secretKey || !payment.paystackRef) return 'failed';
  try {
    const res = await fetch(`${config.paystack.apiUrl}/refund`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.paystack.secretKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ transaction: payment.paystackRef }),
    });
    const data: any = await res.json();
    if (!data.status) {
      console.error('[refund] Paystack declined refund for', payment.paystackRef, '-', data.message);
      return 'failed';
    }
    await prisma.payment.update({ where: { id: payment.id }, data: { status: 'REFUNDED' } });
    return 'paystack';
  } catch (err: any) {
    console.error('[refund] Paystack refund request failed for', payment.paystackRef, '-', err?.message || err);
    return 'failed';
  }
}

/**
 * The sentence for a refund, read from the payment as it now stands: the amount is what was paid
 * the main way, and a coupon part that went back to the coupon balance gets its own sentence.
 */
export async function refundWords(deliveryId: string, outcome: RefundOutcome, totalFee?: number): Promise<string> {
  const payment = await prisma.payment.findUnique({ where: { deliveryId }, select: { amount: true, metadata: true } }).catch(() => null);
  const back = couponReturnedOf(payment);
  if (!back) return refundMessage(outcome, totalFee);
  const couponLine = `₦${back.toLocaleString()} has been returned to your coupon balance.`;
  if (outcome === 'wallet' || outcome === 'none' || !payment || payment.amount <= 0) return couponLine;
  return `${refundMessage(outcome, payment.amount)} ${couponLine}`.trim();
}

/** Customer-facing sentence for a refund outcome (empty when nothing was paid). */
export function refundMessage(outcome: RefundOutcome, amount?: number): string {
  const amt = amount ? `₦${amount.toLocaleString()}` : 'Your payment';
  switch (outcome) {
    case 'wallet': return `${amt} has been returned to your coupon balance.`;
    case 'walletBalance': return `${amt} has been returned to your wallet.`;
    case 'paystack': return `${amt} is being refunded to your original payment method. Banks usually take 3–10 working days.`;
    case 'failed': return 'Our team will process your refund manually and contact you.';
    default: return '';
  }
}
