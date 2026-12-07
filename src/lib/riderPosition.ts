import { haversineDistance } from './pricing';

/**
 * Where a rider is, as far as we really know.
 *
 * The rider's app reports its position while the rider is online or on a delivery (routes/riders.ts,
 * POST /riders/location). Everything that shows or uses a position goes through `positionOf`, so the
 * admin console, the ranking of riders for a new order and the customer's map all agree on one rule:
 * a position counts only while it is recent. An old one says where the rider once was, and showing
 * it as "2 km away" sends the wrong rider.
 */

/** How old a position may be and still be used to say how far a rider is from a pickup. */
export const DISTANCE_FRESH_FOR = 15 * 60_000;

/** How old a position may be and still be drawn on a live map. */
export const MAP_FRESH_FOR = 5 * 60_000;

/** A reading less sure than this (metres) is not kept: it could be a different part of town. */
export const WORST_ACCURACY_M = 2_000;

/** Reports closer together than this are dropped, so a faulty app cannot hammer the database. */
export const MIN_GAP_MS = 4_000;

/** The statuses in which a rider is carrying out a delivery. */
export const ON_DELIVERY = ['RIDER_ASSIGNED', 'PICKED_UP', 'IN_TRANSIT'] as const;

export function isOnDelivery(status: string): boolean {
  return (ON_DELIVERY as readonly string[]).includes(status);
}

type Positioned = { currentLat: number | null; currentLng: number | null; lastLocationAt: Date | null };

export type RiderPosition = { lat: number; lng: number; at: Date };

/** The rider's position if it was reported within `freshFor`, otherwise null. */
export function positionOf(rider: Positioned | null | undefined, freshFor: number, now = Date.now()): RiderPosition | null {
  if (!rider || rider.currentLat == null || rider.currentLng == null || rider.lastLocationAt == null) return null;
  const age = now - rider.lastLocationAt.getTime();
  // A time in the future means a wrong clock somewhere; do not trust the position either.
  if (age < 0 || age >= freshFor) return null;
  return { lat: rider.currentLat, lng: rider.currentLng, at: rider.lastLocationAt };
}

/** Straight-line distance in km, to one decimal place. */
export function kmBetween(from: { lat: number; lng: number }, toLat: number, toLng: number): number {
  return Math.round(haversineDistance(from.lat, from.lng, toLat, toLng) * 10) / 10;
}

/** True for a pair of numbers that can be a real place on Earth. (0, 0) is what a phone sends when it has no fix. */
export function isRealPlace(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) && Number.isFinite(lng) &&
    lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180 &&
    !(lat === 0 && lng === 0)
  );
}
