import { Prisma } from '@prisma/client';
import prisma from './prisma';
import { getSettings } from './settings';
import { payBase } from './commission';

/**
 * The ten promotions in the design (five for customers, five for riders), each with a rule.
 *
 * ALL ARE OFF until someone switches one on in the admin console (Promotions). While a promotion is
 * off it does nothing at all: no banner, no price change, no bonus. Nothing here runs for an order
 * unless at least one promotion of that kind is on.
 *
 * The design gives each promotion a banner and one line of text, and no rule. The rules below are
 * written from those words; the numbers in them (amounts, hours, limits) can be changed in the
 * admin console without a deploy. Times are Lagos time.
 *
 *  Customers (the company pays for the discount: the rider is paid on the fee before it)
 *   C1 Free delivery today        the customer's first order of the day is free, up to a limit
 *   C2 Invite friends             the ordinary referral reward: a banner only
 *   C3 Fast & reliable            a banner only
 *   C4 10% off first delivery     a customer's very first order, once
 *   C5 Free delivery O'clock      as C1, but only for orders made between two hours of the day
 *  Customer discounts apply to orders paid for in the app. Where the customer pays the rider by
 *  hand ("pay after delivery") there is no payment of ours to reduce, so they do not apply.
 *
 *  Riders (paid as extra lines in the rider's earnings, on top of the trip's own earning)
 *   R1 Ride & Earn Bonus          N deliveries in a week (Monday to Sunday) -> a bonus, once a week
 *   R2 Peak Hour Boost            trips completed between two hours earn a multiple of the usual
 *   R3 Zero Commission Weekend    trips completed on Saturday carry no commission
 *   R4 Refer & Get Paid           a rider you invited completes N trips -> you get a bonus
 *   R5 Top Rider Reward           the best-rated rider of the week gets a bonus
 */

export type PromoId = 'C1' | 'C2' | 'C3' | 'C4' | 'C5' | 'R1' | 'R2' | 'R3' | 'R4' | 'R5';
type Value = number | boolean;
type Params = Record<string, Value>;

const naira = (n: number) => `₦${Math.round(n).toLocaleString('en-NG')}`;
/** 22 -> "10pm", 0 -> "12am", 13 -> "1pm". */
const clock = (h: number) => `${h % 12 === 0 ? 12 : h % 12}${h % 24 < 12 ? 'am' : 'pm'}`;
const times = (m: number) => `${Number.isInteger(m) ? m : m.toFixed(1)}x`;

type Def = {
  id: PromoId;
  audience: 'CUSTOMER' | 'RIDER';
  kind: 'BANNER' | 'PRICE' | 'REWARD';
  title: string;
  subtitle: (p: Params) => string;
  cta: string;
  link: string;
  theme: string;
  /** The numbers of the rule, with the limits a changed value is held to: [default, min, max]. */
  params: Record<string, [number, number, number] | boolean>;
  /** The one line shown at the top of the screen the banner opens. Null: none is designed. */
  strip: (p: Params) => string | null;
  /** The rule in plain words, for the admin console and for whoever has to explain it. */
  rule: (p: Params) => string;
};

const DEFS: Def[] = [
  {
    id: 'C1', audience: 'CUSTOMER', kind: 'PRICE', title: 'Free delivery today',
    subtitle: () => 'Enjoy ₦0 delivery fee on your next order.', cta: 'Order now', link: '/delivery/pickup', theme: 'teal',
    params: { maxFee: [3000, 100, 100000] },
    strip: () => 'Promo: Free Delivery (₦0) on this order',
    rule: (p) =>
      `While this is on, each customer's first order of the day costs them nothing, for delivery fees up to ${naira(p.maxFee as number)}. On a dearer order ${naira(p.maxFee as number)} is taken off and the customer pays the rest. Only for orders paid in the app. The rider is paid in full by the company.`,
  },
  {
    id: 'C2', audience: 'CUSTOMER', kind: 'BANNER', title: 'Invite friends, earn ₦1,000',
    subtitle: () => 'Share your code and get delivery credit.', cta: 'Invite now', link: '/referrals', theme: 'lime',
    params: {},
    strip: () => null,
    rule: () => 'A banner for the ordinary referral reward: the inviter and the invited customer each get ₦1,000 of delivery credit after the invited customer\'s first completed delivery. No extra rule.',
  },
  {
    id: 'C3', audience: 'CUSTOMER', kind: 'BANNER', title: 'Fast & reliable',
    subtitle: () => 'Top riders ensure quick delivery.', cta: 'Try it', link: '/delivery/pickup', theme: 'violet',
    params: {},
    strip: () => 'Fast & reliable riders = Quick Delivery',
    rule: () => 'A banner only. It changes no price.',
  },
  {
    id: 'C4', audience: 'CUSTOMER', kind: 'PRICE', title: 'New here? We\'ve got you!',
    subtitle: (p) => `Get ${p.percent}% off your first delivery.`, cta: 'Claim offer', link: '/delivery/pickup', theme: 'magenta',
    params: { percent: [10, 1, 100], maxDiscount: [1000, 50, 100000] },
    strip: (p) => `Promo: ${p.percent}% OFF on this order`,
    rule: (p) =>
      `A customer's very first order gets ${p.percent}% off the delivery fee, at most ${naira(p.maxDiscount as number)} off. Once per customer: an order that was cancelled does not use it up. Only for orders paid in the app. The rider is paid on the full fee.`,
  },
  {
    id: 'C5', audience: 'CUSTOMER', kind: 'PRICE', title: 'Free delivery O\'clock',
    subtitle: () => 'Enjoy ₦0 delivery fee on your next order.', cta: 'Try it', link: '/delivery/pickup', theme: 'deepViolet',
    params: { startHour: [12, 0, 23], endHour: [14, 0, 23], maxFee: [3000, 100, 100000] },
    strip: () => 'Promo: Free Delivery (₦0) on this order',
    rule: (p) =>
      `Orders made between ${clock(p.startHour as number)} and ${clock(p.endHour as number)} are free for the customer, for delivery fees up to ${naira(p.maxFee as number)} (on a dearer order that much is taken off). One such order per customer per day. Only for orders paid in the app. The rider is paid in full by the company.`,
  },
  {
    id: 'R1', audience: 'RIDER', kind: 'REWARD', title: 'Ride & Earn Bonus',
    subtitle: (p) => `Complete ${p.target} deliveries. Earn ${naira(p.bonus as number)} bonus.`, cta: 'Start delivering', link: '/rider/orders', theme: 'violet',
    params: { target: [10, 1, 1000], bonus: [5000, 0, 1000000] },
    strip: (p) => `Promo: Complete ${p.target} deliveries, earn ${naira(p.bonus as number)} bonus.`,
    rule: (p) =>
      `A rider who completes ${p.target} deliveries within one week (Monday to Sunday) gets ${naira(p.bonus as number)} added to their earnings. Once per rider per week.`,
  },
  {
    id: 'R2', audience: 'RIDER', kind: 'REWARD', title: 'Peak Hour Boost',
    subtitle: (p) => `Deliver during rush hours and earn ${times(p.multiplier as number)} pay on every completed trip.`, cta: 'Start delivering', link: '/rider/orders', theme: 'magenta',
    params: { startHour: [22, 0, 23], endHour: [1, 0, 23], multiplier: [1.5, 1, 5] },
    strip: (p) => `Promo: You earn ${times(p.multiplier as number)} on every trip you make between ${clock(p.startHour as number)} - ${clock(p.endHour as number)}`,
    rule: (p) =>
      `A trip completed between ${clock(p.startHour as number)} and ${clock(p.endHour as number)} earns the rider ${times(p.multiplier as number)} their usual share. The extra is added to their earnings as its own line and is paid by the company; the customer's price does not change.`,
  },
  {
    id: 'R3', audience: 'RIDER', kind: 'REWARD', title: 'Zero Commission Weekend',
    subtitle: (p) => `Keep 100% earnings this ${p.sunday ? (p.saturday ? 'weekend' : 'Sunday') : 'Saturday'}. No platform commission deducted.`, cta: 'Start delivering', link: '/rider/orders', theme: 'teal',
    params: { saturday: true, sunday: false },
    strip: (p) => `Promo: Keep 100% earnings this ${p.sunday ? (p.saturday ? 'weekend' : 'Sunday') : 'Saturday'}. No platform deductions`,
    rule: (p) =>
      `Trips completed on ${p.saturday && p.sunday ? 'Saturday or Sunday' : p.sunday ? 'Sunday' : 'Saturday'} carry no commission: the rider keeps the whole delivery fee. Where the customer paid the rider directly, nothing is taken from the rider's wallet for that trip.`,
  },
  {
    id: 'R4', audience: 'RIDER', kind: 'REWARD', title: 'Refer & Get Paid',
    subtitle: (p) => `Invite a rider, earn ${naira(p.bonus as number)} when they complete ${p.trips} successful trips.`, cta: 'Refer now', link: '/rider/referrals', theme: 'lime',
    params: { trips: [20, 1, 1000], bonus: [10000, 0, 1000000] },
    strip: () => null,
    rule: (p) =>
      `A rider who invited another rider gets ${naira(p.bonus as number)} added to their earnings when that rider completes their ${p.trips}th delivery while this is on. Once per invited rider. This is on top of the ordinary ₦1,000 each after the invited rider's first delivery.`,
  },
  {
    id: 'R5', audience: 'RIDER', kind: 'REWARD', title: 'Top Rider Reward',
    subtitle: (p) => `Become the highest-rated rider this week, get ${naira(p.bonus as number)} performance bonus.`, cta: 'Start delivering', link: '/rider/orders', theme: 'deepViolet',
    params: { bonus: [15000, 0, 1000000], minDeliveries: [10, 1, 1000], minRatings: [5, 1, 1000] },
    strip: (p) => `Promo: Become the highest-rated rider this week, get ${naira(p.bonus as number)} bonus.`,
    rule: (p) =>
      `Each Monday the rider with the best average customer rating for the week just ended (Monday to Sunday) gets ${naira(p.bonus as number)} added to their earnings. To count, a rider needs at least ${p.minDeliveries} completed deliveries and ${p.minRatings} ratings in that week. A tie goes to the rider with more deliveries. One winner a week, and only for weeks that ended after this was switched on.`,
  },
];

const BY_ID = new Map(DEFS.map((d) => [d.id, d]));
export const isPromoId = (id: string): id is PromoId => BY_ID.has(id as PromoId);

/** The rule's numbers: the defaults, with whatever the team saved laid over them and held within limits. */
function paramsOf(def: Def, saved: Record<string, unknown> | undefined): Params {
  const out: Params = {};
  for (const [k, spec] of Object.entries(def.params)) {
    const given = saved?.[k];
    if (typeof spec === 'boolean') out[k] = typeof given === 'boolean' ? given : spec;
    else out[k] = typeof given === 'number' && Number.isFinite(given) ? Math.min(spec[2], Math.max(spec[1], given)) : spec[0];
  }
  return out;
}

type Running = { def: Def; params: Params; since: Date | null };

/** The promotions that are switched on. Read from the settings kept in memory: cheap enough for every order. */
async function running(): Promise<Map<PromoId, Running>> {
  const saved = (await getSettings()).promotions;
  const out = new Map<PromoId, Running>();
  for (const def of DEFS) {
    const s = saved[def.id];
    if (s?.enabled !== true) continue;
    const since = typeof s.since === 'string' && !Number.isNaN(Date.parse(s.since)) ? new Date(s.since) : null;
    out.set(def.id, { def, params: paramsOf(def, s), since });
  }
  return out;
}

/** Every promotion with its state and its rule in words, for the admin console. */
export async function describePromotions() {
  const saved = (await getSettings()).promotions;
  return DEFS.map((def) => {
    const s = saved[def.id];
    const params = paramsOf(def, s);
    return {
      id: def.id,
      audience: def.audience,
      kind: def.kind,
      title: def.title,
      subtitle: def.subtitle(params),
      enabled: s?.enabled === true,
      since: typeof s?.since === 'string' ? s.since : null,
      params,
      limits: def.params,
      strip: def.strip(params),
      rule: def.rule(params),
    };
  });
}

/** Banners of the promotions that are on, in the shape of the other banners (routes/promos.ts). */
export async function promoBanners(audience: string) {
  const on = await running();
  const out: Record<string, unknown>[] = [];
  let order = 0;
  for (const { def, params } of on.values()) {
    if (audience !== 'ALL' && def.audience !== audience) continue;
    const link = `${def.link}?promo=${def.id}`;
    out.push({
      id: `promotion-${def.id}`, slug: `promotion-${def.id.toLowerCase()}`, promoId: def.id,
      title: def.title, subtitle: def.subtitle(params), body: null, imageUrl: null, illustration: null,
      theme: def.theme, audience: def.audience, ctaLabel: def.cta, ctaDeepLink: link, linkUrl: link,
      strip: def.strip(params), isActive: true, priority: 1000 - order, sortOrder: order++, validFrom: null, expiresAt: null,
    });
  }
  return out;
}

// ─── Lagos time (UTC+1 all year) ────────────────────────
const LAGOS = 60 * 60 * 1000;
const lagos = (d: Date) => new Date(d.getTime() + LAGOS);
const hourOf = (d: Date) => lagos(d).getUTCHours();
/** 0 Sunday .. 6 Saturday. */
const weekdayOf = (d: Date) => lagos(d).getUTCDay();
export function dayStart(d: Date): Date {
  const l = lagos(d);
  return new Date(Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate()) - LAGOS);
}
/** Monday 00:00 of the week `d` is in. */
export function weekStart(d: Date): Date {
  const l = lagos(d);
  const sinceMonday = (l.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate() - sinceMonday) - LAGOS);
}
const dayKey = (d: Date) => lagos(d).toISOString().slice(0, 10);
/** True from `start` up to, not including, `end`; a window may run past midnight (22 to 1). Equal hours mean all day. */
const inHours = (hour: number, start: number, end: number) => (start === end ? true : start < end ? hour >= start && hour < end : hour >= start || hour < end);

// ─── Customers: a lower price ───────────────────────────

export type PriceCut = { id: PromoId; discount: number; label: string; strip: string | null };
type Db = Prisma.TransactionClient | typeof prisma;
const NOT_COUNTED = ['CANCELLED', 'FAILED', 'DRAFT'] as const;

/** True when a customer price promotion is on: the caller then takes the customer's lock before pricing. */
export async function anyPricePromotion(): Promise<boolean> {
  for (const r of (await running()).values()) if (r.def.kind === 'PRICE') return true;
  return false;
}

/**
 * The discount this order gets, or null. `fullFee` is the delivery fee before anything is taken off.
 * Where two promotions fit, the customer gets the larger one, never both.
 *
 * Whether a customer has used a promotion is read from their orders: an order that carries it and
 * was not cancelled. So a cancelled order gives the promotion back, with nothing to undo.
 */
export async function priceCutFor(customerId: string, fullFee: number, opts: { payInApp: boolean; now?: Date; db?: Db }): Promise<PriceCut | null> {
  if (!opts.payInApp || fullFee <= 0) return null;
  const on = await running();
  const now = opts.now ?? new Date();
  const db = opts.db ?? prisma;
  const usedToday = (id: PromoId) =>
    db.delivery.count({ where: { customerId, promoId: id, status: { notIn: [...NOT_COUNTED] }, createdAt: { gte: dayStart(now) } } });

  let best: PriceCut | null = null;
  const offer = (r: Running, discount: number, label: string) => {
    const d = Math.min(Math.round(discount), Math.round(fullFee));
    if (d > 0 && (!best || d > best.discount)) best = { id: r.def.id, discount: d, label, strip: r.def.strip(r.params) };
  };

  const c1 = on.get('C1');
  if (c1 && (await usedToday('C1')) === 0) offer(c1, Math.min(fullFee, c1.params.maxFee as number), 'Free delivery today');

  const c5 = on.get('C5');
  if (c5 && inHours(hourOf(now), c5.params.startHour as number, c5.params.endHour as number) && (await usedToday('C5')) === 0) {
    offer(c5, Math.min(fullFee, c5.params.maxFee as number), "Free delivery O'clock");
  }

  const c4 = on.get('C4');
  if (c4) {
    const earlier = await db.delivery.count({ where: { customerId, status: { notIn: [...NOT_COUNTED] } } });
    if (earlier === 0) offer(c4, Math.min((fullFee * (c4.params.percent as number)) / 100, c4.params.maxDiscount as number), `${c4.params.percent}% off your first delivery`);
  }
  return best;
}

/**
 * The one line for the top of the screen a banner opens ("Promo: Free Delivery (₦0) on this order"),
 * or null. Only what is true for this person now: a customer who has used today's free delivery, or
 * who is not on a first order, gets no line, whichever banner they tapped. Where a better price cut
 * than the tapped one applies, its line is the one returned, because that is what the order gets.
 */
export async function stripFor(user: { id: string; role: string }, asked?: string): Promise<{ promoId: PromoId; strip: string; kind: Def['kind'] } | null> {
  const on = await running();
  if (on.size === 0) return null;
  const tapped = asked && isPromoId(asked) ? on.get(asked) : undefined;
  const lineOf = (r: Running) => {
    const s = r.def.strip(r.params);
    return s ? { promoId: r.def.id, strip: s, kind: r.def.kind } : null;
  };
  if (user.role === 'RIDER') return tapped && tapped.def.audience === 'RIDER' ? lineOf(tapped) : null;
  if (user.role !== 'CUSTOMER') return null;
  if (tapped && tapped.def.audience === 'CUSTOMER' && tapped.def.kind === 'BANNER') return lineOf(tapped);
  // The fee is not known on the first screen: any fee shows which promotion would apply.
  const cut = await priceCutFor(user.id, 1000, { payInApp: true });
  return cut?.strip ? { promoId: cut.id, strip: cut.strip, kind: 'PRICE' } : null;
}

/**
 * One customer's orders are priced one at a time while a price promotion is on, so two orders sent
 * in the same moment cannot both be "the first of the day". Held until the transaction ends.
 */
export async function lockCustomer(tx: Prisma.TransactionClient, customerId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'promo:' + customerId}))`;
}

// ─── Riders: extra earnings ─────────────────────────────

/**
 * Record a reward once. The earning and the note of why are written together; a second try for the
 * same `onceKey` writes nothing and returns false.
 */
async function grant(promoId: PromoId, onceKey: string, userId: string, riderProfileId: string, amount: number, label: string, deliveryId?: string): Promise<boolean> {
  const sum = Math.round(amount);
  if (sum <= 0) return false;
  try {
    await prisma.$transaction([
      prisma.promoGrant.create({ data: { promoId, onceKey, userId, amount: sum, deliveryId: deliveryId ?? null } }),
      prisma.riderEarning.create({ data: { riderProfileId, amount: sum, label } }),
    ]);
    return true;
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return false;
    throw err;
  }
}

/** Is the commission waived for a trip completed at this moment (Zero Commission Weekend)? */
export async function commissionWaivedAt(when: Date): Promise<boolean> {
  const r3 = (await running()).get('R3');
  if (!r3) return false;
  const day = weekdayOf(when);
  return (day === 6 && r3.params.saturday === true) || (day === 0 && r3.params.sunday === true);
}

export type Notify = (userId: string, notice: { type: string; title: string; body: string; data?: Record<string, unknown> }) => unknown;

/**
 * A delivery has just been completed and its ordinary earning recorded: add whatever the running
 * rider promotions give for it. Never throws: a promotion must not stop a delivery completing.
 *
 * `share` is the rider's ordinary share of this trip; `direct` is true where the customer paid the
 * rider by hand (then the commission is a wallet charge, and R3 is applied where that charge is made).
 */
export async function rewardRiderForDelivery(
  trip: { id: string; orderTag: string; totalFee: number; discountAmount?: number | null; promoId?: string | null },
  rider: { profileId: string; userId: string },
  share: number,
  direct: boolean,
  notify: Notify,
  now = new Date(),
): Promise<void> {
  let on: Map<PromoId, Running>;
  try {
    on = await running();
    if (![...on.values()].some((r) => r.def.kind === 'REWARD')) return;
  } catch {
    return;
  }
  const attempt = async (what: string, task: () => Promise<void>) => {
    try {
      await task();
    } catch (err) {
      console.error(`[promotions] ${what} failed for ${trip.orderTag}:`, (err as Error).message);
    }
  };

  const r2 = on.get('R2');
  if (r2 && inHours(hourOf(now), r2.params.startHour as number, r2.params.endHour as number)) {
    await attempt('Peak Hour Boost', async () => {
      const extra = Math.round(share * ((r2.params.multiplier as number) - 1));
      if (await grant('R2', trip.id, rider.userId, rider.profileId, extra, 'Peak Hour Boost', trip.id)) {
        notify(rider.userId, { type: 'PAYMENT', title: 'Peak Hour Boost', body: `${naira(extra)} extra has been added to your earnings for trip ${trip.orderTag}.`, data: { deliveryId: trip.id } });
      }
    });
  }

  if (!direct && (await commissionWaivedAt(now).catch(() => false))) {
    await attempt('Zero Commission Weekend', async () => {
      const commission = Math.round(payBase(trip)) - share;
      if (await grant('R3', trip.id, rider.userId, rider.profileId, commission, 'Zero Commission Weekend', trip.id)) {
        notify(rider.userId, { type: 'PAYMENT', title: 'Zero Commission Weekend', body: `No commission on trip ${trip.orderTag}: ${naira(commission)} has been added to your earnings.`, data: { deliveryId: trip.id } });
      }
    });
  }

  const r1 = on.get('R1');
  if (r1) {
    await attempt('Ride & Earn Bonus', async () => {
      const from = weekStart(now);
      const done = await prisma.delivery.count({ where: { riderId: rider.profileId, status: 'DELIVERED', deliveredAt: { gte: from } } });
      if (done < (r1.params.target as number)) return;
      const bonus = r1.params.bonus as number;
      if (await grant('R1', `${rider.profileId}:${dayKey(from)}`, rider.userId, rider.profileId, bonus, 'Ride & Earn Bonus')) {
        notify(rider.userId, { type: 'PAYMENT', title: 'Bonus earned', body: `You completed ${r1.params.target} deliveries this week: ${naira(bonus)} has been added to your earnings.` });
      }
    });
  }

  const r4 = on.get('R4');
  if (r4) {
    await attempt('Refer & Get Paid', async () => {
      const referral = await prisma.referral.findFirst({ where: { referredId: rider.userId }, select: { id: true, referrerId: true } });
      if (!referral) return;
      const inviter = await prisma.riderProfile.findUnique({ where: { userId: referral.referrerId }, select: { id: true } });
      if (!inviter) return; // invited by a customer: the ordinary reward only
      const done = await prisma.delivery.count({ where: { riderId: rider.profileId, status: 'DELIVERED' } });
      if (done < (r4.params.trips as number)) return;
      const bonus = r4.params.bonus as number;
      if (await grant('R4', referral.id, referral.referrerId, inviter.id, bonus, 'Rider referral bonus')) {
        notify(referral.referrerId, { type: 'REFERRAL', title: 'Referral bonus earned', body: `A rider you invited has completed ${r4.params.trips} deliveries: ${naira(bonus)} has been added to your earnings.` });
      }
    });
  }
}

/**
 * Top Rider Reward: once the week is over, the best-rated rider of that week gets the bonus.
 * Called by the server's timer; does nothing unless the promotion is on and last week has no winner
 * yet. Returns the winner's rider profile id when one was just rewarded.
 */
export async function awardTopRider(notify: Notify, now = new Date()): Promise<string | null> {
  const r5 = (await running()).get('R5');
  if (!r5) return null;
  const end = weekStart(now); // this Monday 00:00 = the end of the week being judged
  const start = new Date(end.getTime() - 7 * 24 * 60 * 60 * 1000);
  // A week that was over before this was switched on is not rewarded after the fact.
  if (r5.since && r5.since.getTime() >= end.getTime()) return null;
  const key = dayKey(start);
  if (await prisma.promoGrant.findUnique({ where: { promoId_onceKey: { promoId: 'R5', onceKey: key } }, select: { id: true } })) return null;

  const [ratings, trips] = await Promise.all([
    prisma.rating.groupBy({
      by: ['riderProfileId'],
      where: { type: 'RIDER', riderProfileId: { not: null }, createdAt: { gte: start, lt: end } },
      _avg: { score: true },
      _count: { score: true },
    }),
    prisma.delivery.groupBy({
      by: ['riderId'],
      where: { status: 'DELIVERED', riderId: { not: null }, deliveredAt: { gte: start, lt: end } },
      _count: { _all: true },
    }),
  ]);
  const delivered = new Map(trips.map((t) => [t.riderId as string, t._count._all]));
  const field = ratings
    .map((r) => ({ id: r.riderProfileId as string, avg: r._avg.score ?? 0, rated: r._count.score, trips: delivered.get(r.riderProfileId as string) ?? 0 }))
    .filter((r) => r.trips >= (r5.params.minDeliveries as number) && r.rated >= (r5.params.minRatings as number))
    .sort((a, b) => b.avg - a.avg || b.trips - a.trips || b.rated - a.rated || a.id.localeCompare(b.id));
  const best = field[0];
  if (!best) return null;

  const profile = await prisma.riderProfile.findUnique({ where: { id: best.id }, select: { userId: true } });
  if (!profile) return null;
  const bonus = r5.params.bonus as number;
  if (!(await grant('R5', key, profile.userId, best.id, bonus, 'Top Rider Reward'))) return null;
  notify(profile.userId, {
    type: 'PAYMENT',
    title: 'Top Rider Reward',
    body: `You were the highest-rated rider last week (${best.avg.toFixed(1)} stars over ${best.trips} deliveries): ${naira(bonus)} has been added to your earnings.`,
  });
  return best.id;
}
