import { config } from '../config';

/** What the rider keeps from a delivery fee at today's commission, in whole naira. */
export function riderShareOf(totalFee: number | null | undefined): number {
  return Math.round(((totalFee ?? 0) * (100 - config.commissionPercent)) / 100);
}

/**
 * What the rider gets for one delivery: the amount recorded when it was completed or, for a delivery
 * with nothing recorded yet, what today's commission gives. The recorded amount always wins, so
 * changing the commission never rewrites what a rider already earned.
 */
export function riderShareFor(delivery: { totalFee: number | null; riderEarning?: { amount: number } | null }): number {
  return delivery.riderEarning ? delivery.riderEarning.amount : riderShareOf(delivery.totalFee);
}
