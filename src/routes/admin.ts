import { Router, Request, Response } from 'express';
import prisma from '../lib/prisma';
import { reviewIds } from '../lib/reviewAccounts';
import { AppError } from '../lib/errors';
import { asyncHandler } from '../lib/asyncHandler';
import { authenticate, requireRole } from '../middleware/auth';
import { emitDeliveryStatus, emitNotification, emitSupportMessage, isUserInRoom } from '../socket';
import { refundDeliveryPayment, refundWords } from '../lib/refunds';
import { isChecking, queueDocumentCheck, queueUnchecked } from '../lib/documentCheck';
import { config } from '../config';
import { earlierShareOf, riderShareFor } from '../lib/commission';
import { DISTANCE_FRESH_FOR, MAP_FRESH_FOR, kmBetween, positionOf } from '../lib/riderPosition';
import { NOT_PAID_YET, assignRider, payFacts } from '../lib/orderPayment';
import { DEFAULT_REJECTION, openNin } from '../lib/identity';
import { getSettings, saveSettings } from '../lib/settings';
import { ninStatusOf } from '../lib/ninGate';
import { PRICING_LIMITS, VEHICLE_NAMES } from '../lib/pricing';
import { roadsAnswer } from '../lib/roadDistance';
import { awardTopRider, describePromotions, isPromoId } from '../lib/promotions';
import { reverseSenderCharge, senderChargeCases } from '../lib/whoPays';

const router = Router();
router.use(authenticate, requireRole('ADMIN'));

const ACTIVE_STATUSES = ['RIDER_ASSIGNED', 'PICKED_UP', 'IN_TRANSIT'] as const;

function dayStart(offsetDays = 0): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + offsetDays);
  return d;
}

/** % change between today's and yesterday's counts (null when yesterday is 0). */
function delta(today: number, yesterday: number): number | null {
  if (!yesterday) return null;
  return Math.round(((today - yesterday) / yesterday) * 1000) / 10;
}

async function countByDay(where: object): Promise<{ today: number; yesterday: number }> {
  const [today, yesterday] = await Promise.all([
    prisma.delivery.count({ where: { ...where, createdAt: { gte: dayStart() } } }),
    prisma.delivery.count({ where: { ...where, createdAt: { gte: dayStart(-1), lt: dayStart() } } }),
  ]);
  return { today, yesterday };
}

// ─── PERIOD BUCKETS ──────────────────────────────────────
// Stat cards let the admin switch Daily / Weekly / Monthly / All-time.
// Each bucket carries its value and a % delta vs the preceding window.
type StatVal = { value: number; deltaPct: number | null; spark: number[] };
export type StatBuckets = { daily: StatVal; weekly: StatVal; monthly: StatVal; all: StatVal };

/**
 * Bucket rows (each with a timestamp and an optional amount) into
 * daily/weekly/monthly windows with deltas plus a mini trend series
 * (`spark`) for the stat-card graphs. `rows` must cover at least the last
 * ~6 months; `allValue` is the all-time value (count or sum).
 */
function bucketize(rows: { at: Date; amount?: number }[], allValue: number): StatBuckets {
  const FUTURE = new Date(8640000000000000);
  const sumBetween = (from: Date, to: Date) => {
    let s = 0;
    for (const r of rows) if (r.at >= from && r.at < to) s += r.amount ?? 1;
    return Math.round(s);
  };
  const series = (starts: Date[]) =>
    starts.map((s, i) => sumBetween(s, i + 1 < starts.length ? starts[i + 1] : FUTURE));

  const sparkDaily = series(Array.from({ length: 7 }, (_, i) => dayStart(-(6 - i))));
  const sparkWeekly = series(Array.from({ length: 8 }, (_, i) => dayStart(-7 * (7 - i) - 6)));
  const sparkMonthly = series(
    Array.from({ length: 6 }, (_, i) => {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      d.setDate(1);
      d.setMonth(d.getMonth() - (5 - i));
      return d;
    })
  );

  const windows: [keyof StatBuckets, Date, Date, Date, number[]][] = [
    ['daily', dayStart(0), dayStart(-1), dayStart(0), sparkDaily],
    ['weekly', dayStart(-6), dayStart(-13), dayStart(-6), sparkWeekly],
    ['monthly', dayStart(-29), dayStart(-59), dayStart(-29), sparkMonthly],
  ];
  const out = {} as StatBuckets;
  for (const [key, from, prevFrom, prevTo, spark] of windows) {
    const cur = sumBetween(from, FUTURE);
    const prev = sumBetween(prevFrom, prevTo);
    out[key] = { value: cur, deltaPct: delta(cur, prev), spark };
  }
  out.all = { value: Math.round(allValue), deltaPct: null, spark: sparkMonthly };
  return out;
}

// Rows window: long enough for the 6-month spark series.
const SIXTY_DAYS_AGO = () => dayStart(-183);

const fullName = (u: { firstName: string | null; lastName: string | null } | null | undefined) =>
  [u?.firstName, u?.lastName].filter(Boolean).join(' ') || '—';

// ─── OVERVIEW (Home) ─────────────────────────────────────
router.get(
  '/overview',
  asyncHandler(async (_req: Request, res: Response) => {
    const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000);
    // Orders made by the app stores' reviewers are tests, not work for staff (lib/reviewAccounts.ts).
    const real = { customerId: { notIn: await reviewIds() } };
    const [requests, pending, availableRiders, active, delayed, live, ridersToApprove, ninsToApprove] = await Promise.all([
      prisma.delivery.findMany({
        where: { status: 'FINDING_RIDER', riderId: null, ...real },
        orderBy: { createdAt: 'asc' },
        take: 10,
        include: { customer: { select: { firstName: true, lastName: true } }, payment: { select: { status: true, metadata: true } } },
      }),
      prisma.delivery.count({ where: { status: 'FINDING_RIDER', ...real } }),
      prisma.riderProfile.count({ where: { availability: 'ONLINE', isApproved: true } }),
      prisma.delivery.count({ where: { status: { in: [...ACTIVE_STATUSES] } } }),
      prisma.delivery.count({ where: { status: 'FINDING_RIDER', createdAt: { lt: tenMinAgo }, ...real } }),
      prisma.delivery.findMany({
        where: { status: { in: [...ACTIVE_STATUSES] } },
        orderBy: { assignedAt: 'desc' },
        take: 10,
        include: {
          customer: { select: { firstName: true, lastName: true } },
          rider: { include: { user: { select: { firstName: true, lastName: true } } } },
          payment: { select: { status: true, metadata: true } },
        },
      }),
      prisma.riderVerification.count({ where: { status: { notIn: ['APPROVED', 'REJECTED'] }, riderProfile: { isApproved: false } } }),
      prisma.customerVerification.count({ where: { status: 'PENDING', user: { role: 'RIDER' } } }),
    ]);

    res.json({
      success: true,
      data: {
        riderRequests: requests.map((d) => ({
          deliveryId: d.id,
          customer: fullName(d.customer),
          pickup: d.pickupAddress,
          dropoff: d.dropoffAddress,
          distanceKm: d.distanceKm,
          vehicle: VEHICLE_NAMES[d.riderType],
          weightKg: d.weightKg,
          requestedAt: d.createdAt,
          priority: d.createdAt < tenMinAgo ? 'Urgent' : 'Waiting',
          // false: the customer pays once a rider has accepted (nothing has been charged yet)
          paid: payFacts(d).paid,
          // true: the customer pays the rider on delivery, not the app
          payRider: payFacts(d).payRider,
        })),
        counts: { pending, available: availableRiders, active, delayed, ridersToApprove, ninsToApprove },
        liveDeliveries: live.map((d) => ({
          id: d.id,
          orderTag: d.orderTag,
          orderName: d.packageName,
          customer: fullName(d.customer),
          rider: fullName(d.rider?.user),
          pickup: d.pickupAddress,
          dropoff: d.dropoffAddress,
          status: d.status,
          etaMinutes: d.estimatedMinutes,
          awaitingPayment: payFacts(d).awaitingPayment,
        })),
      },
    });
  })
);

// ─── AVAILABLE RIDERS (assign flow) ──────────────────────
router.get(
  '/available-riders',
  asyncHandler(async (req: Request, res: Response) => {
    const deliveryId = String(req.query.deliveryId || '');
    const delivery = deliveryId
      ? await prisma.delivery.findUnique({ where: { id: deliveryId } })
      : null;

    const riders = await prisma.riderProfile.findMany({
      where: { isApproved: true },
      include: { user: { select: { firstName: true, lastName: true } } },
      orderBy: { availability: 'asc' }, // ONLINE < OFFLINE < BUSY alphabetically? keep simple, re-sort below
      take: 50,
    });

    // A distance is only given from a position the rider's app reported in the last few minutes
    // (lib/riderPosition.ts). Riders on an app older than 1.1.15, with the app closed or with
    // location switched off have no such position, and are listed as "distance not known".
    const withDistance = riders.map((r) => {
      const at = positionOf(r, DISTANCE_FRESH_FOR);
      const distanceKm = delivery && at ? kmBetween(at, delivery.pickupLat, delivery.pickupLng) : null;
      return {
        riderId: r.id,
        name: fullName(r.user),
        vehicle: VEHICLE_NAMES[r.vehicleType],
        // Whether that is the vehicle the customer chose. Riders are held to it; an admin is only told.
        rightVehicle: !delivery || r.vehicleType === delivery.riderType,
        distanceKm,
        positionAt: at ? at.at : null,
        availability: r.availability,
        rating: r.avgRating,
        ratingCount: r.ratingCount,
      };
    });

    // The right vehicle first, then online riders, then nearest first.
    withDistance.sort((a, b) => {
      if (a.rightVehicle !== b.rightVehicle) return a.rightVehicle ? -1 : 1;
      const availA = a.availability === 'ONLINE' ? 0 : 1;
      const availB = b.availability === 'ONLINE' ? 0 : 1;
      if (availA !== availB) return availA - availB;
      return (a.distanceKm ?? 1e9) - (b.distanceKm ?? 1e9);
    });

    res.json({ success: true, data: withDistance });
  })
);

// ─── ASSIGN RIDER ────────────────────────────────────────
router.post(
  '/assign',
  asyncHandler(async (req: Request, res: Response) => {
    const { deliveryId, riderId } = req.body as { deliveryId?: string; riderId?: string };
    if (!deliveryId || !riderId) throw new AppError('deliveryId and riderId are required', 400);

    const rider = await prisma.riderProfile.findUnique({ where: { id: riderId }, include: { user: true } });
    if (!rider) throw new AppError('Rider not found', 404);

    // Shared with a rider accepting the order themselves (lib/orderPayment.ts). If the customer has
    // not paid yet, the rider is told to wait and the customer is asked to pay.
    const { awaitingPayment } = await assignRider(deliveryId, { id: rider.id, userId: rider.userId, name: fullName(rider.user) }, 'admin');

    res.json({ success: true, data: { id: deliveryId, status: 'RIDER_ASSIGNED', rider: fullName(rider.user), awaitingPayment } });
  })
);

// ─── ORDERS ──────────────────────────────────────────────
router.get(
  '/orders',
  asyncHandler(async (_req: Request, res: Response) => {
    const [total, active, completed, canceled, recent, list] = await Promise.all([
      prisma.delivery.count(),
      prisma.delivery.count({ where: { status: { in: [...ACTIVE_STATUSES] } } }),
      prisma.delivery.count({ where: { status: 'DELIVERED' } }),
      prisma.delivery.count({ where: { status: { in: ['CANCELLED', 'FAILED'] } } }),
      prisma.delivery.findMany({
        where: { createdAt: { gte: SIXTY_DAYS_AGO() }, status: { notIn: ['DRAFT', 'PENDING_PAYMENT'] } },
        select: { createdAt: true, status: true },
      }),
      prisma.delivery.findMany({
        where: { status: { notIn: ['DRAFT', 'PENDING_PAYMENT'] } },
        orderBy: { createdAt: 'desc' },
        take: 50,
        include: {
          customer: { select: { firstName: true, lastName: true } },
          rider: { include: { user: { select: { firstName: true, lastName: true } } } },
          payment: { select: { status: true, metadata: true } },
        },
      }),
    ]);

    const rows = (filter: (s: string) => boolean) =>
      recent.filter((d) => filter(d.status)).map((d) => ({ at: d.createdAt }));

    res.json({
      success: true,
      data: {
        stats: {
          total: bucketize(rows(() => true), total),
          active: bucketize(rows((s) => (ACTIVE_STATUSES as readonly string[]).includes(s)), active),
          completed: bucketize(rows((s) => s === 'DELIVERED'), completed),
          canceled: bucketize(rows((s) => s === 'CANCELLED' || s === 'FAILED'), canceled),
        },
        orders: list.map((d) => ({
          id: d.id,
          orderTag: d.orderTag,
          orderName: d.packageName,
          customer: fullName(d.customer),
          rider: fullName(d.rider?.user),
          pickup: d.pickupAddress,
          dropoff: d.dropoffAddress,
          price: d.totalFee,
          status: d.status,
          createdAt: d.createdAt,
          etaMinutes: d.estimatedMinutes,
          // `paid: false` on an order that is still open means nothing has been charged for it yet.
          paid: payFacts(d).paid,
          awaitingPayment: payFacts(d).awaitingPayment,
          // true: the customer pays the rider on delivery, by cash or transfer, not the app
          payRider: payFacts(d).payRider,
        })),
      },
    });
  })
);

// ─── CUSTOMERS ───────────────────────────────────────────
router.get(
  '/customers',
  asyncHandler(async (_req: Request, res: Response) => {
    const monthAgo = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    const [total, signups, activeIds, customers] = await Promise.all([
      prisma.user.count({ where: { role: 'CUSTOMER' } }),
      prisma.user.findMany({
        where: { role: 'CUSTOMER', createdAt: { gte: SIXTY_DAYS_AGO() } },
        select: { createdAt: true },
      }),
      prisma.delivery.groupBy({
        by: ['customerId'],
        where: { createdAt: { gte: monthAgo } },
      }),
      prisma.user.findMany({
        where: { role: 'CUSTOMER' },
        orderBy: { createdAt: 'desc' },
        take: 50,
        include: {
          deliveries: {
            // Not orders still to be paid for: they are not spend.
            where: { status: { notIn: ['DRAFT', 'PENDING_PAYMENT'] }, NOT: NOT_PAID_YET },
            select: { totalFee: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
          },
          identityCheck: { select: { status: true } },
        },
      }),
    ]);

    const active = activeIds.length;
    res.json({
      success: true,
      data: {
        stats: {
          total: bucketize(signups.map((u) => ({ at: u.createdAt })), total),
          active,
          inactive: Math.max(0, total - active),
        },
        customers: customers.map((c) => ({
          id: c.id,
          name: fullName(c),
          email: c.email,
          phone: c.phone,
          totalOrders: c.deliveries.length,
          totalSpend: c.deliveries.reduce((s, d) => s + (d.totalFee || 0), 0),
          lastOrderAt: c.deliveries[0]?.createdAt ?? null,
          identity: c.identityCheck?.status ?? 'NONE',
        })),
      },
    });
  })
);

// ─── CUSTOMER IDENTITY CHECKS (NIN) ──────────────────────
// Customers send their NIN from the app (routes/identity.ts); staff decide here. The list never
// carries the number: it is opened one at a time, for the person reviewing it.
router.get(
  '/customer-verifications',
  asyncHandler(async (_req: Request, res: Response) => {
    const who = { select: { id: true, firstName: true, lastName: true, email: true, phone: true, createdAt: true, role: true } };
    const [waiting, decided] = await Promise.all([
      prisma.customerVerification.findMany({ where: { status: 'PENDING' }, orderBy: { submittedAt: 'asc' }, include: { user: who } }),
      prisma.customerVerification.findMany({ where: { status: { in: ['APPROVED', 'REJECTED'] } }, orderBy: { reviewedAt: 'desc' }, take: 50, include: { user: who } }),
    ]);
    const row = (v: (typeof waiting)[number]) => ({
      userId: v.userId,
      // CUSTOMER or RIDER: a rider cannot go online until their NIN is approved.
      role: v.user.role,
      name: fullName(v.user),
      email: v.user.email,
      phone: v.user.phone,
      joinedAt: v.user.createdAt,
      status: v.status,
      idType: v.idType,
      ninLast4: v.ninLast4,
      attempts: v.attempts,
      rejectionReason: v.rejectionReason,
      submittedAt: v.submittedAt,
      reviewedAt: v.reviewedAt,
    });
    res.json({ success: true, data: { waiting: waiting.map(row), decided: decided.map(row) } });
  })
);

router.get(
  '/customer-verifications/:userId/number',
  asyncHandler(async (req: Request, res: Response) => {
    const check = await prisma.customerVerification.findUnique({ where: { userId: String(req.params.userId) }, select: { ninCipher: true } });
    if (!check) throw new AppError('This customer has not sent a NIN.', 404);
    const nin = openNin(check.ninCipher);
    if (!nin) throw new AppError('This number can no longer be opened. Ask the customer to send it again.', 410);
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data: { nin } });
  })
);

router.patch(
  '/customer-verifications/:userId/:decision',
  asyncHandler(async (req: Request, res: Response) => {
    const decision = String(req.params.decision);
    if (decision !== 'approve' && decision !== 'reject') throw new AppError('Route not found', 404);
    const userId = String(req.params.userId);
    const check = await prisma.customerVerification.findUnique({ where: { userId } });
    if (!check) throw new AppError('This customer has not sent a NIN.', 404);

    const approved = decision === 'approve';
    const reason = String(req.body?.reason ?? '').trim().slice(0, 300);
    const updated = await prisma.customerVerification.update({
      where: { userId },
      data: { status: approved ? 'APPROVED' : 'REJECTED', rejectionReason: approved ? null : reason || DEFAULT_REJECTION, reviewedAt: new Date() },
    });
    const person = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
    emitNotification(userId, {
      type: 'SYSTEM',
      title: approved ? 'Identity verified' : 'Identity check not passed',
      body: approved
        ? person?.role === 'RIDER' ? 'Your NIN has been verified. You can now go online.' : 'Your account has been verified.'
        : updated.rejectionReason || DEFAULT_REJECTION,
      data: { kind: 'CUSTOMER_VERIFICATION', status: updated.status },
    });
    res.json({ success: true, data: { userId, status: updated.status } });
  })
);

// ─── RIDERS ──────────────────────────────────────────────
router.get(
  '/riders',
  asyncHandler(async (_req: Request, res: Response) => {
    const { nin: ninRule } = await getSettings();
    const [total, signups, online, offline, busy, riders] = await Promise.all([
      prisma.riderProfile.count(),
      prisma.riderProfile.findMany({ where: { createdAt: { gte: SIXTY_DAYS_AGO() } }, select: { createdAt: true } }),
      prisma.riderProfile.count({ where: { availability: 'ONLINE' } }),
      prisma.riderProfile.count({ where: { availability: 'OFFLINE' } }),
      prisma.riderProfile.count({ where: { availability: 'BUSY' } }),
      prisma.riderProfile.findMany({
        orderBy: { createdAt: 'desc' },
        take: 50,
        include: {
          user: {
            select: {
              firstName: true, lastName: true, email: true, phone: true, isActive: true,
              identityCheck: { select: { status: true, ninLast4: true, attempts: true, submittedAt: true, rejectionReason: true } },
            },
          },
          earnings: { select: { amount: true } },
          verification: true,
        },
      }),
    ]);

    res.json({
      success: true,
      data: {
        stats: {
          total: bucketize(signups.map((r) => ({ at: r.createdAt })), total),
          online,
          offline,
          busy,
        },
        riders: riders.map((r) => ({
          id: r.id,
          userId: r.userId,
          // Their NIN: approved separately from the documents, and needed too before they can go online.
          nin: r.user.identityCheck ?? null,
          ninNeeded: ninRule.riderGate !== 'off',
          name: fullName(r.user),
          email: r.user.email,
          phone: r.user.phone,
          availability: r.availability,
          totalDeliveries: r.totalDeliveries,
          rating: r.avgRating,
          earnings: r.earnings.reduce((s, e) => s + e.amount, 0),
          verified: r.verificationStatus === 'APPROVED' || r.isApproved,
          active: r.user.isActive,
          // Submitted KYC so the reviewer can match selfie ↔ ID before approving.
          kyc: r.verification
            ? {
                status: r.verification.status,
                submittedAt: r.verification.submittedAt,
                fullName: r.verification.fullName,
                dateOfBirth: r.verification.dateOfBirth,
                homeAddress: r.verification.homeAddress,
                idType: r.verification.idType,
                idFrontUrl: r.verification.idFrontUrl,
                idBackUrl: r.verification.idBackUrl,
                selfieUrl: r.verification.selfieUrl,
                permitType: r.verification.permitType,
                permitNumber: r.verification.permitNumber,
                permitExpiry: r.verification.permitExpiry,
                permitUrl: r.verification.permitUrl,
                plateNumber: r.verification.plateNumber,
                vehiclePhotoUrl: r.verification.vehiclePhotoUrl,
                rejectionReason: r.verification.rejectionReason,
                // Set when the documents were sent back by the checker itself, not by a person.
                autoSentBackAt: r.verification.autoSentBackAt,
                autoSentBack: r.verification.autoSentBack,
                // The automatic document check: null until it has run for this submission.
                check: {
                  running: isChecking(r.id),
                  verdict: r.verification.checkedAt ? r.verification.checkVerdict : null,
                  checkedAt: r.verification.checkedAt,
                  report: r.verification.checkedAt ? r.verification.checkReport : null,
                },
              }
            : null,
        })),
      },
    });
  })
);

// ─── RIDER MANAGEMENT (PDR: approve / suspend) ───────────
router.patch(
  '/riders/:id/approve',
  asyncHandler(async (req: Request, res: Response) => {
    const rider = await prisma.riderProfile.findUnique({
      where: { id: String(req.params.id) },
      include: { verification: { select: { id: true } } },
    });
    if (!rider) throw new AppError('Rider not found', 404);
    if (!rider.verification) {
      throw new AppError("This rider hasn't submitted their ID and permit yet, so they can't be approved.", 400);
    }

    await prisma.$transaction([
      prisma.riderProfile.update({
        where: { id: rider.id },
        data: { isApproved: true, verificationStatus: 'APPROVED' },
      }),
      prisma.riderVerification.update({
        where: { id: rider.verification.id },
        data: { status: 'APPROVED', reviewedAt: new Date(), autoSentBack: 0, autoSentBackAt: null },
      }),
    ]);
    const [{ nin }, ninStatus] = await Promise.all([getSettings(), ninStatusOf(rider.userId)]);
    emitNotification(rider.userId, {
      type: 'SYSTEM',
      title: 'Verification approved',
      body: nin.riderGate !== 'off' && ninStatus !== 'APPROVED'
        ? 'Your documents have been approved. You can go online once your NIN is approved too.'
        : 'Your rider account has been approved. Go online to start receiving deliveries!',
    });
    res.json({ success: true, data: { id: rider.id, verified: true } });
  })
);

// Send the rider back to fix their documents, with the reason shown to them in the app.
router.patch(
  '/riders/:id/reject',
  asyncHandler(async (req: Request, res: Response) => {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 1500) : '';
    if (!reason) throw new AppError('Tell the rider what to fix.', 400);
    const rider = await prisma.riderProfile.findUnique({
      where: { id: String(req.params.id) },
      include: { verification: { select: { id: true } } },
    });
    if (!rider) throw new AppError('Rider not found', 404);
    if (!rider.verification) throw new AppError("This rider hasn't submitted any documents.", 400);

    await prisma.$transaction([
      prisma.riderProfile.update({
        where: { id: rider.id },
        data: { isApproved: false, verificationStatus: 'REJECTED', availability: 'OFFLINE' },
      }),
      prisma.riderVerification.update({
        where: { id: rider.verification.id },
        data: { status: 'REJECTED', rejectionReason: reason, reviewedAt: new Date(), autoSentBack: 0, autoSentBackAt: null },
      }),
    ]);
    emitNotification(rider.userId, { type: 'RIDER', title: 'Verification Rejected', body: reason });
    res.json({ success: true, data: { id: rider.id, verified: false } });
  })
);

// Run the document check again for one rider. Returns at once; the result
// appears on the rider (check.running turns false) when it is done.
router.post(
  '/riders/:id/document-check',
  asyncHandler(async (req: Request, res: Response) => {
    const rider = await prisma.riderProfile.findUnique({
      where: { id: String(req.params.id) },
      include: { verification: { select: { id: true } } },
    });
    if (!rider) throw new AppError('Rider not found', 404);
    if (!rider.verification) throw new AppError("This rider hasn't submitted any documents.", 400);
    queueDocumentCheck(rider.id);
    res.status(202).json({ success: true, data: { started: true } });
  })
);

// Check every rider whose documents were never checked (riders approved before the checker existed).
router.post(
  '/riders/document-checks',
  asyncHandler(async (_req: Request, res: Response) => {
    const queued = await queueUnchecked();
    res.status(202).json({ success: true, data: { queued } });
  })
);

router.patch(
  '/riders/:id/suspend',
  asyncHandler(async (req: Request, res: Response) => {
    const suspend = req.body?.suspend !== false; // default: suspend
    const rider = await prisma.riderProfile.findUnique({ where: { id: String(req.params.id) } });
    if (!rider) throw new AppError('Rider not found', 404);

    await prisma.$transaction([
      prisma.user.update({ where: { id: rider.userId }, data: { isActive: !suspend } }),
      // A suspended rider must not appear available for jobs.
      ...(suspend
        ? [prisma.riderProfile.update({ where: { id: rider.id }, data: { availability: 'OFFLINE' } })]
        : []),
    ]);
    emitNotification(rider.userId, {
      type: 'SYSTEM',
      title: suspend ? 'Account suspended' : 'Account reactivated',
      body: suspend
        ? 'Your rider account has been suspended. Contact support for more information.'
        : 'Your rider account has been reactivated. Welcome back!',
    });
    res.json({ success: true, data: { id: rider.id, active: !suspend } });
  })
);

// ─── ORDER INTERVENTION (PDR: resolve issues) ────────────
router.patch(
  '/orders/:id/cancel',
  asyncHandler(async (req: Request, res: Response) => {
    const delivery = await prisma.delivery.findUnique({
      where: { id: String(req.params.id) },
      include: { rider: { select: { userId: true } } },
    });
    if (!delivery) throw new AppError('Order not found', 404);
    if (['DELIVERED', 'CANCELLED', 'FAILED'].includes(delivery.status)) {
      throw new AppError('This order can no longer be canceled', 400);
    }

    await prisma.delivery.update({
      where: { id: delivery.id },
      data: { status: 'CANCELLED', cancelledAt: new Date() },
    });

    const refund = await refundDeliveryPayment(delivery.id);
    const refundNote = await refundWords(delivery.id, refund, delivery.totalFee);

    emitDeliveryStatus(delivery.id, 'CANCELLED');
    emitNotification(delivery.customerId, {
      type: 'ORDER',
      title: 'Order canceled',
      body: `Your order ${delivery.orderTag} was canceled by support.${refundNote ? ' ' + refundNote : ''} Contact us if you weren't expecting this.`,
      data: { deliveryId: delivery.id },
    });
    if (delivery.rider?.userId) {
      emitNotification(delivery.rider.userId, {
        type: 'ORDER',
        title: 'Order canceled',
        body: `Order ${delivery.orderTag} has been canceled by support.`,
        data: { deliveryId: delivery.id },
      });
    }
    res.json({ success: true, data: { id: delivery.id, status: 'CANCELLED', refund } });
  })
);

// ─── REVENUE ─────────────────────────────────────────────
router.get(
  '/revenue',
  asyncHandler(async (_req: Request, res: Response) => {
    // The split of each order is what was recorded for the rider when it was delivered, so orders from
    // before a commission change keep the split they really had. The few delivered orders with nothing
    // recorded (from before earnings were recorded) are counted at the rate of that time.
    const [agg, recordedShare, unrecorded, recentDelivered, pendingEarnings, list] = await Promise.all([
      prisma.delivery.aggregate({ where: { status: 'DELIVERED' }, _sum: { totalFee: true } }),
      prisma.riderEarning.aggregate({ where: { delivery: { status: 'DELIVERED' } }, _sum: { amount: true } }),
      prisma.delivery.findMany({ where: { status: 'DELIVERED', riderEarning: { is: null } }, select: { totalFee: true } }),
      prisma.delivery.findMany({
        where: { status: 'DELIVERED', deliveredAt: { gte: SIXTY_DAYS_AGO() } },
        select: { deliveredAt: true, totalFee: true, status: true, riderEarning: { select: { amount: true } } },
      }),
      prisma.riderEarning.aggregate({ where: { status: 'PENDING' }, _sum: { amount: true } }),
      prisma.delivery.findMany({
        where: { status: 'DELIVERED' },
        orderBy: { deliveredAt: 'desc' },
        take: 50,
        include: {
          customer: { select: { firstName: true, lastName: true } },
          rider: { include: { user: { select: { firstName: true, lastName: true } } } },
          riderEarning: { select: { amount: true } },
        },
      }),
    ]);

    const totalRevenue = agg._sum.totalFee || 0;
    const riderShare = Math.round((recordedShare._sum.amount || 0) + unrecorded.reduce((t, d) => t + earlierShareOf(d.totalFee), 0));
    const platformFees = Math.round(totalRevenue - riderShare);
    const revRows = recentDelivered.map((d) => ({ at: d.deliveredAt as Date, amount: d.totalFee || 0 }));
    const feeRows = recentDelivered.map((d) => ({ at: d.deliveredAt as Date, amount: (d.totalFee || 0) - riderShareFor(d) }));
    const riderRows = recentDelivered.map((d) => ({ at: d.deliveredAt as Date, amount: riderShareFor(d) }));

    res.json({
      success: true,
      data: {
        // Today's commission, for labels. Older orders may have been split at an earlier rate.
        commissionPercent: config.commissionPercent,
        stats: {
          totalRevenue: bucketize(revRows, totalRevenue),
          platformFees: bucketize(feeRows, platformFees),
          riderShare: bucketize(riderRows, riderShare),
          // kept for older admin builds
          netRevenue: bucketize(feeRows, platformFees),
          pendingPayouts: pendingEarnings._sum.amount || 0,
        },
        rows: list.map((d) => ({
          id: d.id,
          orderTag: d.orderTag,
          orderName: d.packageName,
          customer: fullName(d.customer),
          rider: fullName(d.rider?.user),
          orderTotal: d.totalFee,
          platformFee: Math.round((d.totalFee || 0) - riderShareFor(d)),
          riderShare: Math.round(riderShareFor(d)),
          netRevenue: Math.round((d.totalFee || 0) - riderShareFor(d)),
          date: d.deliveredAt ?? d.createdAt,
        })),
      },
    });
  })
);

// ─── PAYOUTS ─────────────────────────────────────────────
router.get(
  '/payouts',
  asyncHandler(async (_req: Request, res: Response) => {
    const [total, paid, pending, failed, recent, list] = await Promise.all([
      prisma.payout.count(),
      prisma.payout.count({ where: { status: 'PAID' } }),
      prisma.payout.count({ where: { status: { in: ['PENDING', 'PROCESSING'] } } }),
      prisma.payout.count({ where: { status: 'FAILED' } }),
      prisma.payout.findMany({ where: { createdAt: { gte: SIXTY_DAYS_AGO() } }, select: { createdAt: true, status: true } }),
      prisma.payout.findMany({
        orderBy: { createdAt: 'desc' },
        take: 50,
        include: {
          rider: {
            include: {
              user: { select: { firstName: true, lastName: true } },
              payoutAccount: { select: { bankName: true, accountNumber: true } },
            },
          },
        },
      }),
    ]);

    // Unpaid earnings per rider (delivery commissions and referral bonuses). Earnings already inside
    // a withdrawal the rider started are left out: Paystack is sending those.
    const owedGroups = await prisma.riderEarning.groupBy({
      by: ['riderProfileId'],
      where: { status: 'PENDING', payoutId: null },
      _sum: { amount: true },
      _count: { _all: true },
      _min: { createdAt: true },
    });
    const owedRiders = owedGroups.length
      ? await prisma.riderProfile.findMany({
          where: { id: { in: owedGroups.map((g) => g.riderProfileId) } },
          include: {
            user: { select: { firstName: true, lastName: true, phone: true } },
            payoutAccount: { select: { bankName: true, accountNumber: true, accountName: true, status: true } },
          },
        })
      : [];
    const owed = owedGroups
      .map((g) => {
        const r = owedRiders.find((x) => x.id === g.riderProfileId);
        return {
          riderId: g.riderProfileId,
          rider: fullName(r?.user),
          phone: r?.user.phone ?? null,
          amount: Math.round(g._sum.amount || 0),
          items: g._count._all,
          since: g._min.createdAt,
          bank: r?.payoutAccount?.bankName ?? null,
          account: r?.payoutAccount?.accountNumber ?? null,
          accountName: r?.payoutAccount?.accountName ?? null,
          accountVerified: r?.payoutAccount?.status === 'VERIFIED',
        };
      })
      .filter((o) => o.amount > 0)
      .sort((a, b) => b.amount - a.amount);

    const rows = (f: (s: string) => boolean) => recent.filter((p) => f(p.status)).map((p) => ({ at: p.createdAt }));
    res.json({
      success: true,
      data: {
        stats: {
          total: bucketize(rows(() => true), total),
          paid: bucketize(rows((s) => s === 'PAID'), paid),
          pending: bucketize(rows((s) => s === 'PENDING' || s === 'PROCESSING'), pending),
          failed: bucketize(rows((s) => s === 'FAILED'), failed),
        },
        owed,
        owedTotal: owed.reduce((sum, o) => sum + o.amount, 0),
        payouts: list.map((p) => ({
          id: p.id,
          reference: p.reference,
          rider: fullName(p.rider.user),
          amount: p.amount,
          bank: p.rider.payoutAccount?.bankName ?? '—',
          account: p.rider.payoutAccount?.accountNumber ?? '—',
          date: p.paidAt ?? p.createdAt,
          status: p.status,
          // True for a withdrawal the rider started (sent by Paystack); false for one recorded here.
          auto: p.auto,
          note: p.failureReason,
        })),
      },
    });
  })
);

// Record a payout that operations has ALREADY sent from the company bank
// account. Settles every unpaid earning for that rider in one step. The amount
// is computed here (never typed by the admin) so it always matches the ledger.
router.post(
  '/payouts/record',
  asyncHandler(async (req: Request, res: Response) => {
    const riderId = String(req.body?.riderId || '');
    const reference = String(req.body?.reference || '').trim().slice(0, 80);
    const expected = Number(req.body?.amount);
    if (!riderId) throw new AppError('riderId is required', 400);
    if (reference.length < 4) throw new AppError('Enter the bank transfer reference (at least 4 characters)', 400);

    const rider = await prisma.riderProfile.findUnique({
      where: { id: riderId },
      include: { payoutAccount: true, user: { select: { id: true } } },
    });
    if (!rider) throw new AppError('Rider not found', 404);
    if (!rider.payoutAccount) throw new AppError('This rider has not added a bank account yet', 400);

    const payout = await prisma.$transaction(async (tx) => {
      // Earnings inside a withdrawal the rider started are not owed by hand: Paystack is sending them.
      const pending = await tx.riderEarning.findMany({
        where: { riderProfileId: riderId, status: 'PENDING', payoutId: null },
        select: { id: true, amount: true },
      });
      const amount = Math.round(pending.reduce((sum, e) => sum + e.amount, 0));
      if (!pending.length || amount <= 0) throw new AppError('This rider has nothing owed', 400);
      // The admin confirmed a specific amount; refuse if new earnings arrived meanwhile.
      if (Number.isFinite(expected) && expected !== amount) {
        throw new AppError(`The amount owed changed to ${amount.toLocaleString()} while you were recording. Check it and try again.`, 409);
      }
      const created = await tx.payout.create({
        data: {
          riderProfileId: riderId,
          reference: `${reference} (${Date.now().toString(36).toUpperCase()})`,
          amount,
          status: 'PAID',
          payoutAccountId: rider.payoutAccount!.id,
          periodMonth: new Date().toISOString().slice(0, 7),
          paidAt: new Date(),
        },
      });
      const settled = await tx.riderEarning.updateMany({
        where: { id: { in: pending.map((e) => e.id) }, status: 'PENDING', payoutId: null },
        data: { status: 'PAID', payoutId: created.id, paidAt: new Date() },
      });
      if (settled.count !== pending.length) throw new AppError('Some earnings changed while recording. Try again.', 409);
      return created;
    });

    emitNotification(rider.user.id, {
      type: 'PAYMENT',
      title: 'Payout sent',
      body: `\u20A6${payout.amount.toLocaleString()} has been paid to your ${rider.payoutAccount.bankName} account (${rider.payoutAccount.last4}).`,
    });
    res.json({ success: true, data: { id: payout.id, amount: payout.amount } });
  })
);

// ─── PROMOS (all, including switched-off ones) ──────────
router.get(
  '/promos',
  asyncHandler(async (_req: Request, res: Response) => {
    const promos = await prisma.promoBanner.findMany({ orderBy: [{ isActive: 'desc' }, { priority: 'desc' }, { createdAt: 'desc' }] });
    res.json({ success: true, data: promos });
  })
);

// ─── SETTINGS (support line, NIN rules, links) ──────────
// Changed here, they take effect at once: no deploy and no app release (lib/settings.ts).
router.get(
  '/settings',
  asyncHandler(async (_req: Request, res: Response) => {
    const { support, nin, links } = await getSettings();
    res.json({ success: true, data: { support, nin, links } });
  })
);

router.put(
  '/settings',
  asyncHandler(async (req: Request, res: Response) => {
    const { support, nin, links } = (req.body ?? {}) as Record<string, unknown>;
    let saved;
    try {
      saved = await saveSettings({ ...(support ? { support } : {}), ...(nin ? { nin } : {}), ...(links ? { links } : {}) });
    } catch (err) {
      throw new AppError((err as Error).message, 400);
    }
    res.json({ success: true, data: { support: saved.support, nin: saved.nin, links: saved.links } });
  })
);

// ─── PRICES (per vehicle, and the dearer hours) ─────────
// `byRoad`: whether distances are really being measured by road at the moment, not estimated.
router.get(
  '/pricing',
  asyncHandler(async (_req: Request, res: Response) => {
    const [{ pricing }, byRoad] = await Promise.all([getSettings(), roadsAnswer()]);
    res.json({ success: true, data: { pricing, limits: PRICING_LIMITS, byRoad } });
  })
);

router.put(
  '/pricing',
  asyncHandler(async (req: Request, res: Response) => {
    let saved;
    try {
      saved = await saveSettings({ pricing: req.body });
    } catch (err) {
      throw new AppError((err as Error).message, 400);
    }
    console.log(`[pricing] changed by admin ${req.user!.userId}: ${JSON.stringify(saved.pricing)}`);
    res.json({ success: true, data: { pricing: saved.pricing } });
  })
);

// ─── PROMOTIONS (the ten designed ones, each with a rule) ─
// All are off until switched on here. `rule` says in plain words what each one does with its
// present numbers (lib/promotions.ts).
router.get(
  '/promotions',
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ success: true, data: await describePromotions() });
  })
);

router.put(
  '/promotions/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id).toUpperCase();
    if (!isPromoId(id)) throw new AppError('Unknown promotion', 404);
    const body = (req.body ?? {}) as { enabled?: unknown; params?: unknown };
    const before = (await describePromotions()).find((p) => p.id === id)!;
    const patch: Record<string, unknown> = {};
    if (typeof body.enabled === 'boolean') {
      patch.enabled = body.enabled;
      // When it was switched on: a weekly reward is only given for weeks that ended after this.
      if (body.enabled && !before.enabled) patch.since = new Date().toISOString();
    }
    if (body.params && typeof body.params === 'object' && !Array.isArray(body.params)) {
      for (const [k, v] of Object.entries(body.params as Record<string, unknown>)) {
        if (!(k in before.limits)) throw new AppError(`"${k}" is not a number of this promotion`, 400);
        const spec = (before.limits as Record<string, [number, number, number] | boolean>)[k];
        if (typeof spec === 'boolean') {
          if (typeof v !== 'boolean') throw new AppError(`"${k}" must be on or off`, 400);
        } else if (typeof v !== 'number' || !Number.isFinite(v) || v < spec[1] || v > spec[2]) {
          throw new AppError(`"${k}" must be a number from ${spec[1]} to ${spec[2]}`, 400);
        }
        patch[k] = v;
      }
    }
    if (!Object.keys(patch).length) throw new AppError('Nothing to change', 400);
    // A weekend promotion with neither day chosen would promise something and give nothing.
    const after = { ...(before.params as Record<string, unknown>), ...patch };
    if ('saturday' in before.limits && 'sunday' in before.limits && after.saturday === false && after.sunday === false) {
      throw new AppError('Choose at least one day: Saturday, Sunday or both.', 400);
    }
    try {
      await saveSettings({ promotions: { [id]: patch } });
    } catch (err) {
      throw new AppError((err as Error).message, 400);
    }
    res.json({ success: true, data: (await describePromotions()).find((p) => p.id === id) });
  })
);

// The weekly Top Rider Reward runs by itself on the server's timer; this runs the same check now.
router.post(
  '/promotions/run-weekly',
  asyncHandler(async (_req: Request, res: Response) => {
    const winner = await awardTopRider(emitNotification);
    res.json({ success: true, data: { rewardedRiderId: winner } });
  })
);

// ─── SENDERS CHARGED FOR A RECIPIENT WHO DID NOT PAY ─────
// Every order where the rider reported that the recipient did not pay and the sender's wallet paid
// instead (lib/whoPays.ts), with what staff need to check one and to put it right.
router.get(
  '/sender-charges',
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ success: true, data: await senderChargeCases() });
  })
);

router.post(
  '/sender-charges/:deliveryId/reverse',
  asyncHandler(async (req: Request, res: Response) => {
    const done = await reverseSenderCharge(String(req.params.deliveryId), req.user!.userId);
    res.json({
      success: true,
      data: {
        ...done,
        message: done.alreadyPaidOut
          ? 'The money is back in the sender\'s wallet. The rider had already been paid for this trip by the company: take that back from the rider by hand.'
          : 'The money is back in the sender\'s wallet, and the trip counts as paid to the rider by hand.',
      },
    });
  })
);

// ─── REFERRALS ───────────────────────────────────────────
router.get(
  '/referrals',
  asyncHandler(async (_req: Request, res: Response) => {
    const [total, claimed, pending, recent, list] = await Promise.all([
      prisma.referral.count(),
      prisma.referral.count({ where: { isPaid: true } }),
      prisma.referral.count({ where: { isPaid: false } }),
      prisma.referral.findMany({ where: { createdAt: { gte: SIXTY_DAYS_AGO() } }, select: { createdAt: true, isPaid: true } }),
      prisma.referral.findMany({
        orderBy: { createdAt: 'desc' },
        take: 50,
        include: {
          referrer: { select: { firstName: true, lastName: true, referralCode: true } },
          referred: { select: { firstName: true, lastName: true } },
        },
      }),
    ]);

    res.json({
      success: true,
      data: {
        stats: {
          total: bucketize(recent.map((r) => ({ at: r.createdAt })), total),
          claimed: bucketize(recent.filter((r) => r.isPaid).map((r) => ({ at: r.createdAt })), claimed),
          pending: bucketize(recent.filter((r) => !r.isPaid).map((r) => ({ at: r.createdAt })), pending),
        },
        referrals: list.map((r) => ({
          id: r.id,
          referrer: fullName(r.referrer),
          referee: fullName(r.referred),
          code: r.referrer.referralCode,
          date: r.createdAt,
          reward: r.bonusAmount,
          status: r.isPaid ? 'Claimed' : 'Pending',
        })),
      },
    });
  })
);

// ─── SUPPORT ─────────────────────────────────────────────
router.get(
  '/support',
  asyncHandler(async (_req: Request, res: Response) => {
    const [total, open, resolved, recent, list] = await Promise.all([
      prisma.supportChat.count(),
      prisma.supportChat.count({ where: { status: { in: ['OPEN', 'IN_PROGRESS'] } } }),
      prisma.supportChat.count({ where: { status: { in: ['RESOLVED', 'CLOSED'] } } }),
      prisma.supportChat.findMany({ where: { createdAt: { gte: SIXTY_DAYS_AGO() } }, select: { createdAt: true, status: true } }),
      prisma.supportChat.findMany({
        orderBy: { updatedAt: 'desc' },
        take: 50,
        include: {
          user: { select: { firstName: true, lastName: true, role: true } },
          messages: { orderBy: { createdAt: 'asc' }, take: 1 },
        },
      }),
    ]);

    const rows = (f: (s: string) => boolean) => recent.filter((t) => f(t.status)).map((t) => ({ at: t.createdAt }));
    res.json({
      success: true,
      data: {
        stats: {
          total: bucketize(rows(() => true), total),
          open: bucketize(rows((s) => s === 'OPEN' || s === 'IN_PROGRESS'), open),
          resolved: bucketize(rows((s) => s === 'RESOLVED' || s === 'CLOSED'), resolved),
        },
        tickets: list.map((t) => ({
          id: t.id,
          ref: `#TX-${t.id.slice(0, 5).toUpperCase()}`,
          customer: fullName(t.user),
          userType: t.user.role === 'RIDER' ? 'Rider' : 'Customer',
          subject: t.subject,
          description: t.messages[0]?.content ?? '',
          date: t.createdAt,
          status: t.status === 'RESOLVED' || t.status === 'CLOSED' ? 'Resolved' : 'Open',
        })),
      },
    });
  })
);

// ─── SUPPORT CHAT (admin ↔ customer / rider) ─────────────
router.get(
  '/support/:id/messages',
  asyncHandler(async (req: Request, res: Response) => {
    const chat = await prisma.supportChat.findUnique({
      where: { id: String(req.params.id) },
      include: { user: { select: { id: true, firstName: true, lastName: true, role: true } } },
    });
    if (!chat) throw new AppError('Ticket not found', 404);

    const messages = await prisma.supportMessage.findMany({
      where: { chatId: chat.id },
      orderBy: { createdAt: 'asc' },
      take: 300,
    });

    res.json({
      success: true,
      data: {
        chat: {
          id: chat.id,
          subject: chat.subject,
          status: chat.status,
          user: { id: chat.user.id, name: fullName(chat.user), role: chat.user.role },
        },
        messages,
      },
    });
  })
);

router.post(
  '/support/:id/messages',
  asyncHandler(async (req: Request, res: Response) => {
    const content = (req.body?.content ?? '').toString().trim();
    if (!content) throw new AppError('Message cannot be empty', 400);

    const chat = await prisma.supportChat.findUnique({ where: { id: String(req.params.id) } });
    if (!chat) throw new AppError('Ticket not found', 404);
    if (chat.status === 'CLOSED') throw new AppError('This chat has been closed', 400);

    const message = await prisma.supportMessage.create({
      data: { chatId: chat.id, senderId: req.user!.userId, content, isAgent: true },
    });
    await prisma.supportChat.update({
      where: { id: chat.id },
      data: { status: chat.status === 'OPEN' ? 'IN_PROGRESS' : chat.status, updatedAt: new Date() },
    });

    emitSupportMessage(chat.id, message);
    // Notify the user unless they already have the chat open.
    if (!isUserInRoom(chat.userId, `support:${chat.id}`)) {
      const preview = content.length > 80 ? `${content.slice(0, 77)}…` : content;
      emitNotification(chat.userId, {
        type: 'SYSTEM',
        title: 'Support replied',
        body: preview,
        data: {
          chatId: chat.id,
          action: { label: 'Open chat', variant: 'purple', route: `/support/chat?chatId=${chat.id}` },
        },
      }).catch(() => {});
    }

    res.status(201).json({ success: true, data: message });
  })
);

router.patch(
  '/support/:id/resolve',
  asyncHandler(async (req: Request, res: Response) => {
    const chat = await prisma.supportChat.findUnique({ where: { id: String(req.params.id) } });
    if (!chat) throw new AppError('Ticket not found', 404);
    const updated = await prisma.supportChat.update({
      where: { id: chat.id },
      data: { status: 'RESOLVED' },
    });
    emitNotification(chat.userId, {
      type: 'SYSTEM',
      title: 'Support ticket resolved',
      body: `Your ticket "${chat.subject}" has been resolved.`,
      data: { chatId: chat.id },
    });
    res.json({ success: true, data: { id: updated.id, status: updated.status } });
  })
);

// ─── TRACKING ────────────────────────────────────────────
router.get(
  '/tracking',
  asyncHandler(async (_req: Request, res: Response) => {
    const [liveOrders, issues] = await Promise.all([
      prisma.delivery.findMany({
        where: { status: { in: [...ACTIVE_STATUSES] } },
        orderBy: { assignedAt: 'desc' },
        take: 20,
        include: {
          customer: { select: { firstName: true, lastName: true, phone: true } },
          rider: { include: { user: { select: { firstName: true, lastName: true, phone: true } } } },
        },
      }),
      prisma.supportChat.findMany({
        where: { status: { in: ['OPEN', 'IN_PROGRESS'] } },
        orderBy: { createdAt: 'desc' },
        take: 10,
        include: { user: { select: { role: true } } },
      }),
    ]);

    res.json({
      success: true,
      data: {
        liveOrders: liveOrders.map((d) => {
          // Where the rider really is, if their app told us in the last few minutes.
          const at = positionOf(d.rider, MAP_FRESH_FOR);
          return {
          id: d.id,
          orderTag: d.orderTag,
          customer: fullName(d.customer),
          customerPhone: d.customer.phone,
          rider: fullName(d.rider?.user),
          riderPhone: d.rider?.user?.phone ?? null,
          pickup: d.pickupAddress,
          dropoff: d.dropoffAddress,
          pickupLat: d.pickupLat,
          pickupLng: d.pickupLng,
          dropoffLat: d.dropoffLat,
          dropoffLng: d.dropoffLng,
          liveRiderLat: at ? at.lat : null,
          liveRiderLng: at ? at.lng : null,
          riderSeenAt: at ? at.at : null,
          pickedUpAt: d.pickedUpAt,
          etaMinutes: d.estimatedMinutes,
          status: d.status,
          };
        }),
        issues: issues.map((t) => ({
          id: t.id,
          ref: `#TX-${t.id.slice(0, 5).toUpperCase()}`,
          userType: t.user.role === 'RIDER' ? 'Rider' : 'Customer',
          issue: t.subject,
        })),
      },
    });
  })
);

// ─── INSIGHTS ────────────────────────────────────────────
router.get(
  '/insights',
  asyncHandler(async (_req: Request, res: Response) => {
    const sixMonthsAgo = dayStart(-183);
    const [recent, totalRiders, totalCustomers, totalDeliveries] = await Promise.all([
      prisma.delivery.findMany({
        // Not orders still to be paid for: the chart's revenue is money that came in.
        where: { createdAt: { gte: sixMonthsAgo }, status: { notIn: ['DRAFT', 'PENDING_PAYMENT'] }, NOT: NOT_PAID_YET },
        select: { createdAt: true, totalFee: true, deliveredAt: true, status: true },
      }),
      prisma.riderProfile.count(),
      prisma.user.count({ where: { role: 'CUSTOMER' } }),
      prisma.delivery.count({ where: { status: { notIn: ['DRAFT', 'PENDING_PAYMENT'] } } }),
    ]);

    // Orders + revenue series at three granularities, so the chart's
    // period dropdown switches without another request.
    const bucketSeries = (starts: Date[], label: (d: Date) => string) =>
      starts.map((start, i) => {
        const end = i + 1 < starts.length ? starts[i + 1] : new Date(8640000000000000);
        const inBucket = recent.filter((d) => d.createdAt >= start && d.createdAt < end);
        return {
          label: label(start),
          orders: inBucket.length,
          revenue: Math.round(inBucket.reduce((s, d) => s + (d.totalFee || 0), 0)),
        };
      });

    const dayLbl = (d: Date) => d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
    const daily = bucketSeries(Array.from({ length: 7 }, (_, i) => dayStart(-(6 - i))), dayLbl);
    const weekly = bucketSeries(Array.from({ length: 8 }, (_, i) => dayStart(-7 * (7 - i) - 6)), (d) => dayLbl(d));
    const monthly = bucketSeries(
      Array.from({ length: 6 }, (_, i) => {
        const d = new Date();
        d.setHours(0, 0, 0, 0);
        d.setDate(1);
        d.setMonth(d.getMonth() - (5 - i));
        return d;
      }),
      (d) => d.toLocaleDateString('en-GB', { month: 'short' })
    );

    // Completion rate + peak delivered hours, per window.
    const fmtH = (h: number) => {
      const ampm = h >= 12 ? 'PM' : 'AM';
      const hr = h % 12 === 0 ? 12 : h % 12;
      return `${hr}:00${ampm}`;
    };
    const windowStats = (from: Date | null) => {
      const rows = from ? recent.filter((d) => d.createdAt >= from) : recent;
      const done = rows.filter((d) => d.status === 'DELIVERED').length;
      const terminal = rows.filter((d) => ['DELIVERED', 'CANCELLED', 'FAILED'].includes(d.status)).length;
      const hourCounts = new Map<number, number>();
      for (const d of rows) {
        if (!d.deliveredAt) continue;
        const h = d.deliveredAt.getHours();
        hourCounts.set(h, (hourCounts.get(h) || 0) + 1);
      }
      const peaks = [...hourCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([h], i) => ({
          label: i === 0 ? 'Highest Activity' : 'Moderate Activity',
          value: `${fmtH(h)} - ${fmtH((h + 2) % 24)}`,
        }));
      return { completionRate: terminal ? Math.round((done / terminal) * 100) : 100, peakHours: peaks };
    };

    const overall = windowStats(null);
    res.json({
      success: true,
      data: {
        series: { daily, weekly, monthly },
        totals: { riders: totalRiders, customers: totalCustomers, deliveries: totalDeliveries },
        windows: {
          overall,
          week: windowStats(dayStart(-6)),
          month: windowStats(dayStart(-29)),
        },
        // Legacy fields (kept so an older dashboard build keeps working)
        days: daily,
        completionRate: overall.completionRate,
        peakHours: overall.peakHours,
      },
    });
  })
);

export default router;
