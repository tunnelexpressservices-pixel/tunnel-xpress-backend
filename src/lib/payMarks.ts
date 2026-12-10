/**
 * The mark of an order whose customer pays the RIDER directly ("Pay after delivery" in the customer
 * app): its Payment row, made with the order, carries `metadata.timing = 'PAY_RIDER'`.
 *
 * On its own in this file, with nothing imported, so that everything else can read it without the
 * files that use it having to load each other. What such an order means is in lib/riderWallet.ts.
 */
import type { Prisma } from '@prisma/client';

export const PAY_RIDER = 'PAY_RIDER';

/** How a rider has chosen to be paid (kept in their wallet row, `defaultTiming`). */
export const PAY_AS_YOU_GO = 'PAY_AS_YOU_GO';
export const DAILY_PAYMENT = 'DAILY_PAYMENT';

type Marked = { metadata?: Prisma.JsonValue | null } | null | undefined;

export function metaOf(payment: Marked): Record<string, unknown> {
  const m = payment?.metadata;
  return m && typeof m === 'object' && !Array.isArray(m) ? (m as Record<string, unknown>) : {};
}

/** The customer pays the rider for this order, not the app. */
export const isPayRider = (order: { payment?: Marked } | null | undefined): boolean => metaOf(order?.payment).timing === PAY_RIDER;

/** The same test, for database queries. Use it to FIND such orders; to leave them out, filter the rows read. */
export const IS_PAY_RIDER: Prisma.DeliveryWhereInput = {
  payment: { is: { metadata: { path: ['timing'], equals: PAY_RIDER } } },
};
