import { Router, Request, Response } from 'express';
import { AppError } from '../lib/errors';
import { asyncHandler } from '../lib/asyncHandler';
import { authenticate } from '../middleware/auth';
import { haversineDistance } from '../lib/pricing';

/**
 * Address search + reverse lookup for the delivery flow.
 *
 * Two sources, merged: Photon (OpenStreetMap) is accurate for named places in
 * Lagos — malls, markets, hotels, bus stops — and Mapbox is better for street
 * addresses. Neither is reliable alone, so the app always shows the pin on a
 * map for the customer to confirm. Proxied here so providers can be swapped
 * (or cached) without an app release.
 */
const router = Router();
router.use(authenticate);

// Set MAPBOX_TOKEN on the server (the app's public pk token is fine). Without
// it, street-address lookups are skipped and only OpenStreetMap is used.
const MAPBOX_TOKEN = process.env.MAPBOX_TOKEN || '';

// Greater Lagos (Lagos State plus the Ogun border towns riders actually reach).
const LAGOS_BBOX = { minLng: 2.7, minLat: 6.2, maxLng: 4.4, maxLat: 6.95 };
const LAGOS_CENTER = { lat: 6.5244, lng: 3.3792 };
const BBOX = `${LAGOS_BBOX.minLng},${LAGOS_BBOX.minLat},${LAGOS_BBOX.maxLng},${LAGOS_BBOX.maxLat}`;

export type Place = { id: string; name: string; address: string; lat: number; lng: number; kind: 'place' | 'address' | 'area' };

// ── tiny TTL cache (per process) ──
const cache = new Map<string, { at: number; value: unknown }>();
const TTL_MS = 6 * 60 * 60 * 1000;
function cached<T>(key: string): T | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > TTL_MS) { cache.delete(key); return undefined; }
  return hit.value as T;
}
function remember(key: string, value: unknown) {
  if (cache.size > 2000) cache.delete(cache.keys().next().value as string);
  cache.set(key, { at: Date.now(), value });
}

async function getJson(url: string, timeoutMs = 3500): Promise<any | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'TunnelExpress/1.0 (tunnelexpressng.com)' } });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

const uniq = (parts: Array<string | undefined | null>) => {
  const out: string[] = [];
  for (const p of parts) {
    const v = (p || '').trim();
    if (v && !out.some((o) => o.toLowerCase() === v.toLowerCase())) out.push(v);
  }
  return out;
};

function fromPhoton(f: any): Place | null {
  const p = f?.properties || {};
  const [lng, lat] = f?.geometry?.coordinates || [];
  if (typeof lat !== 'number' || typeof lng !== 'number') return null;
  if (p.countrycode && p.countrycode !== 'NG') return null;
  const street = uniq([[p.housenumber, p.street].filter(Boolean).join(' ')])[0];
  const name = (p.name || street || '').trim();
  if (!name) return null;
  // Photon's `type` is the reliable signal: 'house' is a single spot (shop, bus
  // stop, numbered building), 'street' is a road, the rest are areas — except
  // named plots such as malls, which arrive as type 'locality' (landuse=retail).
  const isStreet = p.type === 'street';
  const isArea = p.type !== 'house' && !isStreet
    && (p.osm_key === 'place' || p.osm_key === 'boundary' || ['city', 'district', 'county', 'state', 'country'].includes(p.type));
  const address = uniq([p.name ? street : undefined, p.district || p.locality, p.city, p.state]).filter((x) => x.toLowerCase() !== name.toLowerCase()).join(', ');
  return { id: `p:${p.osm_type || ''}${p.osm_id || `${lat},${lng}`}`, name, address, lat, lng, kind: isArea ? 'area' : p.name && !isStreet ? 'place' : 'address' };
}

function fromMapbox(f: any): Place | null {
  const [lng, lat] = f?.center || [];
  if (typeof lat !== 'number' || typeof lng !== 'number') return null;
  const type: string = f?.place_type?.[0] || '';
  if (type === 'postcode' || type === 'country' || type === 'region') return null;
  const name = type === 'address' ? [f.address, f.text].filter(Boolean).join(' ') : f.text;
  if (!name) return null;
  const ctx: any[] = f.context || [];
  const pick = (prefix: string) => ctx.find((c) => String(c.id).startsWith(prefix))?.text;
  const address = uniq([pick('neighborhood'), pick('locality'), pick('place'), pick('region')]).filter((x) => x.toLowerCase() !== name.toLowerCase()).join(', ');
  return { id: `m:${f.id}`, name, address, lat, lng, kind: type === 'address' ? 'address' : type === 'poi' ? 'place' : 'area' };
}

const STOP = new Set(['lagos', 'nigeria', 'state', 'the', 'of', 'at', 'in', 'near']);
const words = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
/** Share of query tokens that start some word of the candidate (prefix, for type-ahead). */
function overlap(tokens: string[], candidate: string[]): number {
  if (!tokens.length) return 1;
  return tokens.filter((t) => candidate.some((w) => w.startsWith(t))).length / tokens.length;
}

const inLagos = (p: { lat: number; lng: number }) =>
  p.lat >= LAGOS_BBOX.minLat && p.lat <= LAGOS_BBOX.maxLat && p.lng >= LAGOS_BBOX.minLng && p.lng <= LAGOS_BBOX.maxLng;

// ─── SEARCH ─────────────────────────────────────────────
router.get(
  '/search',
  asyncHandler(async (req: Request, res: Response) => {
    const q = String(req.query.q || '').trim().slice(0, 120);
    if (q.length < 3) return res.json({ success: true, data: [] });
    const key = `s:${q.toLowerCase()}`;
    const hit = cached<Place[]>(key);
    if (hit) return res.json({ success: true, data: hit });

    const enc = encodeURIComponent(q);
    const [photon, mapbox] = await Promise.all([
      getJson(`https://photon.komoot.io/api/?q=${enc}&lat=${LAGOS_CENTER.lat}&lon=${LAGOS_CENTER.lng}&limit=6&bbox=${BBOX}`),
      !MAPBOX_TOKEN ? null : getJson(`https://api.mapbox.com/geocoding/v5/mapbox.places/${enc}.json?access_token=${MAPBOX_TOKEN}&country=ng&bbox=${BBOX}&proximity=${LAGOS_CENTER.lng},${LAGOS_CENTER.lat}&limit=5&autocomplete=true&types=address,poi,neighborhood,locality,place`),
    ]);

    const places = [
      ...((photon?.features || []) as any[]).map(fromPhoton),
      ...((mapbox?.features || []) as any[]).map(fromMapbox),
    ].filter((p): p is Place => !!p && inLagos(p));

    // Rank by how much of what was typed appears in the result (name first),
    // then places > addresses > areas. Fuzzy provider matches that share
    // little with the query are dropped.
    const tokens = words(q).filter((t) => !STOP.has(t));
    const scored = places.map((p) => ({ p, name: overlap(tokens, words(p.name)), all: overlap(tokens, words(`${p.name} ${p.address}`)) }));
    const rank = { place: 0, address: 1, area: 2 } as const;
    scored.sort((a, b) => b.name - a.name || b.all - a.all || rank[a.p.kind] - rank[b.p.kind]);
    const relevant = scored.filter((x) => x.all >= 0.6);
    const out: Place[] = [];
    for (const { p } of relevant.length ? relevant : scored.slice(0, 3)) {
      const near = p.kind === 'area' ? 5 : 0.4;
      const dup = out.some((o) => o.name.toLowerCase() === p.name.toLowerCase() && haversineDistance(o.lat, o.lng, p.lat, p.lng) < near);
      if (!dup) out.push(p);
      if (out.length >= 6) break;
    }
    // Both providers failing shouldn't be cached as "no results".
    if (photon || mapbox) remember(key, out);
    res.json({ success: true, data: out });
  })
);

// ─── REVERSE (what is at this pin?) ─────────────────────
router.get(
  '/reverse',
  asyncHandler(async (req: Request, res: Response) => {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      throw new AppError('lat and lng are required', 400);
    }
    // ~11 m grid: neighbouring pan positions share a cache entry.
    const key = `r:${lat.toFixed(4)},${lng.toFixed(4)}`;
    const hit = cached<object>(key);
    if (hit) return res.json({ success: true, data: hit });

    const [mapbox, photon] = await Promise.all([
      !MAPBOX_TOKEN ? null : getJson(`https://api.mapbox.com/geocoding/v5/mapbox.places/${lng},${lat}.json?access_token=${MAPBOX_TOKEN}&limit=1&types=address,neighborhood,locality,place`),
      getJson(`https://photon.komoot.io/reverse?lat=${lat}&lon=${lng}&limit=8&radius=0.4`),
    ]);

    // Nearest first, so "the street" and "the landmark" are the closest ones.
    const near = ((photon?.features || []) as any[])
      .map((f) => ({ f, place: fromPhoton(f) }))
      .filter((x): x is { f: any; place: Place } => !!x.place)
      .map((x) => ({ ...x, km: haversineDistance(lat, lng, x.place.lat, x.place.lng) }))
      .sort((a, b) => a.km - b.km);

    // The street this pin is on. OpenStreetMap first: it names the street and
    // the district correctly in Lagos. Mapbox is the fallback — its reverse
    // lookups here return guessed house numbers, often on a neighbouring street.
    const mapboxStreet = fromMapbox(mapbox?.features?.[0]);
    let address = '';
    let streetName = '';
    const onStreet = near.find((x) => x.km < 0.25 && (x.f.properties.type === 'street' || x.f.properties.street));
    if (onStreet) {
      const p = onStreet.f.properties;
      streetName = p.type === 'street' ? p.name : p.street;
      address = uniq([streetName, p.district || p.locality, p.city]).join(', ');
    } else if (mapboxStreet?.kind === 'address') {
      streetName = mapboxStreet.name;
      address = uniq([mapboxStreet.name, ...mapboxStreet.address.split(', ').slice(0, 2)]).join(', ');
    }
    // Nearest named place within ~300 m makes a useful landmark.
    const landmarkPlace = near.find((x) => x.place.kind === 'place' && x.km < 0.3
      && x.place.name.toLowerCase() !== streetName.toLowerCase() && !/\btest\b/i.test(x.place.name))?.place;
    if (!address) {
      address = landmarkPlace
        ? uniq([`Near ${landmarkPlace.name}`, ...landmarkPlace.address.split(', ').slice(-2)]).join(', ')
        : mapboxStreet ? uniq([mapboxStreet.name, ...mapboxStreet.address.split(', ').slice(0, 1)]).join(', ') : '';
    }
    const data = {
      lat,
      lng,
      address,
      landmark: landmarkPlace?.name || '',
      inServiceArea: inLagos({ lat, lng }),
    };
    if (mapbox || photon) remember(key, data);
    res.json({ success: true, data });
  })
);

export default router;
