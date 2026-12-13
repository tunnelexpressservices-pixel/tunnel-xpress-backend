/**
 * "Who's Paying, Later?" (the designer's sheet of 13 Dec 2026).
 *
 * On a pay-the-rider order the rider used to learn who would pay only at the door, and could be
 * sent back and forth between the sender and the recipient. Now the sender says so when confirming
 * the order (`metadata.payer` on the payment, lib/payMarks.ts), and both sides are told.
 *
 * When the sender names the recipient, the sender also agrees that the fee is charged to their own
 * account if the recipient does not pay. That is what this file does:
 *
 *  - The rider reports it BEFORE handing the package over (`chargeSenderInstead`). The fee is taken
 *    from the sender's wallet at once, even if that leaves the wallet below zero, and the order
 *    becomes one paid in the app: the company holds the money, the rider's share is recorded as
 *    owed to them when the delivery is completed, and nothing is taken from the rider's wallet.
 *  - A customer whose wallet is below zero cannot make a new order until they have added money
 *    (`assertNoDebt`).
 *  - Staff can undo a charge that turns out to be wrong (`reverseSenderCharge`): the money goes
 *    back to the sender and the order is again one the rider was paid for by hand.
 *
 * Nothing here can check what really happened at the door: cash changes hands outside the app.
 * The sender is told at once and staff see every such charge, which is the check there is.
 */
import { Prisma } from '@prisma/client';
import prisma from './prisma';
import { AppError } from './errors';
import { FUNDED, naira, payRef, refundToWallet } from './customerWallet';
import { chargeCommission } from './riderWallet';
import { PAY_RIDER, RECIPIENT, SENDER_ACCOUNT, isPayRider, metaOf, payerOf, senderCharged } from './payMarks';
import { emitNotification, notifyAdmins } from '../socket';

/** The kind of the wallet row written when a sender is charged in the recipient's place. */
export const CHARGE = 'CHARGE';

const ORDER = {
  id: true,
  orderTag: true,
  totalFee: true,
  customerId: true,
  riderId: true,
  status: true,
  deliveredAt: true,
  rider: { select: { userId: true, user: { select: { firstName: true, lastName: true } } } },
  payment: { select: { id: true, status: true, amount: true, metadata: true } },
} as const;

/** Refuses a new order from a customer who still owes for one the recipient did not pay for. */
export async function assertNoDebt(customerId: string): Promise<void> {
  const wallet = await prisma.fundedWallet.findUnique({ where: { userId: customerId }, select: { balance: true } });
  if (wallet && wallet.balance < 0) {
    throw new AppError(
      `Your wallet is ${naira(-wallet.balance)} short after a delivery the recipient did not pay for. Add money to your wallet to book again.`,
      402,
    );
  }
}

/**
 * The rider says the recipient did not pay: the sender's account pays instead. Only on an order
 * whose sender named the recipient and agreed to this, only by its own rider, and only between
 * pickup and delivery. Once only: a second report finds the order already charged.
 */
export async function chargeSenderInstead(deliveryId: string, rider: { profileId: string; userId: string }) {
  const d = await prisma.delivery.findUnique({ where: { id: deliveryId }, select: ORDER });
  if (!d || d.riderId !== rider.profileId) throw new AppError('Delivery not found', 404);
  if (senderCharged(d)) return { amount: d.payment?.amount ?? d.totalFee, already: true };
  if (!isPayRider(d) || !d.payment) throw new AppError('This order was paid for in the app: there is nothing to collect.', 400);
  if (payerOf(d) !== RECIPIENT) {
    throw new AppError('On this order the sender pays you, not the recipient. If you have not been paid, contact support before you go on.', 400);
  }
  if (metaOf(d.payment).chargeReversed === true) {
    throw new AppError('Support has already looked at this order and returned the charge to the sender. Please contact support.', 400);
  }
  if (d.status === 'DELIVERED') {
    throw new AppError('This delivery is already completed, so it can no longer be reported here. Please contact support.', 400);
  }
  if (d.status !== 'PICKED_UP' && d.status !== 'IN_TRANSIT') {
    throw new AppError('You can report this once you have picked up the package.', 400);
  }

  const amount = d.payment.amount;
  const now = new Date();
  const meta = metaOf(d.payment) as Prisma.InputJsonObject;
  let balance = 0;
  try {
    balance = await prisma.$transaction(async (tx) => {
      // Only one report can win: the payment is claimed while it is still unpaid and pay-the-rider.
      const claimed = await tx.payment.updateMany({
        where: { id: d.payment!.id, status: 'PENDING', metadata: { path: ['timing'], equals: PAY_RIDER } },
        data: {
          status: 'SUCCESS',
          method: 'WALLET',
          paystackRef: payRef(d.id),
          metadata: { ...meta, timing: SENDER_ACCOUNT, source: FUNDED, recipientDidNotPay: true, reportedBy: rider.userId, reportedAt: now.toISOString() },
        },
      });
      if (!claimed.count) throw new AppError('This order has just been settled another way. Refresh and check it again.', 409);
      await tx.walletEntry.create({
        data: { userId: d.customerId, kind: CHARGE, status: 'SUCCESS', amount, reference: payRef(d.id), deliveryId: d.id, orderTag: d.orderTag },
      });
      const wallet = await tx.fundedWallet.upsert({
        where: { userId: d.customerId },
        update: { balance: { decrement: amount } },
        create: { userId: d.customerId, balance: -amount },
      });
      await tx.delivery.update({ where: { id: d.id }, data: { paidAt: now } });
      return wallet.balance;
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new AppError('This order has already been charged to the sender once. Please contact support.', 400);
    }
    throw err;
  }

  const riderName = [d.rider?.user?.firstName, d.rider?.user?.lastName].filter(Boolean).join(' ') || 'The rider';
  emitNotification(d.customerId, {
    type: 'PAYMENT',
    title: 'Recipient did not pay',
    body:
      `The rider reports that the recipient did not pay for delivery ${d.orderTag}, so ${naira(amount)} has been taken from your wallet, as you agreed when booking. ` +
      (balance < 0
        ? `Your wallet is now ${naira(-balance)} short: add money to book again. `
        : `Your wallet balance is now ${naira(balance)}. `) +
      'If this is wrong, tell us from the order page.',
    data: { deliveryId: d.id, action: { label: 'Open wallet', variant: 'purple', route: '/(tabs)/wallet' } },
  }).catch(() => {});
  emitNotification(rider.userId, {
    type: 'PAYMENT',
    title: 'The sender has been charged',
    body: `Trip ${d.orderTag}: the sender's account has paid ${naira(amount)}. Do not collect money from the recipient. Your earning for this trip will be paid to you by Tunnel Express, and no commission is taken from your wallet.`,
    data: { deliveryId: d.id },
  }).catch(() => {});
  notifyAdmins({
    type: 'PAYMENT',
    title: 'Recipient did not pay',
    body: `${d.orderTag}: ${riderName} reports that the recipient did not pay. ${naira(amount)} was taken from the sender's wallet${balance < 0 ? `, which is now ${naira(-balance)} short` : ''}.`,
    data: { deliveryId: d.id },
  }).catch(() => {});

  return { amount, already: false };
}

/**
 * Staff undo a charge made by `chargeSenderInstead`: the money returns to the sender's wallet and
 * the order is again one the rider was paid for by hand, so its commission is taken from the
 * rider's wallet if it has been delivered. Tells the caller when the company had already paid the
 * rider for the trip, which then has to be taken back by hand.
 */
export async function reverseSenderCharge(deliveryId: string, adminId: string) {
  const d = await prisma.delivery.findUnique({ where: { id: deliveryId }, select: ORDER });
  if (!d || !d.payment) throw new AppError('Delivery not found', 404);
  if (!senderCharged(d) || d.payment.status !== 'SUCCESS') throw new AppError('The sender was not charged for this order, or the charge has already been returned.', 400);

  const amount = d.payment.amount;
  const returned = await refundToWallet({ id: d.payment.id, deliveryId: d.id, userId: d.customerId, amount });
  if (!returned) throw new AppError('The charge has already been returned.', 409);

  const { source: _source, ...meta } = metaOf(d.payment);
  await prisma.payment.update({
    where: { id: d.payment.id },
    data: {
      status: 'PENDING',
      metadata: { ...(meta as Prisma.InputJsonObject), timing: PAY_RIDER, recipientDidNotPay: false, chargeReversed: true, reversedBy: adminId, reversedAt: new Date().toISOString() },
    },
  });
  await prisma.delivery.update({ where: { id: d.id }, data: { paidAt: null } });

  // A delivered trip: the rider kept what the recipient paid, so it is no longer owed by the company.
  let alreadyPaidOut = false;
  if (d.status === 'DELIVERED' && d.rider) {
    const owed = await prisma.riderEarning.updateMany({ where: { deliveryId: d.id, status: 'PENDING' }, data: { status: 'PAID', paidAt: new Date() } });
    const exists = await prisma.riderEarning.count({ where: { deliveryId: d.id } });
    alreadyPaidOut = exists > 0 && owed.count === 0;
    await chargeCommission(d, d.rider.userId).catch((err) => {
      console.error(`[who pays] commission for ${d.orderTag} not taken yet:`, (err as Error).message);
    });
  }

  emitNotification(d.customerId, {
    type: 'PAYMENT',
    title: 'Charge returned',
    body: `We looked into delivery ${d.orderTag}: ${naira(amount)} has been returned to your wallet.`,
    data: { deliveryId: d.id, action: { label: 'Open wallet', variant: 'purple', route: '/(tabs)/wallet' } },
  }).catch(() => {});
  if (d.rider) {
    emitNotification(d.rider.userId, {
      type: 'PAYMENT',
      title: 'Charge to the sender returned',
      body: `After a review of trip ${d.orderTag}, the ${naira(amount)} taken from the sender has been returned to them. The trip counts as paid to you by hand.`,
      data: { deliveryId: d.id },
    }).catch(() => {});
  }
  return { amount, alreadyPaidOut };
}

/** Every order whose sender was charged in the recipient's place (or had that undone), newest first, for staff. */
export async function senderChargeCases(take = 100) {
  const rows = await prisma.payment.findMany({
    where: { OR: [{ metadata: { path: ['recipientDidNotPay'], equals: true } }, { metadata: { path: ['chargeReversed'], equals: true } }] },
    orderBy: { updatedAt: 'desc' },
    take,
    select: {
      amount: true,
      status: true,
      metadata: true,
      delivery: {
        select: {
          id: true, orderTag: true, status: true, totalFee: true, dropoffAddress: true, dropoffContactName: true, dropoffContactPhone: true,
          customer: { select: { id: true, firstName: true, lastName: true, phone: true } },
          rider: { select: { id: true, user: { select: { firstName: true, lastName: true, phone: true } } } },
        },
      },
    },
  });
  const wallets = await prisma.fundedWallet.findMany({
    where: { userId: { in: rows.map((r) => r.delivery.customer.id) } },
    select: { userId: true, balance: true },
  });
  const balanceOf = new Map(wallets.map((w) => [w.userId, w.balance]));
  return rows.map((r) => {
    const m = metaOf(r);
    return {
      deliveryId: r.delivery.id,
      orderTag: r.delivery.orderTag,
      orderStatus: r.delivery.status,
      amount: r.amount,
      state: m.chargeReversed === true ? 'RETURNED' : 'CHARGED',
      reportedAt: typeof m.reportedAt === 'string' ? m.reportedAt : null,
      reversedAt: typeof m.reversedAt === 'string' ? m.reversedAt : null,
      sender: { name: [r.delivery.customer.firstName, r.delivery.customer.lastName].filter(Boolean).join(' '), phone: r.delivery.customer.phone, walletBalance: balanceOf.get(r.delivery.customer.id) ?? 0 },
      recipient: { name: r.delivery.dropoffContactName, phone: r.delivery.dropoffContactPhone, address: r.delivery.dropoffAddress },
      rider: r.delivery.rider ? { name: [r.delivery.rider.user.firstName, r.delivery.rider.user.lastName].filter(Boolean).join(' '), phone: r.delivery.rider.user.phone } : null,
    };
  });
}
