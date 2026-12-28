/**
 * WHEN a delivery is paid for.
 *
 * Two ways, and the server supports both at once:
 *
 *  - Pay first (every app version before 1.1.16, and any order when PAY_AFTER_RIDER=off):
 *      PENDING_PAYMENT --paid--> FINDING_RIDER --rider accepts--> RIDER_ASSIGNED ...
 *
 *  - Rider first, then pay (app 1.1.16 and later; the customer is charged nothing until a rider
 *    has taken the order):
 *      FINDING_RIDER (not paid) --rider accepts--> RIDER_ASSIGNED (not paid; the rider waits)
 *        --paid within the time allowed--> RIDER_ASSIGNED (paid; the rider sets off) ...
 *        --not paid in time--> the rider is let go and the order becomes PENDING_PAYMENT: from
 *          there it is an ordinary pay-first order (pay, then we look for another rider).
 *      If no rider accepts within FIND_RIDER_MINUTES the order is closed. Nothing was charged.
 *
 * No new database columns (see memory of the old server that drops them): an order of the second
 * kind is marked by its Payment row, created with the order, `metadata.timing = 'AFTER_RIDER'`.
 * It is "not paid" while that row is not SUCCESS. Orders without the mark are never treated as
 * unpaid here, so nothing made before this existed can be touched by the timers below.
 *
 * A third kind, "pay after delivery" (lib/riderWallet.ts): the customer pays the RIDER, by cash or
 * transfer, when the package arrives. Marked the same way, `metadata.timing = 'PAY_RIDER'`. Nothing
 * is ever paid in the app for it, so it is not "unpaid" in the sense above: no rider waits for a
 * payment and no timer hands the order back. Only the search for a rider ends the same way.
 */
import { Prisma } from '@prisma/client';
import prisma from './prisma';
import { AppError } from './errors';
import { config } from '../config';
import { generateCode } from './generators';
import { sendEmail } from './email';
import { FAKE_PAYMENTS, verifyPaystackTransaction } from './paystackCharges';
import { emitDeliveryStatus, emitNotification, announceOrder, notifyAdmins, notifyRidersOfNewDelivery } from '../socket';
import { isReviewUser } from './reviewAccounts';
import { blockBetween } from './blocks';
import { IS_PAY_RIDER, PAY_RIDER, RECIPIENT, SENDER, isPayRider, payerOf, senderCharged } from './payMarks';
import { assertCanTake, chargeMissedCommissions, commissionOf } from './riderWallet';
import { awardTopRider } from './promotions';
import { releaseAbandonedHolds } from './couponPart';

export const AFTER_RIDER = 'AFTER_RIDER';
export const BEFORE_RIDER = 'BEFORE_RIDER';

/** How long a customer has to pay once a rider has accepted. */
export const payWindowMs = () => config.payAfterRider.windowMinutes * 60_000;
/** How long an unpaid order looks for a rider before it is closed. */
export const findRiderMs = () => config.payAfterRider.findRiderMinutes * 60_000;
/** Unpaid orders one customer may have open at a time (they cost nothing to make, and each one calls riders). */
export const MAX_OPEN_UNPAID = 3;

/** What is read from an order to know where its payment stands. */
export const PAY_SELECT = {
  status: true,
  paidAt: true,
  assignedAt: true,
  payment: { select: { status: true, metadata: true } },
} as const;

type PayFacts = {
  status: string;
  paidAt: Date | null;
  assignedAt?: Date | null;
  payment?: { status: string; metadata: Prisma.JsonValue | null } | null;
};

/** An order that is paid for once a rider has accepted it. */
export function isRiderFirst(order: PayFacts): boolean {
  const meta = order.payment?.metadata;
  return !!meta && typeof meta === 'object' && !Array.isArray(meta) && (meta as Record<string, unknown>).timing === AFTER_RIDER;
}

/** A rider-first order whose money has not come in. */
export function isUnpaid(order: PayFacts): boolean {
  return isRiderFirst(order) && !order.paidAt && order.payment?.status !== 'SUCCESS' && order.payment?.status !== 'REFUNDED';
}

/** A rider has accepted and is waiting for the customer to pay. */
export function isAwaitingPayment(order: PayFacts): boolean {
  return order.status === 'RIDER_ASSIGNED' && isUnpaid(order);
}

/** The same test as `isUnpaid`, for database queries. */
export const UNPAID: Prisma.DeliveryWhereInput = {
  paidAt: null,
  payment: { is: { status: { in: ['PENDING', 'FAILED'] }, metadata: { path: ['timing'], equals: AFTER_RIDER } } },
};

/**
 * Every order nobody has paid for yet, for `NOT:` in the admin's money figures: a rider-first order
 * still to be paid in the app, and an order the customer pays the rider for that is not delivered
 * (or was cancelled before it was).
 */
export const NOT_PAID_YET: Prisma.DeliveryWhereInput[] = [UNPAID, { paidAt: null, ...IS_PAY_RIDER }];

/**
 * Where an order's payment stands, as both apps and the admin console are told it.
 *  - `paid`: the money is in.
 *  - `awaitingPayment`: a rider has accepted and is waiting; the customer must pay by `payBy`
 *    (`paySecondsLeft` from now).
 *  - `payRider`: the customer pays the rider, not the app. `paid` turns true when it is delivered.
 *  - `payer`: on such an order, who hands the money to the rider: SENDER or RECIPIENT (null when the
 *    order was made before that was asked).
 *  - `senderCharged`: the recipient did not pay, so the sender's wallet paid (lib/whoPays.ts).
 */
export function payFacts(order: PayFacts) {
  const awaiting = isAwaitingPayment(order);
  const payBy = awaiting && order.assignedAt ? order.assignedAt.getTime() + payWindowMs() : null;
  const payRider = isPayRider(order);
  return {
    payTiming: payRider ? PAY_RIDER : isRiderFirst(order) ? AFTER_RIDER : BEFORE_RIDER,
    payRider,
    payer: payerOf(order),
    senderCharged: senderCharged(order),
    paid: !!order.paidAt || order.payment?.status === 'SUCCESS',
    awaitingPayment: awaiting,
    payBy: payBy ? new Date(payBy).toISOString() : null,
    // Counted here, so a phone whose clock is wrong still shows the right time left.
    paySecondsLeft: payBy ? Math.max(0, Math.round((payBy - Date.now()) / 1000)) : null,
    payWindowMinutes: config.payAfterRider.windowMinutes,
    findRiderMinutes: config.payAfterRider.findRiderMinutes,
  };
}

const naira = (amount: number) => `₦${Math.round(amount).toLocaleString('en-NG')}`;

/**
 * The apps have no system push notifications: a message only shows while the app is open. So the
 * two moments that cannot wait are also sent by email, which does reach a phone that was put down.
 * Never holds anything up: sent in the background, failures are only logged.
 */
function emailUser(userId: string, subject: string, text: string) {
  prisma.user
    .findUnique({ where: { id: userId }, select: { email: true } })
    .then((u) => (u?.email ? sendEmail({ to: u.email, subject, text }) : null))
    .catch((err) => console.error('[order payment] email failed:', (err as Error).message));
}

// ─── A rider takes an order ─────────────────────────────

/**
 * Give an order to a rider: the rider accepting it, or an admin assigning it. One place, so the two
 * cannot differ. Only one rider can win: the order is claimed in a single conditional update.
 */
export async function assignRider(
  deliveryId: string,
  rider: { id: string; userId: string; name: string },
  by: 'rider' | 'admin',
): Promise<{ awaitingPayment: boolean }> {
  const delivery = await prisma.delivery.findUnique({
    where: { id: deliveryId },
    include: { payment: { select: { status: true, metadata: true } } },
  });
  if (!delivery) throw new AppError('Order not found', 404);
  if (delivery.riderId) throw new AppError(by === 'rider' ? 'This order has already been accepted' : 'This order already has a rider', 409);
  if (!['FINDING_RIDER', 'PAID'].includes(delivery.status)) {
    throw new AppError(by === 'rider' ? 'This order is not available to accept' : 'This order is not awaiting a rider', 400);
  }
  // A store reviewer's test order and real orders are kept apart (lib/reviewAccounts.ts).
  const [testOrder, testRider] = await Promise.all([isReviewUser(delivery.customerId), isReviewUser(rider.userId)]);
  if (testOrder !== testRider) {
    throw new AppError(
      by === 'rider'
        ? 'This order is not available to accept'
        : testOrder
          ? "This is a test order from the app store reviewers' account, so it cannot be given to a real rider."
          : "This rider is the app store reviewers' test account, so it cannot be given a real order.",
      400,
    );
  }
  // One of them blocked the other in an earlier delivery's chat (lib/blocks.ts).
  if ((await blockBetween(delivery.customerId, rider.userId)).blocked) {
    throw new AppError(by === 'rider' ? 'This order is not available to accept' : 'This customer and this rider have blocked each other. Please choose another rider.', 400);
  }
  // The customer pays the rider for this one: only a rider who has chosen that, and whose wallet
  // covers our commission, may take it.
  const direct = isPayRider(delivery);
  if (direct) await assertCanTake(rider, delivery, by);

  const claimed = await prisma.delivery.updateMany({
    where: { id: delivery.id, riderId: null, status: { in: ['FINDING_RIDER', 'PAID'] } },
    data: {
      riderId: rider.id,
      status: 'RIDER_ASSIGNED',
      assignedAt: new Date(),
      // Backfill hand-off codes for orders created before codes existed.
      ...(delivery.dropoffCode ? {} : { dropoffCode: generateCode() }),
      ...(delivery.pickupCode ? {} : { pickupCode: generateCode() }),
    },
  });
  if (claimed.count === 0) throw new AppError(by === 'rider' ? 'This order has already been accepted' : 'This order already has a rider', 409);

  const waiting = isUnpaid(delivery);
  const minutes = config.payAfterRider.windowMinutes;
  emitDeliveryStatus(delivery.id, 'RIDER_ASSIGNED', { awaitingPayment: waiting });

  if (waiting) {
    emitNotification(delivery.customerId, {
      type: 'RIDER',
      title: 'Rider found: pay to confirm',
      body: `${rider.name} has accepted your order ${delivery.orderTag}. Pay ${naira(delivery.totalFee)} within ${minutes} minutes to confirm the pickup. You have not been charged yet.`,
      data: { deliveryId: delivery.id, action: { label: 'Pay now', variant: 'purple', route: `/delivery/finding-rider?deliveryId=${delivery.id}` } },
    });
    emailUser(
      delivery.customerId,
      `A rider has accepted order ${delivery.orderTag}: pay within ${minutes} minutes`,
      `${rider.name} has accepted your Tunnel Express order ${delivery.orderTag} and is waiting.

` +
        `Open the Tunnel Express app and pay ${naira(delivery.totalFee)} within ${minutes} minutes to confirm the pickup. You have not been charged yet.

` +
        `If the order is not paid in time the rider is released. You can still pay afterwards and we will find you another rider, or cancel the order in the app.`,
    );
    emitNotification(rider.userId, {
      type: 'ORDER',
      title: by === 'rider' ? 'Wait for the customer to pay' : 'New delivery assigned: wait for payment',
      body: `Order ${delivery.orderTag} is yours once the customer pays. They have ${minutes} minutes. Please do not set off until we tell you the payment is in.`,
      data: { deliveryId: delivery.id },
    });
  } else if (direct) {
    const fee = commissionOf(delivery.totalFee);
    // Who hands over the money (lib/whoPays.ts). An order from an older app says nothing about it.
    const payer = payerOf(delivery);
    const amount = naira(delivery.totalFee);
    emitNotification(delivery.customerId, {
      type: 'RIDER',
      title: 'Rider Assigned',
      body:
        `${rider.name} has accepted your order ${delivery.orderTag} and is on the way to pick it up. ` +
        (payer === RECIPIENT
          ? `The recipient pays the rider ${amount}, by cash or transfer, when the package is delivered. If they do not pay, it will be taken from your wallet.`
          : payer === SENDER
            ? `You pay the rider ${amount}, by cash or transfer.`
            : `Pay the rider ${amount}, by cash or transfer, when your package is delivered.`),
      data: { deliveryId: delivery.id },
    });
    const from = payer === RECIPIENT ? 'the recipient' : payer === SENDER ? 'the sender' : 'the customer';
    emitNotification(rider.userId, {
      type: 'ORDER',
      title: by === 'rider' ? `Collect payment from ${from}` : `New delivery assigned: collect payment from ${from}`,
      body:
        `Order ${delivery.orderTag}: ` +
        (payer === RECIPIENT
          ? `the recipient pays you ${amount} at drop-off, by cash or transfer. If they do not pay, report it in the app before you hand over the package: the sender will be charged and we will pay you. `
          : payer === SENDER
            ? `the sender pays you ${amount}, by cash or transfer. `
            : `the customer pays you ${amount} on delivery, by cash or transfer. `) +
        `Our commission of ${naira(fee)} will be taken from your wallet when it is delivered.`,
      data: { deliveryId: delivery.id },
    });
  } else {
    emitNotification(delivery.customerId, {
      type: 'RIDER',
      title: 'Rider Assigned',
      body: by === 'rider'
        ? 'A rider has accepted your order and is on the way to pick it up.'
        : `${rider.name} has been assigned to your order and is on the way.`,
      data: { deliveryId: delivery.id },
    });
    if (by === 'admin') {
      emitNotification(rider.userId, {
        type: 'ORDER',
        title: 'New delivery assigned',
        body: `${delivery.packageName || 'A package'} · ${delivery.pickupAddress} → ${delivery.dropoffAddress}`,
        data: { deliveryId: delivery.id },
      });
    }
  }
  if (by === 'rider') {
    notifyAdmins({
      type: 'RIDER',
      title: 'Rider Assigned',
      body: `A rider has been assigned to Order ${delivery.orderTag}${waiting ? ' and is waiting for the customer to pay' : ''}`,
      data: { deliveryId: delivery.id },
    }).catch(() => {});
  }
  return { awaitingPayment: waiting };
}

// ─── The money has come in ──────────────────────────────

export type Settled = 'released' | 'confirmed' | 'early' | 'already' | 'stray';

/**
 * A payment for this order has succeeded: move the order on. Safe to call more than once and from
 * several places at the same moment (the app's check, Paystack's webhook, the timer): each step is
 * a conditional update, so only the first call does anything.
 *
 *  - 'released':  it was waiting for payment with no rider -> now paid and offered to riders
 *  - 'confirmed': a rider was waiting for this payment     -> the rider is told to set off
 *  - 'early':     paid while still looking for a rider     -> stays in the search, now paid
 *  - 'already':   nothing to do, it was paid before
 *  - 'stray':     the order is no longer waiting for money (cancelled, say): admins are told
 */
export async function settlePaid(deliveryId: string): Promise<Settled> {
  const now = new Date();

  const released = await prisma.delivery.updateMany({
    where: { id: deliveryId, status: 'PENDING_PAYMENT' },
    data: { status: 'FINDING_RIDER', paidAt: now },
  });
  if (released.count) {
    const finding = await prisma.delivery.findUnique({
      where: { id: deliveryId },
      select: { id: true, customerId: true, orderTag: true, pickupAddress: true, dropoffAddress: true, totalFee: true, distanceKm: true, packageName: true, riderType: true, weightKg: true },
    });
    emitDeliveryStatus(deliveryId, 'FINDING_RIDER');
    if (finding) {
      const { customerId, ...order } = finding;
      announceOrder(customerId, order).catch(() => {});
    }
    notifyRidersOfNewDelivery(deliveryId).catch(() => {});
    return 'released';
  }

  const confirmed = await prisma.delivery.updateMany({
    where: { id: deliveryId, status: 'RIDER_ASSIGNED', paidAt: null },
    data: { paidAt: now },
  });
  if (confirmed.count) {
    const d = await prisma.delivery.findUnique({
      where: { id: deliveryId },
      select: { id: true, orderTag: true, customerId: true, packageName: true, pickupAddress: true, rider: { select: { userId: true } } },
    });
    emitDeliveryStatus(deliveryId, 'RIDER_ASSIGNED', { awaitingPayment: false, paid: true });
    if (d?.rider?.userId) {
      emitNotification(d.rider.userId, {
        type: 'ORDER',
        title: 'Customer has paid: go to pickup',
        body: `Order ${d.orderTag} is paid. Head to ${d.pickupAddress} now.`,
        data: { deliveryId, action: { label: 'Open order', variant: 'purple', route: `/rider/track?id=${deliveryId}` } },
      });
      emailUser(d.rider.userId, `Order ${d.orderTag} is paid: go to the pickup`, `The customer has paid for order ${d.orderTag}. Head to ${d.pickupAddress} now.

Open the Tunnel Express app for the details.`);
    }
    if (d) {
      emitNotification(d.customerId, {
        type: 'PAYMENT',
        title: 'Payment received',
        body: `Thank you. Your rider is on the way to pick up ${d.packageName || 'your package'}.`,
        data: { deliveryId },
      });
    }
    return 'confirmed';
  }

  const early = await prisma.delivery.updateMany({
    where: { id: deliveryId, status: { in: ['FINDING_RIDER', 'PAID'] }, paidAt: null },
    data: { paidAt: now },
  });
  if (early.count) return 'early';

  const d = await prisma.delivery.findUnique({ where: { id: deliveryId }, select: { status: true, orderTag: true, paidAt: true, totalFee: true } });
  if (d && d.paidAt && !['CANCELLED', 'FAILED'].includes(d.status)) return 'already';

  // The money came in for an order that is no longer waiting for it (cancelled, say).
  // It is not sent to riders; a person decides about the refund.
  await notifyAdmins({
    type: 'PAYMENT',
    title: 'Payment arrived for an order that is no longer waiting for it',
    body: `Order ${d?.orderTag ?? deliveryId} is ${d?.status ?? 'missing'}, but its payment${d ? ` of ${naira(d.totalFee)}` : ''} has just been confirmed. Check whether it needs a refund.`,
    data: { deliveryId },
  });
  return 'stray';
}

/**
 * Ask Paystack whether a payment that we still have as waiting has in fact gone through, and if so
 * record it and move the order on. Returns true when the order is now paid.
 */
export async function confirmIfLanded(payment: { id: string; deliveryId: string; status: string; paystackRef: string | null }): Promise<boolean> {
  if (payment.status === 'SUCCESS') return true;
  if (FAKE_PAYMENTS || !payment.paystackRef) return false;
  try {
    const result = await verifyPaystackTransaction(payment.paystackRef);
    if (result?.status !== 'success') return false;
    await prisma.payment.updateMany({ where: { id: payment.id, status: { in: ['PENDING', 'FAILED'] } }, data: { status: 'SUCCESS' } });
    await settlePaid(payment.deliveryId);
    return true;
  } catch {
    return false; // Paystack unreachable or no such transaction: treat as not paid, the webhook still applies later
  }
}

// ─── Timers ─────────────────────────────────────────────

/** Riders who have waited the full time for a payment are let go; the order becomes pay-first. */
export async function releaseLapsedHolds(now = Date.now()): Promise<number> {
  const lapsed = await prisma.delivery.findMany({
    where: { ...UNPAID, status: 'RIDER_ASSIGNED', assignedAt: { lt: new Date(now - payWindowMs()) } },
    select: {
      id: true, orderTag: true, customerId: true, totalFee: true, packageName: true,
      rider: { select: { userId: true } },
      payment: { select: { id: true, deliveryId: true, status: true, paystackRef: true } },
    },
    take: 50,
  });
  let released = 0;
  for (const d of lapsed) {
    // The customer may have paid in the last moments without the app or the webhook telling us yet.
    if (d.payment && (await confirmIfLanded(d.payment))) continue;
    const freed = await prisma.delivery.updateMany({
      where: { id: d.id, status: 'RIDER_ASSIGNED', paidAt: null },
      data: { status: 'PENDING_PAYMENT', riderId: null, assignedAt: null },
    });
    if (!freed.count) continue;
    released++;
    emitDeliveryStatus(d.id, 'PENDING_PAYMENT', { riderReleased: true });
    if (d.rider?.userId) {
      emitNotification(d.rider.userId, {
        type: 'ORDER',
        title: 'Order released: the customer did not pay',
        body: `The customer did not pay for order ${d.orderTag} in time, so it has been taken off your list. You are free to take other orders.`,
        data: { deliveryId: d.id },
      });
    }
    emitNotification(d.customerId, {
      type: 'PAYMENT',
      title: 'Your rider could not wait any longer',
      body: `Order ${d.orderTag} was not paid within ${config.payAfterRider.windowMinutes} minutes, so the rider was released. You have not been charged. Pay ${naira(d.totalFee)} now and we will find you another rider, or cancel the order.`,
      data: { deliveryId: d.id, action: { label: 'Open order', variant: 'purple', route: `/delivery/finding-rider?deliveryId=${d.id}` } },
    });
  }
  return released;
}

/**
 * Orders nothing has been paid for (rider-first ones, and those the customer pays the rider for)
 * that no rider has taken in the time allowed are closed. Nothing was charged.
 */
export async function closeUnansweredOrders(now = Date.now()): Promise<number> {
  const stale = await prisma.delivery.findMany({
    where: {
      status: 'FINDING_RIDER', riderId: null, createdAt: { lt: new Date(now - findRiderMs()) },
      OR: [UNPAID, { paidAt: null, ...IS_PAY_RIDER }],
    },
    select: { id: true, orderTag: true, customerId: true, packageName: true },
    take: 50,
  });
  let closed = 0;
  for (const d of stale) {
    const done = await prisma.delivery.updateMany({
      where: { id: d.id, status: 'FINDING_RIDER', riderId: null, paidAt: null },
      data: { status: 'CANCELLED', cancelledAt: new Date() },
    });
    if (!done.count) continue;
    closed++;
    emitDeliveryStatus(d.id, 'CANCELLED', { noRider: true });
    emitNotification(d.customerId, {
      type: 'ORDER',
      title: 'No rider was available',
      body: `We could not find a rider for ${d.packageName || 'your package'} (order ${d.orderTag}), so the order was closed. You have not been charged. Please try again in a little while.`,
      data: { deliveryId: d.id },
    });
  }
  return closed;
}

/**
 * When the checks below are worth running. The database is billed by the hour it is awake and goes
 * to sleep after five quiet minutes, so a check every 30 seconds around the clock is never free: in
 * December 2026 it used up the whole monthly allowance and took sign-in down with it. The checks
 * therefore read the database only when there can be something to do:
 *  - something was changed through the API since they last ran (noteChange, called from app.ts);
 *  - an order is waiting on a time limit (a rider for a payment, or an unpaid order for a rider);
 *  - nothing has run for QUIET_CHECK_MS: a safety net, and what gives out the weekly reward.
 */
const QUIET_CHECK_MS = 3 * 60 * 60_000;
/** A change is checked again for this long, as its request may still be at work when a check runs. */
const SETTLE_MS = 60_000;
let lastChange = 0;
let lastRun = 0; // 0: the first check after a start always runs
let ordersWaiting = false;

/** A request that may change something has come in. */
export function noteChange() {
  lastChange = Date.now();
}

export function checksDue(now = Date.now()): boolean {
  return ordersWaiting || lastRun === 0 || now - lastRun >= QUIET_CHECK_MS || lastRun <= lastChange + SETTLE_MS;
}

/** Is any order still inside one of the time limits above? */
async function anyOrderWaiting(): Promise<boolean> {
  const one = await prisma.delivery.findFirst({
    where: {
      OR: [
        { ...UNPAID, status: 'RIDER_ASSIGNED' },
        { status: 'FINDING_RIDER', riderId: null, OR: [UNPAID, { paidAt: null, ...IS_PAY_RIDER }] },
      ],
    },
    select: { id: true },
  });
  return !!one;
}

let running = false;
/** One round of the checks, if there can be anything to do. Says whether it ran. */
export async function runOrderChecks(): Promise<boolean> {
  if (running || !checksDue()) return false;
  running = true;
  const startedAt = Date.now();
  try {
    await releaseLapsedHolds();
    await closeUnansweredOrders();
    if (config.payRider.enabled) await chargeMissedCommissions();
    // Coupon balance held for a payment that was never made, on an order since cancelled, goes back.
    await releaseAbandonedHolds();
    // The weekly Top Rider Reward: does nothing unless that promotion is on and a week has just ended.
    await awardTopRider(emitNotification);
    ordersWaiting = await anyOrderWaiting();
    lastRun = startedAt;
  } catch (err) {
    console.error('[order payment] timer failed:', (err as Error).message); // tried again at the next tick
  } finally {
    running = false;
  }
  return true;
}

/** Started once with the server. */
export function startOrderPaymentChecks() {
  setInterval(runOrderChecks, 30_000).unref();
  setTimeout(runOrderChecks, 15_000).unref();
}
