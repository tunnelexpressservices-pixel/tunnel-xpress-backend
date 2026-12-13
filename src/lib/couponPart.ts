import { Prisma } from '@prisma/client';
import prisma from './prisma';
import { metaOf } from './payMarks';

/**
 * Paying part of a delivery with the coupon balance and the rest another way (design: "Apply
 * coupon: ₦1000 ... You'll only be charged ₦200 in next step").
 *
 * The coupon part is HELD when the customer starts the payment: it leaves their coupon balance at
 * once, so the same naira cannot be promised to two orders. It is written on the order's payment
 * record (`metadata.couponPart`, `metadata.couponHeld`), whose `amount` is then only what is left
 * to pay the other way.
 *
 *  - the rest is paid            -> the hold simply stays: that coupon money is spent
 *  - the customer starts again   -> the hold is set to whatever they choose now (or dropped)
 *  - the order is cancelled unpaid -> the hold goes back to the coupon balance (the timer below)
 *  - a paid order is refunded    -> the coupon part goes back to the coupon balance, the rest the
 *                                   way it was paid (lib/refunds.ts)
 *
 * Every change is made under a lock on the order, so two taps in the same moment cannot take the
 * coupon twice.
 */

type Marked = { metadata?: Prisma.JsonValue | null } | null | undefined;

/** The coupon part written on a payment, whether still held or already given back. */
export function couponPartOf(payment: Marked): number {
  const n = Number(metaOf(payment).couponPart);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
/** The coupon money this payment is holding right now. */
export const couponHeldBy = (payment: Marked): number => (metaOf(payment).couponHeld === true ? couponPartOf(payment) : 0);

const lock = (tx: Prisma.TransactionClient, deliveryId: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'coupon:' + deliveryId}))`;

/**
 * Make this order's coupon hold exactly `part` naira (0 drops it). Only for a payment that is not
 * yet made. Returns false, changing nothing, when the coupon balance cannot cover it.
 */
export async function setCouponHold(deliveryId: string, userId: string, part: number): Promise<boolean> {
  const want = Math.max(0, Math.floor(part));
  return prisma.$transaction(async (tx) => {
    await lock(tx, deliveryId);
    const payment = await tx.payment.findUnique({ where: { deliveryId } });
    if (payment && (payment.status === 'SUCCESS' || payment.status === 'REFUNDED')) return want === 0;
    const held = couponHeldBy(payment);
    if (want === held) return true;

    if (want > held) {
      const debit = await tx.wallet.updateMany({ where: { userId, balance: { gte: want - held } }, data: { balance: { decrement: want - held } } });
      if (!debit.count) return false;
    } else {
      await tx.wallet.upsert({ where: { userId }, update: { balance: { increment: held - want } }, create: { userId, balance: held - want } });
    }

    const { couponPart: _p, couponHeld: _h, ...rest } = metaOf(payment);
    const metadata = (want > 0 ? { ...rest, couponPart: want, couponHeld: true } : rest) as Prisma.InputJsonObject;
    if (payment) await tx.payment.update({ where: { id: payment.id }, data: { metadata } });
    else if (want > 0) await tx.payment.create({ data: { deliveryId, userId, amount: 0, status: 'PENDING', metadata } });
    return true;
  });
}

/**
 * A paid order is being refunded: give its coupon part back to the coupon balance. Once only
 * (the mark on the payment is cleared in the same step). Returns the amount given back.
 */
export async function returnCouponPart(deliveryId: string): Promise<number> {
  return prisma.$transaction(async (tx) => {
    await lock(tx, deliveryId);
    const payment = await tx.payment.findUnique({ where: { deliveryId } });
    const held = couponHeldBy(payment);
    if (!payment || held <= 0) return 0;
    await tx.wallet.upsert({ where: { userId: payment.userId }, update: { balance: { increment: held } }, create: { userId: payment.userId, balance: held } });
    await tx.payment.update({
      where: { id: payment.id },
      data: { metadata: { ...(metaOf(payment) as Prisma.InputJsonObject), couponHeld: false, couponReturned: held } },
    });
    return held;
  });
}

/** What was given back to the coupon balance when this payment was refunded (0 when nothing was). */
export function couponReturnedOf(payment: Marked): number {
  const n = Number(metaOf(payment).couponReturned);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Run by the server's timer: an order that was cancelled or closed while its payment was never
 * made gives its held coupon back. (A paid order's coupon part goes back with its refund instead.)
 */
export async function releaseAbandonedHolds(): Promise<number> {
  const stuck = await prisma.payment.findMany({
    where: {
      status: { in: ['PENDING', 'FAILED'] },
      metadata: { path: ['couponHeld'], equals: true },
      delivery: { status: { in: ['CANCELLED', 'FAILED'] } },
    },
    select: { deliveryId: true, userId: true },
    take: 50,
  });
  let released = 0;
  for (const p of stuck) {
    if (await setCouponHold(p.deliveryId, p.userId, 0)) released++;
  }
  return released;
}
