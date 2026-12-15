import { haversineDistance } from './pricing';

/**
 * How far a trip is by road, from Mapbox (the same key the address search uses, MAPBOX_TOKEN).
 *
 * When Mapbox cannot say (no key, no answer in time, a pin nowhere near a road), the straight line
 * times 1.4 is used: across 16 ordinary Lagos trips the road was 1.4 times the straight line. An
 * order is never held up because the map service is down.
 */

const MAPBOX_TOKEN = process.env.MAPBOX_TOKEN || '';
const WAIT_MS = 4000;
/** Road length over straight line, when it has to be guessed. */
export const ROAD_FACTOR = 1.4;
/** A pin further than this from any road (the lagoon, a wrong tap) cannot be measured from that road. */
const OFF_ROAD_METRES = 1500;

export type Point = { lat: number; lng: number };
export type Trip = {
  km: number;
  /** The drive in ordinary traffic. Null when the distance is a guess. */
  driveMinutes: number | null;
  from: 'road' | 'estimate';
};

// Roads do not move: the same trip (to about 10 metres) is asked for once a day.
const known = new Map<string, { at: number; trip: Trip }>();
const KEEP_MS = 24 * 60 * 60 * 1000;
const at4 = (p: Point) => `${p.lng.toFixed(4)},${p.lat.toFixed(4)}`;

let lastAnswer: boolean | null = null;
/** For the health page: 'off' without a key, 'failing' when the last question went unanswered. */
export const roadDistanceState = (): 'on' | 'off' | 'failing' => (!MAPBOX_TOKEN ? 'off' : lastAnswer === false ? 'failing' : 'on');

/** Asks for one well-known trip (Ikeja City Mall to the Lekki toll gate): are distances really measured by road just now? */
export const roadsAnswer = async (): Promise<boolean> =>
  (await roadTrip({ lat: 6.6137, lng: 3.3579 }, { lat: 6.4333, lng: 3.4483 })).from === 'road';

async function askMapbox(a: Point, b: Point): Promise<Trip | null> {
  if (!MAPBOX_TOKEN) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), WAIT_MS);
  try {
    // `driving`, not `driving-traffic`: the route, and so the price, must not change with the traffic
    // of the minute. Dearer hours are charged openly instead.
    const res = await fetch(
      `https://api.mapbox.com/directions/v5/mapbox/driving/${at4(a)};${at4(b)}?overview=false&exclude=ferry&access_token=${MAPBOX_TOKEN}`,
      { signal: ctrl.signal },
    );
    const json: any = await res.json().catch(() => null);
    // "NoRoute" and "NoSegment" are answers too: the service works, these two points do not join up.
    lastAnswer = res.ok || ['NoRoute', 'NoSegment'].includes(json?.code);
    const route = res.ok ? json?.routes?.[0] : null;
    if (!route || !Number.isFinite(route.distance)) return null;
    if ((json.waypoints ?? []).some((w: any) => w?.distance > OFF_ROAD_METRES)) return null;
    return { km: route.distance / 1000, driveMinutes: Number.isFinite(route.duration) ? route.duration / 60 : null, from: 'road' };
  } catch {
    lastAnswer = false;
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function roadTrip(a: Point, b: Point): Promise<Trip> {
  const key = `${at4(a)};${at4(b)}`;
  const hit = known.get(key);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.trip;

  const straight = haversineDistance(a.lat, a.lng, b.lat, b.lng);
  const road = await askMapbox(a, b);
  if (!road) return { km: straight * ROAD_FACTOR, driveMinutes: null, from: 'estimate' };

  // Both pins are moved to the nearest road first, which can make a very short trip come out shorter
  // than the straight line.
  const trip: Trip = { ...road, km: Math.max(road.km, straight) };
  if (known.size > 5000) known.delete(known.keys().next().value as string);
  known.set(key, { at: Date.now(), trip });
  return trip;
}
