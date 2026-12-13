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

// ─── Who hands the money to the rider ───────────────────
// On a pay-the-rider order the customer says, when confirming it, who pays the rider: themselves
// (the sender) or the person receiving the package. Kept on the payment as `metadata.payer`.
// Orders made by app versions before this choice have none. What follows from it is in lib/whoPays.ts.

export const SENDER = 'SENDER';
export const RECIPIENT = 'RECIPIENT';
export type Payer = typeof SENDER | typeof RECIPIENT;

/**
 * The mark of an order that began as pay-the-rider and was then paid from the sender's wallet,
 * because the rider reported that the recipient did not pay. From then on it is an order paid in
 * the app like any other (`isPayRider` is false): the company holds the money and owes the rider.
 */
export const SENDER_ACCOUNT = 'SENDER_ACCOUNT';

export function payerOf(order: { payment?: Marked } | null | undefined): Payer | null {
  const p = metaOf(order?.payment).payer;
  return p === SENDER || p === RECIPIENT ? p : null;
}

/** The sender's wallet paid for this order in the recipient's place. */
export const senderCharged = (order: { payment?: Marked } | null | undefined): boolean => metaOf(order?.payment).timing === SENDER_ACCOUNT;
