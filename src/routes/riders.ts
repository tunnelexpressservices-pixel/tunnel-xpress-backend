import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { Prisma } from '@prisma/client';
import prisma from '../lib/prisma';
import { AppError } from '../lib/errors';
import { asyncHandler } from '../lib/asyncHandler';
import { authenticate } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { submitVerificationSchema, reviewVerificationSchema, payoutAccountSchema, rateCustomerSchema, riderLocationSchema } from '../schemas';
import { config } from '../config';
import { generateCode } from '../lib/generators';
import { maybeRewardReferral } from '../lib/referralReward';
import { submitRating } from '../lib/ratings';
import { queueDocumentCheck } from '../lib/documentCheck';
import { emitDeliveryStatus, emitNotification } from '../socket';
import { requestWithdrawal, withdrawalStatus } from '../lib/withdrawals';
import { paystackReady, resolveAccountName } from '../lib/paystackTransfers';
import { payBase, riderShareFor, riderShareOf } from '../lib/commission';
import { commissionWaivedAt, rewardRiderForDelivery } from '../lib/promotions';
import { isReviewUser, reviewIds } from '../lib/reviewAccounts';
import { blockedWith } from '../lib/blocks';
import { removePhotos } from '../lib/photoStore';
import { ninFacts, requireNin } from '../lib/ninGate';
import { VEHICLE_NAMES, isVehicle, type Vehicle } from '../lib/pricing';
import { REPORT_LINK_MINUTES, paidHistory, reportToken } from '../lib/earningsReport';
import { serverBase } from './public';
import { MIN_GAP_MS, ON_DELIVERY, WORST_ACCURACY_M, isRealPlace, kmBetween } from '../lib/riderPosition';
import { isUnpaid, assignRider, isAwaitingPayment, payFacts } from '../lib/orderPayment';
import { chargeCommission, commissionOf, earningMark, isPayRider, riderStanding, takesPayRider } from '../lib/riderWallet';
import { chargeSenderInstead } from '../lib/whoPays';

const router = Router();

// Riders can't go online, see or accept jobs until an admin approves their KYC.
const NOT_APPROVED = "Your rider verification hasn't been approved yet. Complete verification in the app — you can accept deliveries once our team approves it.";

router.use(authenticate);

/** Resolve (or lazily create) the RiderProfile for the logged-in user. */
async function getRiderProfile(userId: string) {
  let profile = await prisma.riderProfile.findUnique({ where: { userId } });
  if (!profile) {
    // Auto-provision a profile for seeded/role=RIDER users that lack one.
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
    if (!user || user.role !== 'RIDER') return null;
    profile = await prisma.riderProfile.create({ data: { userId, isApproved: false, availability: 'OFFLINE' } });
  }
  return profile;
}

const ORDER_SELECT = {
  id: true,
  orderTag: true,
  status: true,
  packageName: true,
  packageDescription: true,
  packageImageUrl: true,
  pickupAddress: true,
  pickupLat: true,
  pickupLng: true,
  pickupContactName: true,
  pickupContactPhone: true,
  dropoffAddress: true,
  dropoffLat: true,
  dropoffLng: true,
  dropoffContactName: true,
  dropoffContactPhone: true,
  pickupAltPhone: true,
  dropoffAltPhone: true,
  // The landmark the customer gave for each end.
  pickupNote: true,
  dropoffNote: true,
  totalFee: true,
  distanceKm: true,
  estimatedMinutes: true,
  riderType: true,
  // What the customer said the package weighs, at most; null from an app that does not ask.
  weightKg: true,
  specialInstructions: true,
  // The customer ticked "Fragile": the app shows the rider a warning bar.
  isFragile: true,
  // Read to work out `riderShare` on an order a promotion made cheaper (the rider is paid on the full fee).
  discountAmount: true,
  promoId: true,
  createdAt: true,
  assignedAt: true,
  pickedUpAt: true,
  deliveredAt: true,
  customer: { select: { firstName: true, lastName: true, phone: true, avatarUrl: true } },
  // Read only to work out `riderShare`; not sent to the app as it is.
  riderEarning: { select: { amount: true } },
  // Read only to work out where the payment stands; sent as `paid`, `awaitingPayment`, `payBy`.
  paidAt: true,
  payment: { select: { status: true, metadata: true } },
} as const;

type OrderRow = Prisma.DeliveryGetPayload<{ select: typeof ORDER_SELECT }>;

/**
 * An order as the rider's app gets it. `riderShare` is what this rider gets for it, so the app never
 * has to know the commission: the recorded earning once delivered, today's commission before that.
 */
function forRider(order: OrderRow, earned?: number) {
  const { riderEarning, payment, paidAt, ...rest } = order;
  // Until the order is paid for nobody is given anybody's number: the rider has not set off, and the
  // customer's rider is likewise shown without one (routes/deliveries.ts). They can use the in-app chat.
  const shown = isUnpaid(order)
    ? { ...rest, pickupContactPhone: null, dropoffContactPhone: null, pickupAltPhone: null, dropoffAltPhone: null, customer: rest.customer ? { ...rest.customer, phone: null } : rest.customer }
    : rest;
  const riderShare = earned ?? riderShareFor(order);
  // An order the customer pays the rider for: the rider collects the whole fee, and our commission
  // comes out of their wallet when it is delivered. For every other order both are null.
  const direct = isPayRider(order);
  return {
    ...shown,
    riderShare,
    ...payFacts(order),
    collectAmount: direct ? Math.round(order.totalFee) : null,
    commissionDue: direct ? Math.max(0, Math.round(order.totalFee) - riderShare) : null,
  };
}

/**
 * A delivered order the customer paid the rider for: our commission comes out of the rider's wallet.
 * The delivery itself is never held up by this: if it cannot be taken now, the timer in
 * lib/orderPayment.ts takes it (chargeMissedCommissions).
 */
async function takeCommission(delivery: { id: string; orderTag: string; totalFee: number }, riderUserId: string) {
  await chargeCommission(delivery, riderUserId).catch((err) => {
    console.error(`[rider wallet] commission for ${delivery.orderTag} not taken yet:`, (err as Error).message);
  });
}

/** Said to a rider who tries to move an order on before the customer has paid for it. */
const NOT_PAID_YET = 'The customer has not paid for this order yet. Please wait: we will notify you as soon as the payment is in.';

// ─── AVAILABLE ORDERS (awaiting a rider) ────────────────
router.get(
  '/available-orders',
  asyncHandler(async (req: Request, res: Response) => {
    const profile = await getRiderProfile(req.user!.userId);
    if (!profile) throw new AppError('Not a rider account', 403);
    if (!profile.isApproved) return res.json({ success: true, data: [] });
    const review = await isReviewUser(profile.userId);

    const orders = await prisma.delivery.findMany({
      where: {
        riderId: null,
        status: { in: ['FINDING_RIDER', 'PAID'] },
        // Only orders for the vehicle this rider drives: the customer chose it, and paid for it.
        riderType: profile.vehicleType,
        NOT: { declinedRiderIds: { has: profile.id } },
        // Nobody this rider has blocked or been blocked by. A store reviewer's test orders and real
        // orders are kept apart (lib/reviewAccounts.ts).
        customerId: review ? { in: await reviewIds() } : { notIn: [...(await blockedWith(profile.userId)), ...(await reviewIds())] },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: ORDER_SELECT,
    });

    // Orders the customer pays the rider for are shown only to riders who chose to be paid that way.
    // Such a rider sees them all; `canAccept` is false, with what is missing, when their wallet
    // cannot cover our commission on one. (Left out by hand, not in the query: most orders have no
    // payment record at this point, and "not marked" cannot be asked of a record that is not there.)
    const direct = orders.some((o) => isPayRider(o));
    const standing = direct ? await riderStanding(req.user!.userId, profile.id) : null;
    const takes = review || (!!standing && takesPayRider(standing));
    // On a no-commission day (lib/promotions.ts) nothing will be taken, so no wallet balance is needed.
    const waived = review || (direct ? await commissionWaivedAt(new Date()).catch(() => false) : false);

    const shown = orders
      .filter((o) => !isPayRider(o) || takes)
      .map((o) => {
        // A request nobody has accepted: a rider browsing it is given no phone numbers. They come
        // with the order once it is theirs (and paid for).
        const row = { ...forRider(o), pickupContactPhone: null, dropoffContactPhone: null, pickupAltPhone: null, dropoffAltPhone: null };
        if (row.customer) row.customer = { ...row.customer, phone: null };
        const short = isPayRider(o) && standing && !waived ? Math.max(0, commissionOf(o.totalFee) - Math.max(0, standing.available)) : 0;
        return { ...row, canAccept: short === 0, blocked: short > 0 ? ('WALLET_LOW' as const) : null, shortBy: short > 0 ? short : null };
      });

    res.json({ success: true, data: shown });
  })
);

// ─── MY ORDERS (assigned to this rider) ─────────────────
router.get(
  '/my-orders',
  asyncHandler(async (req: Request, res: Response) => {
    const profile = await getRiderProfile(req.user!.userId);
    if (!profile) throw new AppError('Not a rider account', 403);

    const orders = await prisma.delivery.findMany({
      where: { riderId: profile.id },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: ORDER_SELECT,
    });

    res.json({ success: true, data: orders.map((o) => forRider(o)) });
  })
);

// ─── ACCEPT AN ORDER ────────────────────────────────────
router.post(
  '/orders/:id/accept',
  asyncHandler(async (req: Request, res: Response) => {
    const profile = await getRiderProfile(req.user!.userId);
    if (!profile) throw new AppError('Not a rider account', 403);

    if (!profile.isApproved) throw new AppError(NOT_APPROVED, 403);
    // A verified NIN, where that rule is on (lib/ninGate.ts).
    await requireNin(req, req.user!.userId, 'rider');
    // The request list only shows orders for the rider's own vehicle; this holds for an order opened
    // another way (an old notice, or a vehicle changed since). An admin may still assign any rider.
    const wanted = await prisma.delivery.findUnique({ where: { id: String(req.params.id) }, select: { riderType: true, riderId: true } });
    if (wanted && !wanted.riderId && wanted.riderType !== profile.vehicleType) {
      throw new AppError(`This order needs: ${VEHICLE_NAMES[wanted.riderType]}. Your vehicle is set as: ${VEHICLE_NAMES[profile.vehicleType]}. If that is wrong, change it in Account, under Vehicle.`, 403);
    }

    // Shared with the admin's Assign Rider (lib/orderPayment.ts). On an order that is paid for after
    // a rider accepts, the rider now waits for the customer's payment before setting off.
    const user = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { firstName: true, lastName: true } });
    const name = [user?.firstName, user?.lastName].filter(Boolean).join(' ') || 'A rider';
    await assignRider(String(req.params.id), { id: profile.id, userId: req.user!.userId, name }, 'rider');

    const updated = await prisma.delivery.findUnique({ where: { id: String(req.params.id) }, select: ORDER_SELECT });
    res.json({ success: true, data: forRider(updated!) });
  })
);

// ─── DECLINE AN ORDER ───────────────────────────────────
router.post(
  '/orders/:id/decline',
  asyncHandler(async (req: Request, res: Response) => {
    const profile = await getRiderProfile(req.user!.userId);
    if (!profile) throw new AppError('Not a rider account', 403);

    const delivery = await prisma.delivery.findUnique({ where: { id: String(req.params.id) }, select: { id: true, declinedRiderIds: true } });
    if (!delivery) throw new AppError('Order not found', 404);

    if (!delivery.declinedRiderIds.includes(profile.id)) {
      await prisma.delivery.update({
        where: { id: delivery.id },
        data: { declinedRiderIds: { push: profile.id } },
      });
    }
    res.json({ success: true, data: { declined: true } });
  })
);

// ─── THE RECIPIENT DID NOT PAY ──────────────────────────
// On an order the recipient was to pay the rider for: the rider reports, before handing the package
// over, that they were not paid. The sender agreed to this when booking, so their account pays and
// the rider is paid by the company instead (lib/whoPays.ts).
router.post(
  '/orders/:id/recipient-not-paid',
  asyncHandler(async (req: Request, res: Response) => {
    const profile = await getRiderProfile(req.user!.userId);
    if (!profile) throw new AppError('Not a rider account', 403);
    const done = await chargeSenderInstead(String(req.params.id), { profileId: profile.id, userId: req.user!.userId });
    res.json({
      success: true,
      data: {
        charged: true,
        amount: done.amount,
        message: 'The sender has been charged for this delivery. Do not collect money from the recipient: hand over the package and complete the delivery. Tunnel Express will pay you for this trip.',
      },
    });
  })
);

// ─── ADVANCE ORDER STATUS ───────────────────────────────
const NEXT_STATUS: Record<string, 'PICKED_UP' | 'IN_TRANSIT' | 'DELIVERED'> = {
  RIDER_ASSIGNED: 'PICKED_UP',
  PICKED_UP: 'IN_TRANSIT',
  IN_TRANSIT: 'DELIVERED',
};

router.post(
  '/orders/:id/status',
  asyncHandler(async (req: Request, res: Response) => {
    const profile = await getRiderProfile(req.user!.userId);
    if (!profile) throw new AppError('Not a rider account', 403);

    const target = req.body?.status as string | undefined;

    const delivery = await prisma.delivery.findUnique({
      where: { id: String(req.params.id) },
      include: { payment: { select: { status: true, metadata: true } } },
    });
    if (!delivery) throw new AppError('Order not found', 404);
    if (delivery.riderId !== profile.id) throw new AppError('This is not your order', 403);
    if (isAwaitingPayment(delivery)) throw new AppError(NOT_PAID_YET, 409);

    // Allow an explicit target if it's the valid next step, else auto-advance.
    const expected = NEXT_STATUS[delivery.status];
    if (!expected) throw new AppError('Order cannot be advanced further', 400);
    if (target && target !== expected) throw new AppError(`Next step must be ${expected}`, 400);

    const data: any = { status: expected };
    if (expected === 'PICKED_UP') data.pickedUpAt = new Date();
    if (expected === 'DELIVERED') data.deliveredAt = new Date();

    // Only one request moves the order on. A second tap in the same moment finds it moved, and is
    // answered with the order as it now stands: the trip, the earning and the commission are
    // counted once.
    const moved = await prisma.delivery.updateMany({ where: { id: delivery.id, status: delivery.status }, data });
    if (!moved.count) {
      const current = await prisma.delivery.findUnique({ where: { id: delivery.id }, select: ORDER_SELECT });
      return res.json({ success: true, data: forRider(current!) });
    }

    let earned: number | undefined;
    if (expected === 'DELIVERED') {
      await prisma.riderProfile.update({
        where: { id: profile.id },
        data: { totalDeliveries: { increment: 1 } },
      });
      // Record what the rider gets for this trip (idempotent on deliveryId).
      const amount = riderShareOf(payBase(delivery));
      const direct = isPayRider(delivery);
      const earning = await prisma.riderEarning.upsert({
        where: { deliveryId: delivery.id },
        create: { riderProfileId: profile.id, deliveryId: delivery.id, amount, distanceKm: delivery.distanceKm ?? 0, ...earningMark(direct) },
        update: {},
      });
      earned = earning.amount;
      if (direct) await takeCommission(delivery, req.user!.userId);
      // Whatever the running rider promotions add for this trip (nothing while they are all off).
      await rewardRiderForDelivery(delivery, { profileId: profile.id, userId: req.user!.userId }, earning.amount, direct, emitNotification);
      // First completed delivery for a referred customer or rider: both sides of that referral are rewarded.
      await maybeRewardReferral(delivery.customerId, 'CUSTOMER');
      await maybeRewardReferral(req.user!.userId, 'RIDER');
    }

    emitDeliveryStatus(delivery.id, expected);
    const notif: Record<string, { title: string; body: string }> = {
      PICKED_UP: { title: 'Package Picked Up', body: 'Your package has been picked up and is on its way.' },
      IN_TRANSIT: { title: 'In Transit', body: 'Your package is now in transit.' },
      DELIVERED: { title: 'Delivered', body: 'Your package has been delivered successfully.' },
    };
    if (notif[expected]) emitNotification(delivery.customerId, { type: 'ORDER', ...notif[expected], data: { deliveryId: delivery.id } });
    tellRider(req.user!.userId, expected, delivery, earned);

    // Read after the steps above, so the answer has what they changed (paid, once the commission is taken).
    const updated = await prisma.delivery.findUnique({ where: { id: delivery.id }, select: ORDER_SELECT });
    res.json({ success: true, data: forRider(updated!, earned) });
  })
);

// ─── RIDER RATES THE CUSTOMER ───────────────────────────
router.post(
  '/orders/:id/rate-customer',
  validate(rateCustomerSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { score, comment } = req.body as { score: number; comment?: string };
    // Rider rating the customer — unified rating pipeline (auth, de-dupe, averages).
    const rating = await submitRating({
      kind: 'CUSTOMER',
      raterId: req.user!.userId,
      deliveryId: String(req.params.id),
      score,
      comment,
    });

    res.json({ success: true, data: { rated: true, id: rating.id } });
  })
);

// ─── VERIFY DROPOFF CODE → COMPLETE DELIVERY ────────────
// The rider's own record of the steps of a delivery, for their notifications list (Figma "Rider App
// (Notifications History Flow)": "Pickup confirmed", "Delivery completed"). `forRider` tells the
// app these are the rider's notices, so their buttons lead to the rider's screens.
function tellRider(userId: string, step: string, delivery: { id: string; orderTag: string }, earned?: number | null) {
  if (step === 'PICKED_UP') {
    emitNotification(userId, { type: 'ORDER', title: 'Pickup confirmed', body: `You have picked up ${delivery.orderTag}. Head to the drop-off.`, data: { deliveryId: delivery.id, forRider: true } });
  } else if (step === 'DELIVERED') {
    const money = earned ? ` ₦${Math.round(earned).toLocaleString()} has been added to your earnings.` : '';
    emitNotification(userId, { type: 'ORDER', title: 'Delivery completed', body: `You have delivered ${delivery.orderTag}.${money}`, data: { deliveryId: delivery.id, forRider: true } });
  }
}

// A four-digit code could be guessed in a few thousand tries, so only three are allowed per code.
const MAX_CODE_TRIES = 3;
const MAX_CODE_RESENDS = 5;
const CODE_RESEND_GAP_MS = 30 * 1000;
// The tries come back after this wait, so a rider on an older app (whose "resend" button sends
// nothing) is never stuck on an order for good. Three guesses every ten minutes is still far too
// slow to guess a code.
const CODE_LOCK_MS = 10 * 60 * 1000;
const NO_TRIES_LEFT = 'No tries left for this code. Send the customer a new code and ask them for it, or try again in 10 minutes.';

// The rider asks for a new drop-off code to be sent to the customer (Figma "Resend Unique Code to
// Customer"). The old code stops working, the customer is told the new one, and the rider's three
// tries start again.
router.post(
  '/orders/:id/resend-code',
  asyncHandler(async (req: Request, res: Response) => {
    const profile = await getRiderProfile(req.user!.userId);
    if (!profile) throw new AppError('Not a rider account', 403);
    const delivery = await prisma.delivery.findUnique({ where: { id: String(req.params.id) } });
    if (!delivery) throw new AppError('Order not found', 404);
    if (delivery.riderId !== profile.id) throw new AppError('This is not your order', 403);
    if (!['RIDER_ASSIGNED', 'PICKED_UP', 'IN_TRANSIT'].includes(delivery.status)) throw new AppError('This order is no longer active.', 400);
    if (delivery.codeResends >= MAX_CODE_RESENDS) throw new AppError('No more codes can be sent for this order. Please contact support.', 429);
    const since = delivery.codeSentAt ? Date.now() - delivery.codeSentAt.getTime() : Infinity;
    if (since < CODE_RESEND_GAP_MS) {
      throw new AppError(`A code was sent a moment ago. You can send another in ${Math.ceil((CODE_RESEND_GAP_MS - since) / 1000)} seconds.`, 429);
    }

    const dropoffCode = generateCode();
    await prisma.delivery.update({
      where: { id: delivery.id },
      data: { dropoffCode, codeAttempts: 0, codeLockedAt: null, codeResends: { increment: 1 }, codeSentAt: new Date() },
    });
    emitNotification(delivery.customerId, {
      type: 'ORDER',
      title: 'New delivery code',
      body: `Your rider asked for a new code for ${delivery.orderTag}. Your delivery code is now ${dropoffCode}. Give it to the rider only when your package is in your hands.`,
      data: { deliveryId: delivery.id },
    });
    // The customer's open screens show the code: tell them to load it again.
    emitDeliveryStatus(delivery.id, delivery.status);
    res.json({ success: true, data: { triesLeft: MAX_CODE_TRIES, resendsLeft: MAX_CODE_RESENDS - delivery.codeResends - 1, waitSeconds: CODE_RESEND_GAP_MS / 1000 } });
  })
);

router.post(
  '/orders/:id/verify-code',
  asyncHandler(async (req: Request, res: Response) => {
    const profile = await getRiderProfile(req.user!.userId);
    if (!profile) throw new AppError('Not a rider account', 403);

    const code = String(req.body?.code || '').trim();
    const stage = req.body?.stage === 'pickup' ? 'pickup' : 'dropoff';
    const delivery = await prisma.delivery.findUnique({
      where: { id: String(req.params.id) },
      include: { payment: { select: { status: true, metadata: true } } },
    });
    if (!delivery) throw new AppError('Order not found', 404);
    if (delivery.riderId !== profile.id) throw new AppError('This is not your order', 403);
    if (isAwaitingPayment(delivery)) throw new AppError(NOT_PAID_YET, 409);
    // An order that is no longer under way (cancelled, or handed back for payment) cannot be completed.
    if (!['RIDER_ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'DELIVERED'].includes(delivery.status)) {
      throw new AppError('This order is no longer active.', 400);
    }

    // ── Pickup leg: verify the pickup code → PICKED_UP ──
    if (stage === 'pickup') {
      if (['PICKED_UP', 'IN_TRANSIT', 'DELIVERED'].includes(delivery.status)) {
        return res.json({ success: true, data: { id: delivery.id, status: delivery.status } });
      }
      if (!delivery.pickupCode || code !== delivery.pickupCode) {
        throw new AppError('That code is incorrect. Ask the customer to confirm it.', 400);
      }
      const picked = await prisma.delivery.updateMany({
        where: { id: delivery.id, status: 'RIDER_ASSIGNED' },
        data: { status: 'PICKED_UP', pickedUpAt: new Date() },
      });
      const updated = await prisma.delivery.findUnique({ where: { id: delivery.id }, select: ORDER_SELECT });
      // The code sent twice in the same moment: the second is answered, but announces nothing again.
      if (picked.count) {
        emitDeliveryStatus(delivery.id, 'PICKED_UP');
        emitNotification(delivery.customerId, { type: 'ORDER', title: 'Package Picked Up', body: 'Your package has been picked up and is on its way.', data: { deliveryId: delivery.id } });
        tellRider(req.user!.userId, 'PICKED_UP', delivery);
      }
      return res.json({ success: true, data: forRider(updated!) });
    }

    // ── Dropoff leg: verify the dropoff code → DELIVERED ──
    if (delivery.status === 'DELIVERED') {
      return res.json({ success: true, data: { id: delivery.id, status: 'DELIVERED' } });
    }
    // Three wrong guesses and this code is finished: the rider sends the customer a new one.
    // The try is counted BEFORE the code is looked at, in one statement, so guesses sent at the same
    // moment cannot each find "none used yet": only three ever reach the comparison below.
    const counted = await prisma.delivery.updateMany({
      where: { id: delivery.id, codeAttempts: { lt: MAX_CODE_TRIES } },
      data: { codeAttempts: { increment: 1 } },
    });
    if (!counted.count) {
      // All three used. Once the wait is over this guess becomes the first of three new tries
      // (again in one statement: only one of several guesses sent together reopens them).
      const reopened = await prisma.delivery.updateMany({
        where: { id: delivery.id, codeAttempts: { gte: MAX_CODE_TRIES }, codeLockedAt: { lt: new Date(Date.now() - CODE_LOCK_MS) } },
        data: { codeAttempts: 1, codeLockedAt: null },
      });
      if (!reopened.count) throw new AppError(NO_TRIES_LEFT, 429);
    }
    if (!delivery.dropoffCode || code !== delivery.dropoffCode) {
      const now = await prisma.delivery.findUnique({ where: { id: delivery.id }, select: { codeAttempts: true } });
      const left = Math.max(0, MAX_CODE_TRIES - (now?.codeAttempts ?? MAX_CODE_TRIES));
      // The last try starts the wait.
      if (left === 0) await prisma.delivery.updateMany({ where: { id: delivery.id, codeLockedAt: null }, data: { codeLockedAt: new Date() } });
      throw new AppError(left > 0 ? `That code is incorrect. Ask the customer to confirm it. ${left} ${left === 1 ? 'try' : 'tries'} left.` : NO_TRIES_LEFT, left > 0 ? 400 : 429);
    }

    // Only one request completes the delivery. The code sent twice in the same moment: the second
    // finds it done and is answered as for an order already delivered, so the trip, the earning and
    // the commission are counted once.
    const done = await prisma.delivery.updateMany({
      where: { id: delivery.id, status: { in: ['RIDER_ASSIGNED', 'PICKED_UP', 'IN_TRANSIT'] } },
      data: { status: 'DELIVERED', deliveredAt: new Date(), pickedUpAt: delivery.pickedUpAt ?? new Date() },
    });
    if (!done.count) return res.json({ success: true, data: { id: delivery.id, status: 'DELIVERED' } });

    await prisma.riderProfile.update({ where: { id: profile.id }, data: { totalDeliveries: { increment: 1 } } });
    const amount = riderShareOf(payBase(delivery));
    const direct = isPayRider(delivery);
    const earning = await prisma.riderEarning.upsert({
      where: { deliveryId: delivery.id },
      create: { riderProfileId: profile.id, deliveryId: delivery.id, amount, distanceKm: delivery.distanceKm ?? 0, ...earningMark(direct) },
      update: {},
    });
    if (direct) await takeCommission(delivery, req.user!.userId);
    await rewardRiderForDelivery(delivery, { profileId: profile.id, userId: req.user!.userId }, earning.amount, direct, emitNotification);
    await maybeRewardReferral(delivery.customerId, 'CUSTOMER');
    await maybeRewardReferral(req.user!.userId, 'RIDER');

    emitDeliveryStatus(delivery.id, 'DELIVERED');
    emitNotification(delivery.customerId, { type: 'ORDER', title: 'Delivered', body: 'Your package has been delivered successfully.', data: { deliveryId: delivery.id } });
    tellRider(req.user!.userId, 'DELIVERED', delivery, earning.amount);

    const updated = await prisma.delivery.findUnique({ where: { id: delivery.id }, select: ORDER_SELECT });
    res.json({ success: true, data: forRider(updated!, earning.amount) });
  })
);

// ─── KYC VERIFICATION ───────────────────────────────────

/**
 * A rider's verification as their own app gets it. The document check's report stays on the server:
 * it names other riders (duplicates) and shows how the checker decides.
 */
function forRiderApp<T extends Record<string, unknown>>(verification: T | null) {
  if (!verification) return null;
  const { checkReport, checkVerdict, checkedAt, photoReadings, autoSentBack, autoSentBackAt, ...own } = verification;
  return own;
}

// Current rider's verification status + submitted bundle (if any).
router.get(
  '/verification',
  asyncHandler(async (req: Request, res: Response) => {
    const profile = await getRiderProfile(req.user!.userId);
    if (!profile) throw new AppError('Not a rider account', 403);

    const verification = await prisma.riderVerification.findUnique({
      where: { riderProfileId: profile.id },
    });

    res.json({
      success: true,
      data: { status: profile.verificationStatus, verification: forRiderApp(verification) },
    });
  })
);

// Submit (or re-submit) the KYC bundle → status PENDING.
router.post(
  '/verification',
  validate(submitVerificationSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const profile = await getRiderProfile(req.user!.userId);
    if (!profile) throw new AppError('Not a rider account', 403);

    const { photoReadings, ...body } = req.body as Record<string, unknown>;
    // Readings belong to these photos only: an older app sends none, and the last ones must not linger.
    const readings = photoReadings ?? Prisma.DbNull;

    const before = await prisma.riderVerification.findUnique({
      where: { riderProfileId: profile.id },
      select: { idFrontUrl: true, idBackUrl: true, selfieUrl: true, permitUrl: true, vehiclePhotoUrl: true },
    });
    const verification = await prisma.riderVerification.upsert({
      where: { riderProfileId: profile.id },
      create: { riderProfileId: profile.id, status: 'PENDING', submittedAt: new Date(), ...body, photoReadings: readings } as any,
      // A new submission makes the previous check result stale.
      update: { status: 'PENDING', rejectionReason: null, reviewedAt: null, submittedAt: new Date(), checkVerdict: null, checkedAt: null, autoSentBackAt: null, ...body, photoReadings: readings } as any,
    });

    await prisma.riderProfile.update({
      where: { id: profile.id },
      data: {
        verificationStatus: 'PENDING',
        isApproved: false, // can't take orders until reviewed
        // Keep the rider's working fields in sync with what they submitted.
        plateNumber: (body.plateNumber as string) || profile.plateNumber,
        licenseNumber: (body.permitNumber as string) || profile.licenseNumber,
      },
    });

    // Check the documents in the background; the admin sees the result on the rider's page. Plainly
    // wrong documents are sent straight back to the rider instead (lib/documentCheck).
    queueDocumentCheck(profile.id, { fresh: true });
    // ID photos that have just been replaced are not kept. (One that was sent again is still in use.)
    if (before) void removePhotos(Object.values(before)).catch(() => {});

    res.status(201).json({ success: true, data: { status: 'PENDING', verification: forRiderApp(verification) } });
  })
);

// Review a rider's submission (ADMIN; also allowed self-review in non-production for testing).
router.post(
  '/verification/review',
  validate(reviewVerificationSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const isAdmin = req.user!.role === 'ADMIN';
    const allowSelf = config.env !== 'production';
    if (!isAdmin && !allowSelf) throw new AppError('Insufficient permissions', 403);

    const { decision, reason } = req.body as { decision: 'approve' | 'reject'; reason?: string };
    const targetProfileId = (req.body.riderProfileId as string | undefined) || (await getRiderProfile(req.user!.userId))?.id;
    if (!targetProfileId) throw new AppError('Rider profile not found', 404);

    const verification = await prisma.riderVerification.findUnique({ where: { riderProfileId: targetProfileId } });
    if (!verification) throw new AppError('No verification submitted', 404);

    const approved = decision === 'approve';
    const updated = await prisma.riderVerification.update({
      where: { riderProfileId: targetProfileId },
      data: {
        status: approved ? 'APPROVED' : 'REJECTED',
        rejectionReason: approved ? null : reason || 'Your data are not consistent with data on ID, please review and re-upload.',
        reviewedAt: new Date(),
        // A person has decided: the count of automatic send-backs starts again.
        autoSentBack: 0,
        autoSentBackAt: null,
      },
    });

    const rider = await prisma.riderProfile.update({
      where: { id: targetProfileId },
      data: { verificationStatus: approved ? 'APPROVED' : 'REJECTED', isApproved: approved },
      select: { userId: true },
    });

    emitNotification(rider.userId, {
      type: 'RIDER',
      title: approved ? 'Verification Approved' : 'Verification Rejected',
      body: approved
        ? 'Your account has been verified. You can now go online.'
        : updated.rejectionReason || 'Your verification was rejected. Please review and re-upload.',
    });

    res.json({ success: true, data: { status: updated.status, verification: isAdmin ? updated : forRiderApp(updated) } });
  })
);

// ─── RIDER SUMMARY ──────────────────────────────────────
router.get(
  '/me',
  asyncHandler(async (req: Request, res: Response) => {
    const profile = await getRiderProfile(req.user!.userId);
    if (!profile) throw new AppError('Not a rider account', 403);
    res.json({
      success: true,
      data: {
        online: profile.availability === 'ONLINE',
        availability: profile.availability,
        isApproved: profile.isApproved,
        verificationStatus: profile.verificationStatus,
        totalDeliveries: profile.totalDeliveries,
        avgRating: profile.avgRating,
        vehicleType: profile.vehicleType,
        plateNumber: profile.plateNumber,
        vehicleColor: profile.vehicleColor,
        // Where the rider's NIN stands and whether it is what keeps them offline (lib/ninGate.ts).
        nin: await ninFacts(req, req.user!.userId, 'rider'),
      },
    });
  })
);

// ─── UPDATE RIDER VEHICLE / PROFILE ─────────────────────
router.patch(
  '/profile',
  asyncHandler(async (req: Request, res: Response) => {
    const profile = await getRiderProfile(req.user!.userId);
    if (!profile) throw new AppError('Not a rider account', 403);

    const data: { vehicleType?: Vehicle; plateNumber?: string; vehicleColor?: string } = {};
    const vt = req.body?.vehicleType;
    if (isVehicle(vt)) data.vehicleType = vt;
    if (typeof req.body?.plateNumber === 'string') data.plateNumber = req.body.plateNumber.trim().toUpperCase();
    if (typeof req.body?.vehicleColor === 'string') data.vehicleColor = req.body.vehicleColor.trim();

    const updated = await prisma.riderProfile.update({
      where: { id: profile.id },
      data,
      select: { vehicleType: true, plateNumber: true, vehicleColor: true },
    });
    res.json({ success: true, data: updated });
  })
);

// ─── AVAILABILITY (online toggle) ───────────────────────
router.patch(
  '/availability',
  asyncHandler(async (req: Request, res: Response) => {
    const profile = await getRiderProfile(req.user!.userId);
    if (!profile) throw new AppError('Not a rider account', 403);
    const online = req.body?.online === true || req.body?.availability === 'ONLINE';
    if (online && !profile.isApproved) throw new AppError(NOT_APPROVED, 403);
    // A verified NIN, where that rule is on (lib/ninGate.ts). Going offline is never held back.
    if (online) await requireNin(req, req.user!.userId, 'rider');
    // Going offline means "stop following me": the position is deleted, not left to go stale. The
    // one exception is a rider in the middle of a delivery, whose customer is still watching the map.
    const forget = !online && !(await hasActiveDelivery(profile.id));
    const updated = await prisma.riderProfile.update({
      where: { id: profile.id },
      data: {
        availability: online ? 'ONLINE' : 'OFFLINE',
        ...(forget ? { currentLat: null, currentLng: null, lastLocationAt: null } : {}),
      },
      select: { availability: true },
    });
    res.json({ success: true, data: { availability: updated.availability, online: updated.availability === 'ONLINE' } });
  })
);

// ─── POSITION (sent by the rider's app) ─────────────────
// The app sends this while the rider is online or on a delivery and has the app open. It is what
// the admin console's "X km from pickup", the ranking of riders for a new order and the customer's
// live map are built on (see lib/riderPosition.ts). A rider can only ever report their own position:
// it is written to the profile of whoever the sign-in token belongs to.
//
// `stored: false` is a normal answer, not an error. `reason: 'offline'` tells the app to stop sending.
const locationLimiter = rateLimit({
  windowMs: 60_000,
  max: 30, // per rider. The app sends at most one every 10 seconds.
  keyGenerator: (req) => req.user!.userId,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many position updates. Please slow down.' },
});

/** How close to the drop-off (km, straight line) the rider is when the customer is told "arrives soon". */
const ARRIVING_WITHIN_KM = 1;
const ARRIVING_TITLE = 'Rider arrives soon';

/**
 * "Rider arrives soon": told to the customer once per delivery, the first time the rider carrying
 * their package reports a position close to the drop-off. The notice itself is the record that it
 * was said, so nothing new is stored on the order.
 */
async function tellCustomerRiderIsNear(riderId: string, lat: number, lng: number): Promise<void> {
  const carrying = await prisma.delivery.findMany({
    where: { riderId, status: { in: ['PICKED_UP', 'IN_TRANSIT'] } },
    select: { id: true, customerId: true, dropoffLat: true, dropoffLng: true },
    take: 5,
  });
  for (const d of carrying) {
    const km = kmBetween({ lat, lng }, d.dropoffLat, d.dropoffLng);
    if (km > ARRIVING_WITHIN_KM) continue;
    const said = await prisma.notification.findFirst({
      where: { userId: d.customerId, title: ARRIVING_TITLE, data: { path: ['deliveryId'], equals: d.id } },
      select: { id: true },
    });
    if (said) continue;
    // A town-traffic pace of about 20 km/h, never less than a minute.
    const minutes = Math.max(1, Math.round((km / 20) * 60));
    await emitNotification(d.customerId, {
      type: 'ORDER',
      title: ARRIVING_TITLE,
      body: `Your rider is about ${minutes} minute${minutes === 1 ? '' : 's'} away. Please stay reachable.`,
      data: { deliveryId: d.id, arriving: true },
    });
  }
}

async function hasActiveDelivery(riderId: string): Promise<boolean> {
  return (await prisma.delivery.count({ where: { riderId, status: { in: [...ON_DELIVERY] } } })) > 0;
}

router.post(
  '/location',
  locationLimiter,
  validate(riderLocationSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const profile = await getRiderProfile(req.user!.userId);
    if (!profile) throw new AppError('Not a rider account', 403);
    const { lat, lng, accuracy } = req.body as { lat: number; lng: number; accuracy?: number | null };

    const onDelivery = await hasActiveDelivery(profile.id);
    const answer = (stored: boolean, reason?: 'offline' | 'no_fix' | 'inaccurate' | 'too_soon') =>
      res.json({ success: true, data: { stored, ...(reason ? { reason } : {}), onDelivery } });

    // An offline rider has said "not now", so nothing is kept, whatever the app sends.
    if (!profile.isApproved || (profile.availability === 'OFFLINE' && !onDelivery)) return answer(false, 'offline');
    if (!isRealPlace(lat, lng)) return answer(false, 'no_fix');
    if (accuracy != null && accuracy > WORST_ACCURACY_M) return answer(false, 'inaccurate');
    if (profile.lastLocationAt && Date.now() - profile.lastLocationAt.getTime() < MIN_GAP_MS) return answer(false, 'too_soon');

    await prisma.riderProfile.update({
      where: { id: profile.id },
      data: { currentLat: lat, currentLng: lng, lastLocationAt: new Date() },
      select: { id: true },
    });
    answer(true);
    // After the answer, and never allowed to fail the report.
    if (onDelivery) tellCustomerRiderIsNear(profile.id, lat, lng).catch(() => {});
  })
);

// ─── EARNINGS ───────────────────────────────────────────
// range=pending → unpaid ledger + breakdown; range=paid → settled payout history.
router.get(
  '/earnings',
  asyncHandler(async (req: Request, res: Response) => {
    const profile = await getRiderProfile(req.user!.userId);
    if (!profile) throw new AppError('Not a rider account', 403);

    const range = String(req.query.range || 'pending');
    const account = await prisma.riderPayoutAccount.findUnique({ where: { riderProfileId: profile.id } });
    const hasPayoutDetails = !!account && account.status === 'VERIFIED';

    if (range === 'paid') {
      // Payouts are recorded only when money has actually been sent (lib/earningsReport.ts).
      const { totalPaid, history } = await paidHistory(profile.id);
      return res.json({ success: true, data: { totalPaid, history, hasPayoutDetails } });
    }

    const earnings = await prisma.riderEarning.findMany({
      where: { riderProfileId: profile.id, status: 'PENDING' },
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: { delivery: { select: { orderTag: true, packageName: true, pickupAddress: true, dropoffAddress: true } } },
    });
    const totalPending = earnings.reduce((s, e) => s + e.amount, 0);
    const withdrawal = await withdrawalStatus(profile.id);
    const readyBefore = Date.now() - withdrawal.holdHours * 3_600_000;
    const breakdown = earnings.map((e) => ({
      id: e.id,
      // Where this earning stands for withdrawing: in a withdrawal on its way, ready, or still inside the waiting time.
      state: e.payoutId ? 'processing' : e.createdAt.getTime() <= readyBefore ? 'ready' : 'hold',
      deliveryId: e.deliveryId ?? '',
      orderTag: e.delivery?.orderTag ?? 'BONUS',
      packageName: e.delivery?.packageName ?? e.label ?? 'Bonus',
      pickupAddress: e.delivery?.pickupAddress ?? null,
      dropoffAddress: e.delivery?.dropoffAddress ?? null,
      label: e.label,
      distanceKm: e.distanceKm,
      amount: e.amount,
      date: e.createdAt,
    }));

    // Today-vs-yesterday delta for the "up/down by X% from yesterday" pill.
    const startToday = new Date(); startToday.setHours(0, 0, 0, 0);
    const startYest = new Date(startToday); startYest.setDate(startYest.getDate() - 1);
    const [todayAgg, yestAgg] = await Promise.all([
      prisma.riderEarning.aggregate({ where: { riderProfileId: profile.id, createdAt: { gte: startToday } }, _sum: { amount: true } }),
      prisma.riderEarning.aggregate({ where: { riderProfileId: profile.id, createdAt: { gte: startYest, lt: startToday } }, _sum: { amount: true } }),
    ]);
    const todaySum = todayAgg._sum.amount ?? 0;
    const yestSum = yestAgg._sum.amount ?? 0;
    const deltaPct = yestSum > 0 ? Math.round(((todaySum - yestSum) / yestSum) * 100) : null;

    res.json({ success: true, data: { totalPending, breakdown, hasPayoutDetails, deltaPct, withdrawal } });
  })
);

// ─── EARNINGS REPORT (a PDF file) ───────────────────────
// "Download report": the app asks for a link and opens it in the phone's browser, which saves the
// file. The link works for ten minutes and only for this rider's report (lib/earningsReport.ts).
router.post(
  '/earnings/report-link',
  asyncHandler(async (req: Request, res: Response) => {
    const profile = await getRiderProfile(req.user!.userId);
    if (!profile) throw new AppError('Not a rider account', 403);
    const url = `${serverBase(req)}/api/reports/earnings.pdf?token=${encodeURIComponent(reportToken(profile.id))}`;
    res.json({ success: true, data: { url, minutes: REPORT_LINK_MINUTES } });
  })
);

// ─── WITHDRAW EARNINGS ──────────────────────────────────
// Sends everything that is ready to the rider's bank account through Paystack. While withdrawals
// are switched off (WITHDRAWALS_ENABLED) this only explains that payouts are sent weekly.
router.post(
  '/payouts/request',
  asyncHandler(async (req: Request, res: Response) => {
    const profile = await getRiderProfile(req.user!.userId);
    if (!profile) throw new AppError('Not a rider account', 403);

    const receipt = await requestWithdrawal(profile.id);
    res.json({ success: true, message: receipt.message, data: { reference: receipt.reference, amount: receipt.amount, status: receipt.status } });
  })
);

// ─── PAYOUT ACCOUNT ─────────────────────────────────────
router.get(
  '/payout-account',
  asyncHandler(async (req: Request, res: Response) => {
    const profile = await getRiderProfile(req.user!.userId);
    if (!profile) throw new AppError('Not a rider account', 403);
    const account = await prisma.riderPayoutAccount.findUnique({ where: { riderProfileId: profile.id } });
    res.json({
      success: true,
      data: account
        ? { bankName: account.bankName, bankCode: account.bankCode, accountName: account.accountName, last4: account.last4, status: account.status }
        : null,
    });
  })
);

// Save/verify a payout (NUBAN) account. The resolved account name must match
// the rider's KYC full name, otherwise it's rejected (422).
router.post(
  '/payout-account',
  validate(payoutAccountSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const profile = await getRiderProfile(req.user!.userId);
    if (!profile) throw new AppError('Not a rider account', 403);

    const { accountNumber, bankCode, bankName } = req.body as { accountNumber: string; bankCode: string; bankName: string };
    let accountName = String(req.body.accountName);

    // Whose account this is comes from the bank, never from the phone: money is sent here without a
    // person checking it, so a name typed into the request must not be what passes the identity check.
    if (paystackReady()) {
      const looked = await resolveAccountName(accountNumber, bankCode);
      if (!looked.ok) {
        if (looked.unknown) throw new AppError('We could not reach the bank to confirm this account. Please try again in a moment.', 503);
        return res.status(422).json({ success: false, error: 'resolve_failed', message: 'The bank could not find this account. Check the account number and bank.' });
      }
      accountName = looked.accountName;
    }

    const existing = await prisma.riderPayoutAccount.findUnique({ where: { riderProfileId: profile.id } });
    const changed = !existing || existing.accountNumber !== accountNumber || existing.bankCode !== bankCode;
    if (changed && existing) {
      const onItsWay = await prisma.payout.findFirst({ where: { riderProfileId: profile.id, auto: true, status: { in: ['PENDING', 'PROCESSING'] } }, select: { id: true } });
      if (onItsWay) throw new AppError('A withdrawal is on its way to your current account. You can change your bank details once it lands.', 409);
    }

    // Compare against the KYC name when available.
    const verification = await prisma.riderVerification.findUnique({ where: { riderProfileId: profile.id }, select: { fullName: true } });
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');
    const kyc = verification?.fullName ? norm(verification.fullName) : '';
    const resolved = norm(accountName);
    const nameMatches = !kyc || kyc.split('').sort().join('') === resolved.split('').sort().join('') ||
      resolved.includes(kyc) || kyc.includes(resolved);

    if (!nameMatches) {
      return res.status(422).json({ success: false, error: 'name_mismatch', message: 'The account name does not match your verified identity.' });
    }

    const last4 = accountNumber.slice(-4);
    // A new or different account starts the waiting time before withdrawals, and drops Paystack's handle for the old one.
    const fresh = changed ? { detailsChangedAt: new Date(), recipientCode: null } : {};
    const account = await prisma.riderPayoutAccount.upsert({
      where: { riderProfileId: profile.id },
      create: { riderProfileId: profile.id, accountNumber, bankCode, bankName, accountName, last4, status: 'VERIFIED', detailsChangedAt: new Date() },
      update: { accountNumber, bankCode, bankName, accountName, last4, status: 'VERIFIED', ...fresh },
    });
    if (changed && existing) {
      // If someone else changed it, the rider hears about it while withdrawals are still on hold.
      emitNotification(req.user!.userId, {
        type: 'PAYMENT',
        title: 'Payout bank account changed',
        body: `Your payouts will now go to ${bankName} account ending ${last4}. If you did not make this change, contact support straight away.`,
      });
    }
    res.json({ success: true, data: { status: account.status, bankName: account.bankName, accountName: account.accountName, last4: account.last4 } });
  })
);

export default router;
