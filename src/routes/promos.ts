import { Router, Request, Response } from 'express';
import prisma from '../lib/prisma';
import { asyncHandler } from '../lib/asyncHandler';
import { validate } from '../middleware/validate';
import { authenticate, requireRole } from '../middleware/auth';
import { applyCouponSchema } from '../schemas';
import { AppError } from '../lib/errors';
import { promoBanners, stripFor } from '../lib/promotions';

const router = Router();

// Promos shown when the team has not configured any. Every line here must be
// true of the app today: no discounts, bonuses or time promises.
const promo = (p: Record<string, unknown>) => ({ body: null, imageUrl: null, illustration: null, theme: null, isActive: true, validFrom: null, expiresAt: null, ...p });

const DEFAULT_RIDER_PROMOS = [
  promo({ id: 'default-start', slug: 'start-delivering', title: 'Start delivering', subtitle: 'Go online and accept your first request today.', body: 'Switch yourself to Available on the home screen and nearby paid orders will appear for you to accept.', theme: 'violet', audience: 'RIDER', ctaLabel: 'See requests', ctaDeepLink: '/rider/orders', linkUrl: '/rider/orders', priority: 100, sortOrder: 0 }),
  promo({ id: 'default-refer', slug: 'refer-earn', title: 'Refer & Earn ₦1,000', subtitle: 'Invite a friend — you both earn when they complete their first delivery.', body: 'Share your code. When your friend finishes their first delivery, you both get ₦1,000.', theme: 'lime', audience: 'RIDER', ctaLabel: 'Invite friends', ctaDeepLink: '/rider/referrals', linkUrl: '/rider/referrals', priority: 90, sortOrder: 1 }),
  promo({ id: 'default-payout', slug: 'weekly-payouts', title: 'Weekly payouts', subtitle: 'Your earnings are paid to your bank account every week.', body: 'Add a verified bank account so we can pay you.', theme: 'teal', audience: 'RIDER', ctaLabel: 'View earnings', ctaDeepLink: '/rider/earnings', linkUrl: '/rider/earnings', priority: 70, sortOrder: 2 }),
  promo({ id: 'default-performance', slug: 'boost-rating', title: 'Boost your rating', subtitle: 'Keep acceptance high and cancellations low.', body: 'A strong acceptance rate and low cancellations get you more requests.', theme: 'magenta', audience: 'RIDER', ctaLabel: 'View account', ctaDeepLink: '/rider/account', linkUrl: '/rider/account', priority: 60, sortOrder: 3 }),
];

// Customers. Also what app versions up to 1.1.3 receive (they ask without an
// audience): with an empty list those versions show built-in placeholder offers.
const DEFAULT_CUSTOMER_PROMOS = [
  promo({ id: 'default-send', slug: 'send-a-package', title: 'Send a package across Lagos', subtitle: 'Book a rider and follow the delivery live on the map.', audience: 'CUSTOMER', ctaLabel: 'Order now', ctaDeepLink: '/delivery/pickup', linkUrl: '/delivery/pickup', priority: 100, sortOrder: 0 }),
  promo({ id: 'default-customer-refer', slug: 'refer-earn', title: 'Refer & Earn ₦1,000', subtitle: 'Invite a friend — you both get ₦1,000 delivery credit after their first delivery.', audience: 'CUSTOMER', ctaLabel: 'Invite friends', ctaDeepLink: '/referrals', linkUrl: '/referrals', priority: 90, sortOrder: 1 }),
];

// ─── THE PROMOTION LINE FOR THE SCREEN A BANNER OPENS ───
// ?promo=C1 (the banner that was tapped; optional). Null when no promotion applies to this person.
router.get(
  '/strip',
  authenticate,
  asyncHandler(async (req: Request, res: Response) => {
    const asked = typeof req.query.promo === 'string' ? req.query.promo.toUpperCase() : undefined;
    const line = await stripFor({ id: req.user!.userId, role: req.user!.role }, asked);
    res.json({ success: true, data: line });
  }),
);

/** Active promos for an audience, highest-priority / newest first. */
async function activePromos(audience: string) {
  const now = new Date();
  return prisma.promoBanner.findMany({
    where: {
      isActive: true,
      audience: { in: [audience, 'ALL'] },
      AND: [
        { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
        { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      ],
    },
    orderBy: [{ priority: 'desc' }, { sortOrder: 'asc' }, { createdAt: 'desc' }],
  });
}

// ─── GET ACTIVE PROMO BANNERS (public) ──────────────────
// ?audience=RIDER|CUSTOMER|ALL (default ALL). Falls back to the built-in
// promos above when none are configured.
router.get(
  '/banners',
  asyncHandler(async (req: Request, res: Response) => {
    const audience = String(req.query.audience || 'ALL').toUpperCase();
    // Promotions that are switched on (lib/promotions.ts) come first. None are on unless the team
    // has switched one on in the admin console.
    const running = await promoBanners(audience).catch(() => []);
    const banners = await activePromos(audience);
    if (banners.length === 0) {
      return res.json({ success: true, data: [...running, ...(audience === 'RIDER' ? DEFAULT_RIDER_PROMOS : DEFAULT_CUSTOMER_PROMOS)] });
    }
    res.json({ success: true, data: [...running, ...banners] });
  })
);

// ─── CREATE A PROMO (admin) ─────────────────────────────
router.post(
  '/banners',
  authenticate,
  requireRole('ADMIN'),
  asyncHandler(async (req: Request, res: Response) => {
    const b = req.body as Record<string, any>;
    if (!b.title) throw new AppError('A title is required', 400);
    const banner = await prisma.promoBanner.create({
      data: {
        slug: b.slug || undefined,
        title: b.title,
        subtitle: b.subtitle || null,
        body: b.body || null,
        imageUrl: b.imageUrl || null,
        illustration: b.illustration || null,
        linkUrl: b.linkUrl || b.ctaDeepLink || null,
        ctaLabel: b.ctaLabel || null,
        ctaDeepLink: b.ctaDeepLink || null,
        theme: b.theme || null,
        audience: ['ALL', 'RIDER', 'CUSTOMER'].includes(b.audience) ? b.audience : 'ALL',
        isActive: b.isActive !== false,
        priority: typeof b.priority === 'number' ? b.priority : 0,
        sortOrder: typeof b.sortOrder === 'number' ? b.sortOrder : 0,
        validFrom: b.validFrom ? new Date(b.validFrom) : null,
        expiresAt: b.expiresAt ? new Date(b.expiresAt) : null,
      },
    });
    res.status(201).json({ success: true, data: banner });
  })
);

// ─── UPDATE / DEACTIVATE A PROMO (admin) ────────────────
router.patch(
  '/banners/:id',
  authenticate,
  requireRole('ADMIN'),
  asyncHandler(async (req: Request, res: Response) => {
    const b = req.body as Record<string, any>;
    const data: Record<string, any> = {};
    for (const k of ['slug', 'title', 'subtitle', 'body', 'imageUrl', 'illustration', 'linkUrl', 'ctaLabel', 'ctaDeepLink', 'theme', 'audience', 'isActive', 'priority', 'sortOrder']) {
      if (b[k] !== undefined) data[k] = b[k];
    }
    if (b.validFrom !== undefined) data.validFrom = b.validFrom ? new Date(b.validFrom) : null;
    if (b.expiresAt !== undefined) data.expiresAt = b.expiresAt ? new Date(b.expiresAt) : null;
    const banner = await prisma.promoBanner.update({ where: { id: String(req.params.id) }, data });
    res.json({ success: true, data: banner });
  })
);

// ─── VALIDATE & CALCULATE COUPON DISCOUNT ───────────────
router.post(
  '/coupons/apply',
  authenticate,
  validate(applyCouponSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { code, orderAmount } = req.body;

    const coupon = await prisma.coupon.findUnique({ where: { code } });

    if (!coupon) throw new AppError('Invalid coupon code', 404);
    if (!coupon.isActive) throw new AppError('Coupon is no longer active', 400);
    if (coupon.expiresAt < new Date()) throw new AppError('Coupon has expired', 400);
    if (coupon.currentUses >= coupon.maxUses) throw new AppError('Coupon usage limit reached', 400);
    if (orderAmount < coupon.minOrderAmount) {
      throw new AppError(`Minimum order of ₦${coupon.minOrderAmount} required`, 400);
    }

    let discount = 0;
    if (coupon.discountPercent) {
      discount = Math.round(orderAmount * (coupon.discountPercent / 100));
    } else if (coupon.discountFlat) {
      discount = Math.min(coupon.discountFlat, orderAmount);
    }

    res.json({
      success: true,
      data: { code: coupon.code, discount, newTotal: orderAmount - discount },
    });
  })
);

export default router;
