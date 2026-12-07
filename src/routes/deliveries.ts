import { Router, Request, Response } from 'express';
import prisma from '../lib/prisma';
import { AppError } from '../lib/errors';
import { asyncHandler } from '../lib/asyncHandler';
import { authenticate } from '../middleware/auth';
import { validate, validateQuery } from '../middleware/validate';
import { createDeliverySchema, rateDeliverySchema, calculateFeeSchema } from '../schemas';
import { generateOrderTag, generateCode } from '../lib/generators';
import { calculateDeliveryFee, estimateDeliveryTime, haversineDistance } from '../lib/pricing';
import { emitDeliveryMessage, emitNotification, isUserInRoom } from '../socket';
import { submitRating } from '../lib/ratings';
import { refundDeliveryPayment, refundMessage } from '../lib/refunds';
import { MAP_FRESH_FOR, isOnDelivery, positionOf } from '../lib/riderPosition';
import { z } from 'zod';

const router = Router();

router.use(authenticate);

// A mis-placed pin must never turn into a charge: both points have to be in
// Nigeria and a sane distance apart before a fee is quoted or an order made.
const MAX_DELIVERY_KM = parseFloat(process.env.MAX_DELIVERY_KM || '150');
const inNigeria = (lat: number, lng: number) => lat >= 4 && lat <= 14 && lng >= 2.5 && lng <= 15;
function tripDistanceKm(pickupLat: number, pickupLng: number, dropoffLat: number, dropoffLng: number): number {
  if (!inNigeria(pickupLat, pickupLng) || !inNigeria(dropoffLat, dropoffLng)) {
    throw new AppError("We couldn't place one of the addresses on the map. Please pick it again.", 400);
  }
  const km = haversineDistance(pickupLat, pickupLng, dropoffLat, dropoffLng);
  if (km > MAX_DELIVERY_KM) {
    throw new AppError(`That trip is about ${Math.round(km)} km. We can only deliver up to ${MAX_DELIVERY_KM} km for now — please check both addresses.`, 400);
  }
  return km;
}

// ─── CALCULATE DELIVERY FEE ─────────────────────────────

router.post(
  '/calculate-fee',
  validate(calculateFeeSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { pickupLat, pickupLng, dropoffLat, dropoffLng, riderType } = req.body;

    const distanceKm = tripDistanceKm(pickupLat, pickupLng, dropoffLat, dropoffLng);

    // Apply rider type multiplier
    const riderMultiplier = riderType === 'VAN' ? 1.8 : riderType === 'CAR' ? 1.4 : 1.0;
    const fee = calculateDeliveryFee(distanceKm, riderMultiplier);
    const estimatedMinutes = estimateDeliveryTime(distanceKm);

    res.json({
      success: true,
      data: {
        distanceKm: Math.round(distanceKm * 10) / 10,
        estimatedMinutes,
        ...fee,
      },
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

    // Calculate distance & fee
    const distanceKm = tripDistanceKm(data.pickupLat, data.pickupLng, data.dropoffLat, data.dropoffLng);

    const riderMultiplier = data.riderType === 'VAN' ? 1.8 : data.riderType === 'CAR' ? 1.4 : 1.0;
    const fee = calculateDeliveryFee(distanceKm, riderMultiplier);
    const estimatedMinutes = estimateDeliveryTime(distanceKm);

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

    const orderTag = await generateOrderTag();

    const delivery = await prisma.delivery.create({
      data: {
        orderTag,
        customerId,
        status: 'PENDING_PAYMENT',
        pickupAddress: data.pickupAddress,
        pickupLat: data.pickupLat,
        pickupLng: data.pickupLng,
        pickupContactName: data.pickupContactName,
        pickupContactPhone: data.pickupContactPhone,
        pickupNote: data.pickupNote,
        dropoffAddress: data.dropoffAddress,
        dropoffLat: data.dropoffLat,
        dropoffLng: data.dropoffLng,
        dropoffContactName: data.dropoffContactName,
        dropoffContactPhone: data.dropoffContactPhone,
        dropoffNote: data.dropoffNote,
        packageName: data.packageName,
        packageDescription: data.packageDescription,
        packageImageUrl: data.packageImageUrl,
        riderType: data.riderType,
        specialInstructions: data.specialInstructions,
        distanceKm: Math.round(distanceKm * 10) / 10,
        baseFee: fee.baseFee,
        perKmFee: fee.perKmFee,
        surgeMultiplier: fee.surgeMultiplier,
        totalFee: fee.totalFee - discountAmount,
        couponId,
        discountAmount,
        estimatedMinutes,
        pickupCode: generateCode(),
        dropoffCode: generateCode(),
      },
    });

    res.status(201).json({
      success: true,
      data: delivery,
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
    if (status) where.status = status;

    const [deliveries, total] = await Promise.all([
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
        },
      }),
      prisma.delivery.count({ where }),
    ]);

    res.json({
      success: true,
      data: {
        deliveries,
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
        payment: { select: { id: true, status: true, method: true, amount: true } },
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
    }

    res.json({ success: true, data: delivery });
  })
);

// ─── CANCEL DELIVERY ────────────────────────────────────

router.post(
  '/:id/cancel',
  asyncHandler(async (req: Request, res: Response) => {
    const delivery = await prisma.delivery.findUnique({
      where: { id: req.params.id as string },
    });

    if (!delivery) throw new AppError('Delivery not found', 404);
    if (delivery.customerId !== req.user!.userId) {
      throw new AppError('Not authorized', 403);
    }

    const cancellable: string[] = ['DRAFT', 'PENDING_PAYMENT', 'PAID', 'FINDING_RIDER'];
    if (!cancellable.includes(delivery.status)) {
      throw new AppError('Delivery cannot be cancelled at this stage', 400);
    }

    const updated = await prisma.delivery.update({
      where: { id: delivery.id },
      data: { status: 'CANCELLED', cancelledAt: new Date() },
    });

    // Paid orders are refunded in full (cancellation is only allowed before a
    // rider is assigned, so no rider needs notifying).
    const refund = await refundDeliveryPayment(delivery.id);
    const refundNote = refundMessage(refund, delivery.totalFee);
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
        pickupContactPhone: true,
        dropoffContactPhone: true,
        assignedAt: true,
        pickedUpAt: true,
        createdAt: true,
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
    const at = isOnDelivery(delivery.status) ? positionOf(delivery.rider, MAP_FRESH_FOR) : null;
    const { rider, ...rest } = delivery;
    const data: any = {
      ...rest,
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

    res.json({ success: true, data: messages });
  })
);

router.post(
  '/:id/messages',
  asyncHandler(async (req: Request, res: Response) => {
    const deliveryId = req.params.id as string;
    const party = await chatRoleFor(deliveryId, req.user!.userId);
    if (!party) throw new AppError('You are not part of this delivery', 403);

    const content = (req.body?.content ?? '').toString().trim();
    if (!content) throw new AppError('Message cannot be empty', 400);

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

export default router;
