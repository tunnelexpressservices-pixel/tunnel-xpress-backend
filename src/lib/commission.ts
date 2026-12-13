import { config } from '../config';

/** The company's cut before the commission became a setting (6 December 2026). */
const EARLIER_COMMISSION_PERCENT = 20;

const share = (totalFee: number | null | undefined, percent: number) => Math.round(((totalFee ?? 0) * (100 - percent)) / 100);

/**
 * What the rider's share of an order is worked out on. A promotion's discount (lib/promotions.ts) is
 * the company's gift to the customer, so it is added back: the rider is paid as if there were none.
 * Every other order is its fee, as before.
 */
export const payBase = (d: { totalFee: number | null; discountAmount?: number | null; promoId?: string | null }): number =>
  (d.totalFee ?? 0) + (d.promoId ? d.discountAmount ?? 0 : 0);

/** What the rider keeps from a delivery fee at today's commission, in whole naira. */
export function riderShareOf(totalFee: number | null | undefined): number {
  return share(totalFee, config.commissionPercent);
}

/**
 * The rider's part of a delivered order that has no earning on record. Only orders from before earnings
 * were recorded are like that, and they were split at the earlier rate. Using today's rate for them
 * would rewrite the past every time the commission changes.
 */
export function earlierShareOf(totalFee: number | null | undefined): number {
  return share(totalFee, EARLIER_COMMISSION_PERCENT);
}

/**
 * What the rider gets for one order: the amount recorded when it was delivered; for a delivered order
 * with nothing recorded, the earlier rate; for an order not yet delivered, today's commission.
 * A recorded amount always wins, so changing the commission never changes what a rider already earned.
 */
export function riderShareFor(delivery: { totalFee: number | null; status: string; riderEarning?: { amount: number } | null; discountAmount?: number | null; promoId?: string | null }): number {
  if (delivery.riderEarning) return delivery.riderEarning.amount;
  return delivery.status === 'DELIVERED' ? earlierShareOf(delivery.totalFee) : riderShareOf(payBase(delivery));
}
