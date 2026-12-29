import { Router, Request, Response } from 'express';
import prisma from '../lib/prisma';
import { AppError } from '../lib/errors';
import { asyncHandler } from '../lib/asyncHandler';
import { authenticate } from '../middleware/auth';
import { validate, validateQuery } from '../middleware/validate';
import { createDeliverySchema, rateDeliverySchema, calculateFeeSchema, pricingIssueSchema, reportPersonSchema } from '../schemas';
import { generateOrderTag, generateCode } from '../lib/generators';
import { VEHICLES, VEHICLE_NAMES, haversineDistance } from '../lib/pricing';
import { getSettings } from '../lib/settings';
import { makeQuote, quoteForOrder } from '../lib/quote';
import { emitDeliveryMessage, emitDeliveryStatus, emitNotification, announceOrder, isUserInRoom, notifyAdmins, notifyRidersOfNewDelivery } from '../socket';
import { AFTER_RIDER, BEFORE_RIDER, MAX_OPEN_UNPAID, UNPAID, isAwaitingPayment, isUnpaid, payFacts } from '../lib/orderPayment';
import { config } from '../config';
import { submitRating } from '../lib/ratings';
import { refundDeliveryPayment, refundWords } from '../lib/refunds';
import { MAP_FRESH_FOR, isOnDelivery, positionOf } from '../lib/riderPosition';
import { AFTER_DELIVERY, FUNDED, PAY_RIDER_CLOSED_MESSAGE, isFunded } from '../lib/customerWallet';
import { IS_PAY_RIDER, MAX_OPEN_PAY_RIDER, PAY_RIDER, isPayRider } from '../lib/riderWallet';
import { anyPricePromotion, lockCustomer, priceCutFor, type PriceCut } from '../lib/promotions';
import { requireNin } from '../lib/ninGate';
import { RECIPIENT } from '../lib/payMarks';
import { assertNoDebt } from '../lib/whoPays';
import { blockBetween } from '../lib/blocks';
import { cleanWords } from '../lib/language';
import { z } from 'zod';
import { DeliveryStatus, Prisma } from '@prisma/client';

const DELIVERY_STATES: string[] = Object.values(DeliveryStatus);

const router = Router();

router.use(authenticate);

// A mis-placed pin must never turn into a charge: both points have to be in
// Nigeria and a sane distance apart before a fee is quoted or an order made.
const MAX_DELIVERY_KM = parseFloat(process.env.MAX_DELIVERY_KM || '150');
const inNigeria = (lat: number, lng: number) => lat >= 4 && lat <= 14 && lng >= 2.5 && lng <= 15;
function checkTrip(pickupLat: number, pickupLng: number, dropoffLat: number, dropoffLng: number): void {
  if (!inNigeria(pickupLat, pickupLng) || !inNigeria(dropoffLat, dropoffLng)) {
    throw new AppError("We couldn't place one of the addresses on the map. Please pick it again.", 400);
  }
  const km = haversineDistance(pickupLat, pickupLng, dropoffLat, dropoffLng);
  if (km > MAX_DELIVERY_KM) {
    throw new AppError(`That trip is about ${Math.round(km)} km. We can only deliver up to ${MAX_DELIVERY_KM} km for now — please check both addresses.`, 400);
  }
}

// ─── CALCULATE DELIVERY FEE ─────────────────────────────

router.post(
  '/calculate-fee',
  validate(calculateFeeSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { pickupLat, pickupLng, dropoffLat, dropoffLng, riderType, weightKg, payTiming } = req.body;

    checkTrip(pickupLat, pickupLng, dropoffLat, dropoffLng);
    // By road, for this vehicle and weight, at this hour (lib/pricing.ts). An order made in the next 15 minutes
    // is charged this price (lib/quote.ts).
    const fee = await makeQuote({
      customerId: req.user!.userId,
      pickup: { lat: pickupLat, lng: pickupLng },
      dropoff: { lat: dropoffLat, lng: dropoffLng },
      vehicle: riderType,
      weightKg,
    });

    // A promotion that would lower this customer's price, if one is running (lib/promotions.ts).
    // `totalFee` stays the full fee; `promo.total` is what the customer would pay.
    const cut = await priceCutFor(req.user!.userId, fee.totalFee, { payInApp: payTiming !== AFTER_DELIVERY }).catch(() => null);

    res.json({
      success: true,
      data: {
        ...fee,
        promo: cut ? { ...cut, total: fee.totalFee - cut.discount } : null,
        // When this customer will be asked to pay, so the app can say so before the order is made.
        payTiming: config.payAfterRider.enabled ? AFTER_RIDER : BEFORE_RIDER,
        payWindowMinutes: config.payAfterRider.windowMinutes,
        findRiderMinutes: config.payAfterRider.findRiderMinutes,
      },
    });
  })
);

// ─── WHAT EACH VEHICLE CARRIES ──────────────────────────
// For the package step: a vehicle that cannot take the weight is shown as such before it is chosen.

router.get(
  '/vehicles',
  asyncHandler(async (_req: Request, res: Response) => {
    const { pricing } = await getSettings();
    res.json({
      success: true,
      data: VEHICLES.map((type) => ({ type, name: VEHICLE_NAMES[type], maxKg: pricing.vehicles[type].maxKg })),
    });
  })
);

// ─── NEXT ORDER TAG (preview, before the order is created) ──
// Registered before any "/:id" route so it isn't captured as an id.

router.get(
  '/next-order-tag',
  asyncHandler(async (_req: Request, res: Response) => {
    const orderTag = await generateOrderTag();
    res.json({ success: true, data: { orderTag } });
  })
);

// ─── CREATE DELIVERY ────────────────────────────────────

router.post(
  '/',
  validate(createDeliverySchema),
  asyncHandler(async (req: Request, res: Response) => {
    const data = req.body;
    const customerId = req.user!.userId;

    // A verified NIN before ordering, where that rule is switched on (lib/ninGate.ts). It is off
    // unless the team turns it on in the admin console.
    await requireNin(req, customerId, 'customer');
    // A sender who was charged for a delivery the recipient did not pay for, and whose wallet could
    // not cover it, clears that before booking again (lib/whoPays.ts).
    await assertNoDebt(customerId);

    // The price this customer was just shown, or a new one if that was a while ago (lib/quote.ts).
    checkTrip(data.pickupLat, data.pickupLng, data.dropoffLat, data.dropoffLng);
    const fee = await quoteForOrder({
      customerId,
      pickup: { lat: data.pickupLat, lng: data.pickupLng },
      dropoff: { lat: data.dropoffLat, lng: data.dropoffLng },
      vehicle: data.riderType,
      weightKg: data.weightKg,
    });
    // Nobody is charged more than the price on their screen: the app asks for the new one and shows it.
    if (data.quotedFee !== undefined && fee.totalFee > data.quotedFee) {
      throw new AppError('The price has changed since you opened this page. Please check the new price, then confirm again.', 409);
    }

    // "Pay after delivery": the customer pays the rider directly, by cash or transfer, and nothing
    // in the app (lib/riderWallet.ts). Such an order costs nothing to make and calls riders at once,
    // so one customer may only have a few of them not yet picked up.
    const payRider = data.payTiming === AFTER_DELIVERY;
    if (payRider) {
      if (!config.payRider.enabled) throw new AppError(PAY_RIDER_CLOSED_MESSAGE, 400);
      const open = await prisma.delivery.count({
        where: { ...IS_PAY_RIDER, customerId, status: { in: ['FINDING_RIDER', 'RIDER_ASSIGNED'] } },
      });
      if (open >= MAX_OPEN_PAY_RIDER) {
        throw new AppError(`You already have ${open} orders waiting for a rider or for pickup. Please wait for one to be picked up, or cancel one, before making another.`, 429);
      }
      if (data.payer === RECIPIENT && data.payerAgreed !== true) {
        throw new AppError('Please agree that the delivery fee will be charged to your account if the recipient does not pay.', 400);
      }
    }
    // Who hands the money to the rider (lib/whoPays.ts). Older apps do not say.
    const payerMark: Prisma.InputJsonObject = payRider && data.payer
      ? { payer: data.payer, ...(data.payer === RECIPIENT ? { payerAgreedAt: new Date().toISOString() } : {}) }
      : {};
    // WALLET_BALANCE is wallet money; it is stored as method WALLET with a mark (WALLET alone is the coupon balance).
    const walletMoney = data.paymentMethod === 'WALLET_BALANCE';
    // Rider first, then pay: only when the app asks for it (1.1.16 and later) and it is switched on.
    // Such an order costs nothing to make and calls riders at once, so one customer may only have
    // a few of them open.
    const riderFirst = !payRider && config.payAfterRider.enabled && data.payAfterRider === true;
    if (riderFirst) {
      const open = await prisma.delivery.count({
        where: { ...UNPAID, customerId, status: { in: ['FINDING_RIDER', 'RIDER_ASSIGNED'] } },
      });
      if (open >= MAX_OPEN_UNPAID) {
        throw new AppError(`You already have ${open} orders waiting for a rider or for payment. Please finish or cancel one before making another.`, 429);
      }
    }

    // Apply coupon if provided
    let couponId: string | undefined;
    let discountAmount = 0;

    if (data.couponCode) {
      const coupon = await prisma.coupon.findUnique({
        where: { code: data.couponCode },
      });

      if (coupon && coupon.isActive && coupon.expiresAt > new Date() && coupon.currentUses < coupon.maxUses) {
        if (fee.totalFee >= coupon.minOrderAmount) {
          couponId = coupon.id;
          if (coupon.discountPercent) {
            discountAmount = Math.round(fee.totalFee * (coupon.discountPercent / 100));
          } else if (coupon.discountFlat) {
            discountAmount = Math.min(coupon.discountFlat, fee.totalFee);
          }
          await prisma.coupon.update({
            where: { id: coupon.id },
            data: { currentUses: { increment: 1 } },
          });
        }
      }
    }

    let orderTag = await generateOrderTag();

    // `cut`: a promotion's discount (lib/promotions.ts). An order it makes free has nothing left to
    // pay, so it goes to riders at once and counts as paid.
    const make = (db: Prisma.TransactionClient | typeof prisma, cut: PriceCut | null) => {
      if (cut) discountAmount = cut.discount;
      const free = !!cut && fee.totalFee - discountAmount <= 0;
      return db.delivery.create({
      data: {
        orderTag,
        customerId,
        status: riderFirst || payRider || free ? 'FINDING_RIDER' : 'PENDING_PAYMENT',
        ...(free ? { paidAt: new Date() } : {}),
        promoId: cut?.id,
        isFragile: data.isFragile === true,
        pickupAddress: data.pickupAddress,
        pickupLat: data.pickupLat,
        pickupLng: data.pickupLng,
        pickupContactName: data.pickupContactName,
        pickupContactPhone: data.pickupContactPhone,
        pickupAltPhone: data.pickupAltPhone,
        pickupNote: data.pickupNote,
        dropoffAddress: data.dropoffAddress,
        dropoffLat: data.dropoffLat,
        dropoffLng: data.dropoffLng,
        dropoffContactName: data.dropoffContactName,
        dropoffContactPhone: data.dropoffContactPhone,
        dropoffAltPhone: data.dropoffAltPhone,
        dropoffNote: data.dropoffNote,
        packageName: data.packageName,
        packageDescription: data.packageDescription,
        packageImageUrl: data.packageImageUrl,
        riderType: data.riderType,
        weightKg: data.weightKg,
        specialInstructions: data.specialInstructions,
        distanceKm: fee.distanceKm,
        baseFee: fee.baseFee,
        perKmFee: fee.perKmFee,
        surgeMultiplier: fee.surgeMultiplier,
        totalFee: fee.totalFee - discountAmount,
        couponId,
        discountAmount,
        estimatedMinutes: fee.estimatedMinutes,
        pickupCode: generateCode(),
        dropoffCode: generateCode(),
        // The mark of a rider-first order: its payment record exists from the start, still to be paid.
        ...(free
          ? { payment: { create: { userId: customerId, amount: 0, method: 'WALLET', status: 'SUCCESS', metadata: { promo: cut!.id, free: true } } } }
          : riderFirst
          ? {
              payment: {
                create: {
                  userId: customerId,
                  amount: fee.totalFee - discountAmount,
                  method: walletMoney ? 'WALLET' : data.paymentMethod ?? 'CARD',
                  status: 'PENDING',
                  metadata: walletMoney ? { timing: AFTER_RIDER, source: FUNDED } : { timing: AFTER_RIDER },
                },
              },
            }
          : {}),
        // The mark of an order the customer pays the rider for. Its payment record is never paid in
        // the app (so its `method` means nothing): it turns SUCCESS when the order is delivered and
        // our commission has been taken from the rider's wallet.
        ...(payRider
          ? { payment: { create: { userId: customerId, amount: fee.totalFee - discountAmount, status: 'PENDING', metadata: { timing: PAY_RIDER, ...payerMark } } } }
          : {}),
      },
      include: { payment: { select: { status: true, metadata: true } } },
      });
    };

    // With a price promotion running, this customer's orders are priced one at a time, so two sent
    // in the same moment cannot both be "the first". A coupon code and a promotion never add up.
    const promoPossible = !payRider && !couponId && (await anyPricePromotion().catch(() => false));
    const makeOnce = () =>
      promoPossible
        ? prisma.$transaction(async (tx) => {
            await lockCustomer(tx, customerId);
            return make(tx, await priceCutFor(customerId, fee.totalFee, { payInApp: true, db: tx }));
          })
        : make(prisma, null);
    // Two orders made in the same moment are given the same tag, and the database refuses the
    // second: it is simply given another one (lib/generators.ts), not an error.
    let delivery: Awaited<ReturnType<typeof makeOnce>> | undefined;
    for (let attempt = 0; !delivery; attempt++) {
      try {
        delivery = await makeOnce();
      } catch (err) {
        const tagClash = err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002' && String(err.meta?.target ?? '').includes('orderTag');
        if (!tagClash || attempt >= 6) throw err;
        orderTag = await generateOrderTag(attempt + 1);
      }
    }

    if (riderFirst || payRider || delivery.paidAt) {
      // Riders are called now. Rider-first: the customer pays when one of them has accepted.
      // Pay after delivery: the customer pays that rider when the package arrives.
      announceOrder(customerId, {
        id: delivery.id, orderTag: delivery.orderTag, pickupAddress: delivery.pickupAddress, dropoffAddress: delivery.dropoffAddress,
        totalFee: delivery.totalFee, distanceKm: delivery.distanceKm, packageName: delivery.packageName, riderType: delivery.riderType, weightKg: delivery.weightKg,
      }).catch(() => {});
      notifyRidersOfNewDelivery(delivery.id).catch(() => {});
    }

    const { payment, ...order } = delivery;
    res.status(201).json({
      success: true,
      // `fullFee`: the fee before a promotion's discount; equal to `totalFee` when there is none.
      data: { ...order, ...payFacts(delivery), fullFee: order.totalFee + (order.promoId ? order.discountAmount : 0) },
    });
  })
);

// ─── LIST MY DELIVERIES ─────────────────────────────────

const listQuerySchema = z.object({
  status: z.string().optional(),
  page: z.string().default('1').transform(Number),
  limit: z.string().default('20').transform(Number),
});

router.get(
  '/',
  validateQuery(listQuerySchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { status, page, limit } = req.query as any;

    const where: any = { customerId: req.user!.userId };
    // One state, or several joined by commas (the app's "Pending" and "In Transit" tabs each cover a few).
    if (status) {
      const wanted = String(status).split(',').map((s) => s.trim()).filter(Boolean);
      const unknown = wanted.filter((s) => !DELIVERY_STATES.includes(s));
      if (unknown.length) throw new AppError(`Unknown order status: ${unknown.join(', ')}`, 400);
      where.status = wanted.length === 1 ? wanted[0] : { in: wanted };
    }

    const [rows, total] = await Promise.all([
      prisma.delivery.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          rider: {
            select: {
              id: true,
              vehicleType: true,
              avgRating: true,
              user: { select: { firstName: true, lastName: true, avatarUrl: true, phone: true } },
            },
          },
          ratings: { where: { type: 'RIDER' }, select: { score: true } },
          payment: { select: { status: true, metadata: true } },
        },
      }),
      prisma.delivery.count({ where }),
    ]);

    res.json({
      success: true,
      data: {
        deliveries: rows.map(({ payment, ...d }) => ({ ...d, ...payFacts({ ...d, payment }) })),
        pagination: {
          page,
          limit,
          total,
          pages: Math.ceil(total / limit),
        },
      },
    });
  })
);

// ─── GET DELIVERY DETAILS ───────────────────────────────

router.get(
  '/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const delivery = await prisma.delivery.findUnique({
      where: { id: req.params.id as string },
      include: {
        rider: {
          select: {
            id: true,
            vehicleType: true,
            plateNumber: true,
            avgRating: true,
            totalDeliveries: true,
            currentLat: true,
            currentLng: true,
            user: { select: { firstName: true, lastName: true, avatarUrl: true, phone: true } },
          },
        },
        payment: { select: { id: true, status: true, method: true, amount: true, metadata: true } },
        ratings: true,
        coupon: { select: { code: true, discountPercent: true, discountFlat: true } },
      },
    });

    if (!delivery) throw new AppError('Delivery not found', 404);
    if (delivery.customerId !== req.user!.userId && req.user!.role !== 'ADMIN') {
      throw new AppError('Not authorized', 403);
    }

    // Where the rider is belongs on the live map of a delivery in progress (GET /:id/tracking),
    // never on an order's details: a customer must not be able to look up a rider afterwards.
    if (delivery.rider) {
      delivery.rider.currentLat = null;
      delivery.rider.currentLng = null;
      // Until the order is paid for, the customer and the rider talk through the app only.
      if (isAwaitingPayment(delivery)) delivery.rider.user.phone = null;
    }

    const { payment, ...order } = delivery;
    const { metadata, ...paymentShown } = payment ?? ({} as { metadata?: unknown });
    res.json({ success: true, data: { ...order, payment: payment ? paymentShown : null, ...payFacts(delivery) } });
  })
);

// ─── CANCEL DELIVERY ────────────────────────────────────

router.post(
  '/:id/cancel',
  asyncHandler(async (req: Request, res: Response) => {
    const delivery = await prisma.delivery.findUnique({
      where: { id: req.params.id as string },
      include: { payment: { select: { status: true, metadata: true } }, rider: { select: { userId: true } } },
    });

    if (!delivery) throw new AppError('Delivery not found', 404);
    if (delivery.customerId !== req.user!.userId) {
      throw new AppError('Not authorized', 403);
    }

    // Before a rider is on the way: not yet paid for, or paid and still looking for a rider. A rider
    // who has accepted and is only waiting for the payment does not stop the customer changing
    // their mind: nothing has been charged and the rider has not set off.
    const waitingRider = isAwaitingPayment(delivery);
    const cancellable: string[] = ['DRAFT', 'PENDING_PAYMENT', 'PAID', 'FINDING_RIDER'];
    if (!cancellable.includes(delivery.status) && !waitingRider) {
      throw new AppError('Delivery cannot be cancelled at this stage', 400);
    }

    // Conditional, so a payment or a rider's acceptance landing in the same moment is not overwritten.
    const done = await prisma.delivery.updateMany({
      where: waitingRider
        ? { id: delivery.id, status: 'RIDER_ASSIGNED', paidAt: null }
        : { id: delivery.id, status: { in: cancellable as any } },
      data: { status: 'CANCELLED', cancelledAt: new Date() },
    });
    if (!done.count) throw new AppError('Delivery cannot be cancelled at this stage', 400);
    const updated = await prisma.delivery.findUnique({ where: { id: delivery.id } });
    emitDeliveryStatus(delivery.id, 'CANCELLED');

    if (waitingRider && delivery.rider?.userId) {
      emitNotification(delivery.rider.userId, {
        type: 'ORDER',
        title: 'Order cancelled by the customer',
        body: `The customer cancelled order ${delivery.orderTag} before paying. It has been taken off your list.`,
        data: { deliveryId: delivery.id },
      });
    }

    // Paid orders are refunded in full.
    const refund = await refundDeliveryPayment(delivery.id);
    const refundNote = await refundWords(delivery.id, refund, delivery.totalFee);
    if (refundNote) {
      emitNotification(delivery.customerId, {
        type: 'PAYMENT',
        title: 'Order cancelled',
        body: `Order ${delivery.orderTag} was cancelled. ${refundNote}`,
        data: { deliveryId: delivery.id },
      });
    }

    res.json({ success: true, data: { ...updated, refund, refundMessage: refundNote } });
  })
);

// ─── RATE DELIVERY ──────────────────────────────────────

// ─── REPORT A PRICING ISSUE ─────────────────────────────
// "Report Pricing Issue" on the customer's order page: the rider wants more than the confirmed fee,
// or will not carry on at that fee. It goes to staff as a support conversation about this order, so
// they can answer the customer in the same place; a second report on the same order joins the first.
const PRICING_REASONS: Record<string, { title: string; words: string }> = {
  ASKED_MORE: { title: 'Rider requested additional payment', words: 'The rider is asking me to pay more than the agreed delivery fee.' },
  REFUSED_FARE: { title: 'Rider refused the confirmed fare', words: 'The rider will not complete the delivery at the agreed price.' },
};

router.post(
  '/:id/pricing-issue',
  validate(pricingIssueSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user!.userId;
    const delivery = await prisma.delivery.findFirst({
      where: { id: String(req.params.id), customerId: userId },
      select: {
        id: true, orderTag: true, totalFee: true, status: true, riderId: true, weightKg: true,
        rider: { select: { user: { select: { firstName: true, lastName: true } } } },
      },
    });
    if (!delivery) throw new AppError('Delivery not found', 404);
    if (!delivery.riderId) throw new AppError('No rider has taken this order yet, so there is nothing to report.', 400);

    const reason = PRICING_REASONS[req.body.reason];
    const comment: string = (req.body.comment ?? '').trim();
    const riderName = [delivery.rider?.user?.firstName, delivery.rider?.user?.lastName].filter(Boolean).join(' ') || 'the rider';
    const fee = `₦${Math.round(delivery.totalFee).toLocaleString('en-NG')}`;
    const content =
      `${reason.title}. ${reason.words}\n` +
      `Order ${delivery.orderTag}, confirmed delivery fee ${fee}, rider: ${riderName}.` +
      // A common reason for being asked for more, so support can see what was declared.
      (delivery.weightKg ? ` Weight given: up to ${delivery.weightKg.toLocaleString('en-NG')} kg.` : '') +
      (comment ? `\nMy comment: ${comment}` : '');
    const subject = `Pricing issue: ${delivery.orderTag}`;

    const open = await prisma.supportChat.findFirst({ where: { userId, subject, status: { not: 'CLOSED' } }, select: { id: true } });
    const chat = open
      ? await prisma.supportChat.update({
          where: { id: open.id },
          data: { status: 'OPEN', updatedAt: new Date(), messages: { create: { senderId: userId, content, isAgent: false } } },
          select: { id: true },
        })
      : await prisma.supportChat.create({
          data: { userId, subject, messages: { create: { senderId: userId, content, isAgent: false } } },
          select: { id: true },
        });

    notifyAdmins({
      type: 'SYSTEM',
      title: 'Pricing issue reported',
      body: `${delivery.orderTag}: ${reason.title.toLowerCase()}. Confirmed fee ${fee}, rider: ${riderName}.${comment ? ` "${comment.slice(0, 140)}"` : ''}`,
      data: { chatId: chat.id, deliveryId: delivery.id },
    }).catch(() => {});

    res.status(201).json({ success: true, data: { chatId: chat.id, message: 'Your report has been sent. Our support team will look into it and reply in Support.' } });
  })
);

router.post(
  '/:id/rate',
  validate(rateDeliverySchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { score, comment } = req.body;

    const delivery = await prisma.delivery.findUnique({
      where: { id: req.params.id as string },
    });

    if (!delivery) throw new AppError('Delivery not found', 404);

    // The customer rating their rider — unified rating pipeline.
    const rating = await submitRating({
      kind: 'RIDER',
      raterId: req.user!.userId,
      deliveryId: delivery.id,
      score,
      comment,
    });

    res.status(201).json({ success: true, data: rating });
  })
);

// ─── GET DELIVERY TRACKING ──────────────────────────────

router.get(
  '/:id/tracking',
  asyncHandler(async (req: Request, res: Response) => {
    const delivery = await prisma.delivery.findUnique({
      where: { id: req.params.id as string },
      select: {
        id: true,
        status: true,
        pickupLat: true,
        pickupLng: true,
        pickupAddress: true,
        dropoffLat: true,
        dropoffLng: true,
        dropoffAddress: true,
        pickupCode: true,
        dropoffCode: true,
        liveRiderLat: true,
        liveRiderLng: true,
        estimatedMinutes: true,
        orderTag: true,
        packageName: true,
        packageImageUrl: true,
        pickupContactPhone: true,
        dropoffContactPhone: true,
        pickupAltPhone: true,
        dropoffAltPhone: true,
        pickupNote: true,
        dropoffNote: true,
        assignedAt: true,
        pickedUpAt: true,
        createdAt: true,
        paidAt: true,
        totalFee: true,
        payment: { select: { status: true, metadata: true, method: true } },
        customer: { select: { id: true, firstName: true, lastName: true, phone: true, avatarUrl: true } },
        rider: {
          select: {
            currentLat: true,
            currentLng: true,
            lastLocationAt: true,
            vehicleType: true,
            avgRating: true,
            totalDeliveries: true,
            plateNumber: true,
            user: { select: { id: true, firstName: true, lastName: true, phone: true, avatarUrl: true } },
          },
        },
      },
    });

    if (!delivery) throw new AppError('Delivery not found', 404);

    // Only the people on this delivery (and admins) may follow it: it carries phone numbers and,
    // while it is under way, where the rider is.
    const viewer = req.user!;
    const isCustomer = delivery.customer?.id === viewer.userId;
    const isRider = delivery.rider?.user?.id === viewer.userId;
    if (!isCustomer && !isRider && viewer.role !== 'ADMIN') throw new AppError('Not authorized', 403);

    // The rider's position is given only while the delivery is under way and only if their app
    // reported it in the last few minutes. Once the package is delivered the customer no longer
    // sees where the rider is.
    // A rider who is still waiting for the payment has not set off: no position, and no phone number
    // for the customer yet (the two talk through the app until the order is paid for).
    const waiting = isAwaitingPayment(delivery);
    const at = isOnDelivery(delivery.status) && !waiting ? positionOf(delivery.rider, MAP_FRESH_FOR) : null;
    const { rider, payment, ...rest } = delivery;
    if (rider && waiting && isCustomer) rider.user = { ...rider.user, phone: null };
    const data: any = {
      ...rest,
      ...payFacts(delivery),
      // What the customer chose to pay with when making the order, to offer it first.
      // Nothing for an order the customer pays the rider for: there is no payment in the app.
      paymentMethod: payment && !isPayRider(delivery) ? (payment.method === 'WALLET' && isFunded(payment) ? 'WALLET_BALANCE' : payment.method) : null,
      // Read by app versions before 1.1.15, which drew a "You" pin there. Always empty now.
      liveRiderLat: null,
      liveRiderLng: null,
      riderPosition: at ? { lat: at.lat, lng: at.lng, at: at.at } : null,
      rider: rider
        ? { ...rider, currentLat: null, currentLng: null, lastLocationAt: undefined }
        : null,
    };

    // The dropoff code is for the customer's eyes only (they read it to the rider).
    if (!isCustomer) { data.dropoffCode = null; data.pickupCode = null; }
    // Until the order is paid for, the waiting rider is not given the customer's numbers either.
    if (waiting && isRider) {
      data.pickupContactPhone = null;
      data.dropoffContactPhone = null;
      data.pickupAltPhone = null;
      data.dropoffAltPhone = null;
      if (data.customer) data.customer = { ...data.customer, phone: null };
    }

    res.json({ success: true, data });
  })
);

// ─── DELIVERY CHAT (customer ↔ assigned rider) ──────────

/** Returns the sender role if the user is a party to this delivery, else null. */
async function chatRoleFor(
  deliveryId: string,
  userId: string
): Promise<{ role: 'CUSTOMER' | 'RIDER'; peerUserId: string | null } | null> {
  const delivery = await prisma.delivery.findUnique({
    where: { id: deliveryId },
    select: { customerId: true, rider: { select: { userId: true } } },
  });
  if (!delivery) return null;
  if (delivery.customerId === userId) return { role: 'CUSTOMER', peerUserId: delivery.rider?.userId ?? null };
  if (delivery.rider?.userId === userId) return { role: 'RIDER', peerUserId: delivery.customerId };
  return null;
}

router.get(
  '/:id/messages',
  asyncHandler(async (req: Request, res: Response) => {
    const party = await chatRoleFor(req.params.id as string, req.user!.userId);
    if (!party) throw new AppError('You are not part of this delivery', 403);

    const messages = await prisma.deliveryMessage.findMany({
      where: { deliveryId: req.params.id as string },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });

    const { blocked, byA } = await blockBetween(req.user!.userId, party.peerUserId);
    res.json({ success: true, data: messages, chat: { closed: blocked, blockedByMe: byA } });
  })
);

router.post(
  '/:id/messages',
  asyncHandler(async (req: Request, res: Response) => {
    const deliveryId = req.params.id as string;
    const party = await chatRoleFor(deliveryId, req.user!.userId);
    if (!party) throw new AppError('You are not part of this delivery', 403);

    const content = cleanWords((req.body?.content ?? '').toString().trim());
    if (!content) throw new AppError('Message cannot be empty', 400);
    if ((await blockBetween(req.user!.userId, party.peerUserId)).blocked) {
      throw new AppError('Messages are closed in this chat. If you need help with this order, contact Support.', 403);
    }

    const message = await prisma.deliveryMessage.create({
      data: { deliveryId, senderId: req.user!.userId, senderRole: party.role, content },
    });

    emitDeliveryMessage(deliveryId, message);

    // Notify the other party unless they already have the chat open.
    if (party.peerUserId && !isUserInRoom(party.peerUserId, `delivery:${deliveryId}`)) {
      const preview = content.length > 80 ? `${content.slice(0, 77)}…` : content;
      emitNotification(party.peerUserId, {
        type: party.role === 'RIDER' ? 'RIDER' : 'ORDER',
        title: party.role === 'RIDER' ? 'Message from your rider' : 'Message from your customer',
        body: preview,
        data: {
          deliveryId,
          action: { label: 'Reply', variant: 'purple', route: `/delivery/chat?id=${deliveryId}` },
        },
      }).catch(() => {});
    }

    res.status(201).json({ success: true, data: message });
  })
);

// ─── REPORT OR BLOCK THE OTHER PERSON IN THE CHAT ───────
// "Report or block" in the delivery chat, for the customer and the rider alike. The report goes to
// staff as a support conversation, with the other person's last messages, so they can answer in the
// same place (and suspend the account if it comes to that). Blocking is the reporter's own choice.
const REPORT_REASONS: Record<string, string> = {
  ABUSE: 'Insults or abusive messages',
  THREAT: 'Threats, or I do not feel safe',
  SCAM: 'Trying to cheat me',
  OTHER: 'Something else',
};

router.post(
  '/:id/report',
  validate(reportPersonSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user!.userId;
    const deliveryId = String(req.params.id);
    const party = await chatRoleFor(deliveryId, userId);
    if (!party) throw new AppError('You are not part of this delivery', 403);
    if (!party.peerUserId) throw new AppError('No rider has taken this order yet, so there is nobody to report.', 400);

    const [delivery, peer, theirs] = await Promise.all([
      prisma.delivery.findUnique({ where: { id: deliveryId }, select: { orderTag: true } }),
      prisma.user.findUnique({ where: { id: party.peerUserId }, select: { firstName: true, lastName: true } }),
      prisma.deliveryMessage.findMany({ where: { deliveryId, senderId: party.peerUserId }, orderBy: { createdAt: 'desc' }, take: 5, select: { content: true } }),
    ]);
    const who = party.role === 'CUSTOMER' ? 'rider' : 'customer';
    const name = [peer?.firstName, peer?.lastName].filter(Boolean).join(' ') || `the ${who}`;
    const reason = REPORT_REASONS[req.body.reason];
    const comment: string = req.body.comment ?? '';
    const block = req.body.block === true;

    const content =
      `I want to report the ${who} on order ${delivery!.orderTag}: ${name}.\nReason: ${reason}.` +
      (comment ? `\nMy comment: ${comment}` : '') +
      (theirs.length ? `\nTheir last messages:\n${theirs.reverse().map((m) => `- ${m.content.slice(0, 200)}`).join('\n')}` : '') +
      (block ? `\nI have blocked this ${who}.` : '');
    const subject = `Report about a ${who}: ${delivery!.orderTag}`;
    const open = await prisma.supportChat.findFirst({ where: { userId, subject, status: { not: 'CLOSED' } }, select: { id: true } });
    const message = { create: { senderId: userId, content, isAgent: false } };
    const chat = open
      ? await prisma.supportChat.update({ where: { id: open.id }, data: { status: 'OPEN', updatedAt: new Date(), messages: message }, select: { id: true } })
      : await prisma.supportChat.create({ data: { userId, subject, messages: message }, select: { id: true } });

    if (block) await blockPeer(userId, party.peerUserId);

    notifyAdmins({
      type: 'SYSTEM',
      title: `A ${who} has been reported`,
      body: `${delivery!.orderTag}: ${reason.toLowerCase()}. About: ${name}.${comment ? ` "${comment.slice(0, 140)}"` : ''}`,
      data: { chatId: chat.id, deliveryId },
    }).catch(() => {});

    res.status(201).json({ success: true, data: { chatId: chat.id, blocked: block, message: 'Your report has been sent. Our support team will look into it and reply in Support.' } });
  })
);

const blockPeer = (blockerId: string, blockedId: string) =>
  prisma.userBlock.upsert({ where: { blockerId_blockedId: { blockerId, blockedId } }, update: {}, create: { blockerId, blockedId } });

router.post(
  '/:id/block',
  asyncHandler(async (req: Request, res: Response) => {
    const party = await chatRoleFor(String(req.params.id), req.user!.userId);
    if (!party?.peerUserId) throw new AppError('You are not part of this delivery', 403);
    await blockPeer(req.user!.userId, party.peerUserId);
    res.json({ success: true, data: { closed: true, blockedByMe: true } });
  })
);

router.delete(
  '/:id/block',
  asyncHandler(async (req: Request, res: Response) => {
    const party = await chatRoleFor(String(req.params.id), req.user!.userId);
    if (!party?.peerUserId) throw new AppError('You are not part of this delivery', 403);
    await prisma.userBlock.deleteMany({ where: { blockerId: req.user!.userId, blockedId: party.peerUserId } });
    const { blocked, byA } = await blockBetween(req.user!.userId, party.peerUserId);
    res.json({ success: true, data: { closed: blocked, blockedByMe: byA } });
  })
);

export default router;
