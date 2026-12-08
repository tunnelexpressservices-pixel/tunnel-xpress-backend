import prisma from './prisma';
import { config } from '../config';

export type RefundOutcome = 'none' | 'wallet' | 'paystack' | 'failed';

/**
 * Refund a cancelled delivery's payment in full, if it was paid.
 * Coupon (WALLET) payments go back to the wallet; everything else is refunded
 * through Paystack to the original payment method. Marking the payment
 * REFUNDED makes a repeat call a no-op.
 */
export async function refundDeliveryPayment(deliveryId: string): Promise<RefundOutcome> {
  const payment = await prisma.payment.findUnique({ where: { deliveryId } });
  if (!payment || payment.status !== 'SUCCESS') return 'none';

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

/** Customer-facing sentence for a refund outcome (empty when nothing was paid). */
export function refundMessage(outcome: RefundOutcome, amount?: number): string {
  const amt = amount ? `₦${amount.toLocaleString()}` : 'Your payment';
  switch (outcome) {
    case 'wallet': return `${amt} has been returned to your coupon balance.`;
    case 'paystack': return `${amt} is being refunded to your original payment method. Banks usually take 3–10 working days.`;
    case 'failed': return 'Our team will process your refund manually and contact you.';
    default: return '';
  }
}
