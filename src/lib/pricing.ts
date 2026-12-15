/**
 * What a delivery costs.
 *
 *   price = the vehicle's starting price + its price per km, and never less than its minimum,
 *           then dearer by a percentage at rush hour or at night, rounded to the nearest ₦50.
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

export type VehiclePrice = { base: number; perKm: number; min: number };
/** A stretch of the day, "HH:MM" to "HH:MM"; it may run past midnight (21:00 to 06:00). */
export type Window = { start: string; end: string };

export type Pricing = {
  vehicles: Record<Vehicle, VehiclePrice>;
  /** Monday to Friday only. */
  rush: { on: boolean; percent: number; morning: Window; evening: Window };
  /** Every night. */
  night: { on: boolean; percent: number; hours: Window };
};

export const defaultPricing = (): Pricing => ({
  vehicles: {
    BIKE: { base: 1000, perKm: 140, min: 1500 },
    TRICYCLE: { base: 1200, perKm: 180, min: 2000 },
    CAR: { base: 1500, perKm: 250, min: 2500 },
    VAN: { base: 7000, perKm: 600, min: 10000 },
    TRUCK: { base: 20000, perKm: 1000, min: 25000 },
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
  /** What the same trip costs at ordinary hours. */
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

export function priceOf(pricing: Pricing, vehicle: Vehicle, distanceKm: number, when: Date): Price {
  const { base, perKm, min } = pricing.vehicles[vehicle];
  const plain = Math.max(min, base + distanceKm * perKm);
  const timeRate = timeRateAt(pricing, when);
  const normalFee = toFifty(plain);
  const totalFee = timeRate ? toFifty((plain * (100 + timeRate.percent)) / 100) : normalFee;
  return {
    baseFee: base,
    perKmFee: perKm,
    surgeMultiplier: timeRate ? (100 + timeRate.percent) / 100 : 1,
    normalFee,
    extraFee: totalFee - normalFee,
    timeRate,
    totalFee,
  };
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
