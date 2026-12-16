/**
 * What a delivery costs.
 *
 *   price = the vehicle's starting price + its price per km, and never less than its minimum,
 *           + a price for every kg above the weight that vehicle takes at no extra cost,
 *           then dearer by a percentage at rush hour or at night, rounded to the nearest ₦50.
 *
 * Each vehicle also has a most it can carry: an order heavier than that is refused (tooHeavy).
 *
 * The distance is the distance by road (lib/roadDistance.ts), not a straight line. The numbers are
 * settings the team changes in the admin console (Prices); the ones here are what they start as,
 * set in December 2026 from what Lagos delivery companies charge. Times are Lagos time.
 *
 * This file only does the sums: it reads no settings and calls nothing. Orders are priced through
 * lib/quote.ts.
 */

export const VEHICLES = ['BIKE', 'TRICYCLE', 'CAR', 'VAN', 'TRUCK'] as const;
export type Vehicle = (typeof VEHICLES)[number];
export const isVehicle = (v: unknown): v is Vehicle => VEHICLES.includes(v as Vehicle);

/** Named as the customer picks them in the app. */
export const VEHICLE_NAMES: Record<Vehicle, string> = {
  BIKE: 'Motorcycle (Okada)',
  TRICYCLE: 'Tricycle (Maruwa)',
  CAR: 'Micra / Korope',
  VAN: 'Danfo / Bus',
  TRUCK: 'Truck (Movers)',
};

export type VehiclePrice = {
  base: number;
  perKm: number;
  min: number;
  /** The most it can carry. */
  maxKg: number;
  /** Carried at no extra cost. */
  freeKg: number;
  /** For each kg above that. */
  perKg: number;
};
/** A stretch of the day, "HH:MM" to "HH:MM"; it may run past midnight (21:00 to 06:00). */
export type Window = { start: string; end: string };

export type Pricing = {
  vehicles: Record<Vehicle, VehiclePrice>;
  /** Monday to Friday only. */
  rush: { on: boolean; percent: number; morning: Window; evening: Window };
  /** Every night. */
  night: { on: boolean; percent: number; hours: Window };
};

// The weights are what each one carries safely with its driver, below what the makers allow: a delivery
// box on a motorcycle takes 25 kg, a passenger tricycle about 200, a Korope about 350, a bus 1,000 to
// 1,200, and a movers' truck 3 to 5 tonnes.
export const defaultPricing = (): Pricing => ({
  vehicles: {
    BIKE: { base: 1000, perKm: 140, min: 1500, maxKg: 25, freeKg: 5, perKg: 30 },
    TRICYCLE: { base: 1200, perKm: 180, min: 2000, maxKg: 200, freeKg: 50, perKg: 20 },
    CAR: { base: 1500, perKm: 250, min: 2500, maxKg: 300, freeKg: 50, perKg: 20 },
    VAN: { base: 7000, perKm: 600, min: 10000, maxKg: 1000, freeKg: 300, perKg: 10 },
    TRUCK: { base: 20000, perKm: 1000, min: 25000, maxKg: 3000, freeKg: 1000, perKg: 5 },
  },
  rush: { on: true, percent: 15, morning: { start: '06:30', end: '10:00' }, evening: { start: '16:00', end: '20:00' } },
  night: { on: true, percent: 25, hours: { start: '21:00', end: '06:00' } },
});

/** The lowest and highest value each number may be given in the admin console. */
export const PRICING_LIMITS = {
  base: [0, 500_000],
  perKm: [0, 50_000],
  // Never zero: a typing slip must not make deliveries free.
  min: [100, 1_000_000],
  maxKg: [1, 50_000],
  freeKg: [0, 50_000],
  perKg: [0, 10_000],
  percent: [0, 200],
} as const;

// ─── The price ──────────────────────────────────────────

export type TimeRate = {
  id: 'RUSH' | 'NIGHT';
  /** "Rush-hour rate": shown to the customer with the percentage. */
  label: string;
  percent: number;
};

export type Price = {
  baseFee: number;
  perKmFee: number;
  /** 1 at ordinary hours, 1.15 when 15% dearer. */
  surgeMultiplier: number;
  /** The part of `normalFee` that is for the weight (0 for a light package). */
  weightFee: number;
  /** What the same trip with the same package costs at ordinary hours. */
  normalFee: number;
  /** What the hour adds (0 at ordinary hours). */
  extraFee: number;
  timeRate: TimeRate | null;
  totalFee: number;
};

const LAGOS_OFFSET = 60 * 60 * 1000; // UTC+1 all year
const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const within = (minute: number, w: Window) => {
  const start = minutesOf(w.start);
  const end = minutesOf(w.end);
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
};

/** The dearer rate in force at `when`, if there is one. Where both would apply, the dearer one does; they never add up. */
export function timeRateAt(pricing: Pricing, when: Date): TimeRate | null {
  const lagos = new Date(when.getTime() + LAGOS_OFFSET);
  const minute = lagos.getUTCHours() * 60 + lagos.getUTCMinutes();
  const weekday = lagos.getUTCDay() >= 1 && lagos.getUTCDay() <= 5;
  const { rush, night } = pricing;
  const rates: TimeRate[] = [];
  if (rush.on && rush.percent > 0 && weekday && (within(minute, rush.morning) || within(minute, rush.evening))) {
    rates.push({ id: 'RUSH', label: 'Rush-hour rate', percent: rush.percent });
  }
  if (night.on && night.percent > 0 && within(minute, night.hours)) {
    rates.push({ id: 'NIGHT', label: 'Night rate', percent: night.percent });
  }
  return rates.sort((a, b) => b.percent - a.percent)[0] ?? null;
}

// To the kobo first, so that 1724.9999999 (how a computer holds 1725) rounds as 1725 does.
const toFifty = (n: number) => Math.round(Math.round(n * 100) / 100 / 50) * 50;

/** `weightKg`: what the customer said the package weighs. Older apps do not ask, and pay nothing for it. */
export function priceOf(pricing: Pricing, vehicle: Vehicle, distanceKm: number, when: Date, weightKg?: number | null): Price {
  const { base, perKm, min, freeKg, perKg } = pricing.vehicles[vehicle];
  const trip = Math.max(min, base + distanceKm * perKm);
  const load = Math.max(0, (weightKg ?? 0) - freeKg) * perKg;
  const timeRate = timeRateAt(pricing, when);
  const weightFee = toFifty(load);
  // The two parts are rounded one by one, so the lines on the customer's price page add up.
  const normalFee = toFifty(trip) + weightFee;
  const totalFee = timeRate ? Math.max(normalFee, toFifty(((trip + load) * (100 + timeRate.percent)) / 100)) : normalFee;
  return {
    baseFee: base,
    perKmFee: perKm,
    surgeMultiplier: timeRate ? (100 + timeRate.percent) / 100 : 1,
    weightFee,
    normalFee,
    extraFee: totalFee - normalFee,
    timeRate,
    totalFee,
  };
}

const kg = (n: number) => `${n.toLocaleString('en-NG')} kg`;

/** Why this vehicle cannot take this package, in words for the customer. Null when it can. */
export function tooHeavy(pricing: Pricing, vehicle: Vehicle, weightKg?: number | null): string | null {
  const most = pricing.vehicles[vehicle].maxKg;
  if (!weightKg || weightKg <= most) return null;
  const able = VEHICLES.find((v) => weightKg <= pricing.vehicles[v].maxKg);
  if (!able) {
    const biggest = Math.max(...VEHICLES.map((v) => pricing.vehicles[v].maxKg));
    return `We can carry up to ${kg(biggest)} in one delivery. Please send this as two or more smaller deliveries.`;
  }
  return `${VEHICLE_NAMES[vehicle]} can only carry up to ${kg(most)}. For ${kg(weightKg)}, please choose ${VEHICLE_NAMES[able]}.`;
}

// ─── The numbers as saved and as typed ──────────────────

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const inLimits = (v: unknown, [lo, hi]: readonly [number, number]): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
const isTime = (v: unknown): v is string => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);

/**
 * `given` laid over `current`. Anything missing keeps its current value; anything unusable is
 * reported through `bad` (which may throw, to refuse a save) and also keeps its current value.
 */
function overlay(current: Pricing, given: unknown, bad: (why: string) => void): Pricing {
  const out: Pricing = JSON.parse(JSON.stringify(current));
  if (!isObject(given)) {
    if (given !== undefined) bad('The prices could not be read.');
    return out;
  }

  const number = (from: Record<string, unknown>, key: keyof typeof PRICING_LIMITS, what: string, into: Record<string, any>) => {
    if (!(key in from)) return;
    const limits = PRICING_LIMITS[key];
    if (inLimits(from[key], limits)) into[key] = from[key];
    else bad(`${what} must be a number from ${limits[0].toLocaleString('en-NG')} to ${limits[1].toLocaleString('en-NG')}.`);
  };
  const hours = (from: unknown, what: string, into: Window) => {
    if (from === undefined) return;
    const start = isObject(from) ? from.start : null;
    const end = isObject(from) ? from.end : null;
    if (!isTime(start) || !isTime(end)) return bad(`${what}: give both times, for example 06:30 and 10:00.`);
    if (start === end) return bad(`${what}: the two times are the same.`);
    into.start = start;
    into.end = end;
  };

  if (isObject(given.vehicles)) {
    for (const v of VEHICLES) {
      const row = given.vehicles[v];
      if (!isObject(row)) continue;
      number(row, 'base', `${VEHICLE_NAMES[v]}: the starting price`, out.vehicles[v]);
      number(row, 'perKm', `${VEHICLE_NAMES[v]}: the price per km`, out.vehicles[v]);
      number(row, 'min', `${VEHICLE_NAMES[v]}: the lowest price`, out.vehicles[v]);
      number(row, 'maxKg', `${VEHICLE_NAMES[v]}: the most it can carry`, out.vehicles[v]);
      number(row, 'freeKg', `${VEHICLE_NAMES[v]}: the weight included in the price`, out.vehicles[v]);
      number(row, 'perKg', `${VEHICLE_NAMES[v]}: the price per extra kg`, out.vehicles[v]);
    }
  }
  if (isObject(given.rush)) {
    if (typeof given.rush.on === 'boolean') out.rush.on = given.rush.on;
    number(given.rush, 'percent', 'The rush-hour percentage', out.rush);
    hours(given.rush.morning, 'Morning rush hour', out.rush.morning);
    hours(given.rush.evening, 'Evening rush hour', out.rush.evening);
  }
  if (isObject(given.night)) {
    if (typeof given.night.on === 'boolean') out.night.on = given.night.on;
    number(given.night, 'percent', 'The night percentage', out.night);
    hours(given.night.hours, 'Night hours', out.night.hours);
  }
  return out;
}

/** The saved numbers. A damaged or missing one reads as its default: pricing never stops for it. */
export const readPricing = (saved: unknown): Pricing => overlay(defaultPricing(), saved, () => {});

/** What an admin typed, laid over the present numbers. Throws, in words for the admin, if any of it cannot be used. */
export const checkPricing = (typed: unknown, current: Pricing): Pricing =>
  overlay(current, typed, (why) => {
    throw new Error(why);
  });

// ─── Distance and time ──────────────────────────────────

/**
 * How long the delivery takes, in minutes: the drive, plus 10 minutes to reach the pickup. When the
 * map service did not say how long the drive is, 25 km/h by road, the usual pace across Lagos.
 */
export function estimateDeliveryTime(roadKm: number, driveMinutes?: number | null): number {
  return Math.ceil(driveMinutes ?? (roadKm / 25) * 60) + 10;
}

/** The straight line between two points, in km. */
export function haversineDistance(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371; // Earth's radius in km
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}
