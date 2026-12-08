/**
 * Finding places for the delivery flow: what the customer typed -> points on the map, and a point
 * on the map -> a name for it.
 *
 * Sources: Photon (OpenStreetMap) always; Mapbox as well when MAPBOX_TOKEN is set on the server.
 * OpenStreetMap knows Lagos streets, estates, areas and many named buildings, but no house numbers
 * and not every landmark. So a search never just gives up:
 *
 *   1. the whole text, tidied ("Str" -> "Street", "VI" -> "Victoria Island", "Lagos" dropped);
 *   2. if nothing matches all of it: find the AREA named in it ("Shoprite Sangotedo" -> Sangotedo)
 *      and look for the rest near there;
 *   3. failing that, the area itself, marked `match: 'area'` so the app can say the pin is only
 *      roughly placed.
 *
 * The app always shows the result on a map for the customer to confirm or move. Phones add their
 * own lookup on top of this (the app's deviceGeocoder); this is the part every device shares.
 */
import { haversineDistance } from './pricing';

// Set MAPBOX_TOKEN on the server (the app's public pk token is fine). Without it only
// OpenStreetMap is used.
const MAPBOX_TOKEN = process.env.MAPBOX_TOKEN || '';

// Greater Lagos (Lagos State plus the Ogun border towns riders actually reach).
const LAGOS_BBOX = { minLng: 2.7, minLat: 6.2, maxLng: 4.4, maxLat: 6.95 };
const LAGOS_CENTER = { lat: 6.5244, lng: 3.3792 };
const BBOX = `${LAGOS_BBOX.minLng},${LAGOS_BBOX.minLat},${LAGOS_BBOX.maxLng},${LAGOS_BBOX.maxLat}`;

export type PlaceKind = 'place' | 'address' | 'area';
/**
 * How well a result answers what was typed:
 *  - 'full': every meaningful word typed is in it
 *  - 'part': only some of them are
 *  - 'area': it is just the area the text mentions (the exact place was not found)
 */
export type PlaceMatch = 'full' | 'part' | 'area';
export type Place = { id: string; name: string; address: string; lat: number; lng: number; kind: PlaceKind; match?: PlaceMatch };

export type PointDescription = {
  lat: number;
  lng: number;
  /** What to call this spot. Empty only when nothing at all is known around it. */
  address: string;
  landmark: string;
  /** True when `address` is the street the point is on; false when it is only "near …" or an area name. */
  exact: boolean;
  inServiceArea: boolean;
};

export const inLagos = (p: { lat: number; lng: number }) =>
  p.lat >= LAGOS_BBOX.minLat && p.lat <= LAGOS_BBOX.maxLat && p.lng >= LAGOS_BBOX.minLng && p.lng <= LAGOS_BBOX.maxLng;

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
  if (cache.size > 3000) cache.delete(cache.keys().next().value as string);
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
  // Not somewhere a parcel goes: drains, landfills, power lines and the like.
  if (p.osm_key === 'waterway' || p.osm_key === 'power' || p.osm_value === 'landfill' || p.osm_value === 'traffic_signals' || p.osm_value === 'motorway_junction') return null;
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

// ─── Reading what was typed ─────────────────────────────

/** Short forms people type, written out the way the map data spells them. Applied word by word. */
const WRITTEN_OUT: Record<string, string> = {
  str: 'street', rd: 'road', ave: 'avenue', av: 'avenue', cl: 'close', cres: 'crescent', cresc: 'crescent',
  est: 'estate', ext: 'extension', expy: 'expressway', exp: 'expressway', express: 'expressway', hwy: 'highway',
  busstop: 'bus stop', 'b/stop': 'bus stop', 'b/s': 'bus stop', 'u/bridge': 'under bridge', rdabout: 'roundabout',
  'r/about': 'roundabout', jct: 'junction', jnc: 'junction', mkt: 'market', vi: 'victoria island', 'v.i': 'victoria island',
  'v/i': 'victoria island',
};
/** "St" and "Dr" mean Street and Drive only after a name ("Olufemi St"), not before one ("St Agnes", "Dr Bola"). */
const AFTER_A_NAME: Record<string, string> = { st: 'street', dr: 'drive', ln: 'lane', cr: 'crescent' };
/** Words that say where something is in relation to the place named ("opposite Mr Biggs"): dropped, the place meant is what follows. */
const POINTERS = new Set(['opposite', 'opp', 'beside', 'behind', 'near', 'off', 'by', 'after', 'before', 'around', 'along']);
/** Trailing words that only say "this is in Lagos": the search is limited to Lagos already. */
const WHERE_WE_ARE = new Set(['lagos', 'nigeria', 'state', 'lagos.', 'nigeria.']);

/** The text as it is sent to the map services. */
export function tidyQuery(text: string): string {
  // "Plot 5", "Block 12", "Flat 3B", "No 7": detail inside a street or building that no map has.
  const plain = text.replace(/\b(plot|block|blk|flat|house|hse|no|shop|suite|room|floor|apartment|apt)\.?\s*\d+[a-z]?\b/gi, ' ');
  const raw = plain.replace(/[,;]+/g, ' ').replace(/\s+/g, ' ').trim().split(' ');
  const out: string[] = [];
  raw.forEach((word, i) => {
    const key = word.toLowerCase().replace(/\.$/, '');
    if (!key) return;
    const prev = out[out.length - 1];
    if (AFTER_A_NAME[key] && i > 0 && prev && /^[a-z'’-]+$/i.test(prev)) { out.push(AFTER_A_NAME[key]); return; }
    if (WRITTEN_OUT[key]) { out.push(WRITTEN_OUT[key]); return; }
    if (POINTERS.has(key)) return;
    out.push(word.replace(/\.$/, ''));
  });
  while (out.length > 1 && WHERE_WE_ARE.has(out[out.length - 1].toLowerCase())) out.pop();
  return out.join(' ');
}

const ROMAN: Record<string, string> = { i: '1', ii: '2', iii: '3', iv: '4', v: '5', vi: '6' };
/** Words of a text, lower-cased; numbers kept whole; "Phase II" reads the same as "Phase 2". */
export function wordsOf(text: string): string[] {
  const all = text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const out: string[] = [];
  all.forEach((w, i) => {
    if (ROMAN[w] && i > 0 && !/^\d+$/.test(all[i - 1])) { out.push(ROMAN[w]); return; }
    if (w.length >= 2 || /^\d+$/.test(w)) out.push(w);
  });
  return out;
}

const SKIPPED = new Set(['lagos', 'nigeria', 'state', 'the', 'of', 'at', 'in', 'near', 'opposite', 'beside', 'behind', 'off', 'by', 'and']);
/** What kind of road it is. People often give the wrong one ("Allen Road" for Allen Avenue). */
const ROAD_KINDS = new Set(['street', 'road', 'avenue', 'close', 'crescent', 'drive', 'way', 'lane', 'extension']);
/** Words that name a kind of place, not a particular one: never enough alone to say which place is meant. */
const KINDS = new Set([...ROAD_KINDS, 'bus', 'stop', 'junction', 'roundabout', 'under', 'bridge', 'estate', 'phase', 'market', 'mall', 'plaza', 'gate', 'main', 'complex', 'expressway', 'highway', 'new', 'old', 'island', 'hotel', 'church', 'mosque', 'school', 'hospital', 'bank', 'filling', 'station', 'gra']);

/**
 * The words that have to be found for a result to count as what was typed. A leading number is a
 * house number ("12 Adeola Odeku Street"): the map data has none, so it is not asked for.
 */
export function wantedWords(text: string): string[] {
  const all = wordsOf(text).filter((w) => !SKIPPED.has(w));
  if (all.length > 1 && /^\d+[a-z]?$/.test(all[0])) all.shift();
  return all;
}

/** The words that say WHICH place: names, not kinds and not numbers. Falls back to all of them. */
function namingWords(wanted: string[]): string[] {
  const names = wanted.filter((w) => !KINDS.has(w) && !/^\d+$/.test(w));
  return names.length ? names : wanted;
}

/**
 * Is this typed word in the candidate? The last word typed may still be unfinished ("Ikeja ci"), so
 * it matches the start of a word. Earlier ones must be whole words, unless long enough that the
 * start is unmistakable ("Hotel" / Hotels): a short one like "St" must not match "Street".
 */
const found = (word: string, inWords: string[], unfinished = false) =>
  /^\d+$/.test(word)
    ? inWords.includes(word)
    : inWords.some((w) => w === word || ((unfinished || word.length >= 4) && w.startsWith(word)));

/** Share of the wanted words found in a candidate. */
export function share(wanted: string[], candidate: string[], lastWord?: string): number {
  if (!wanted.length) return 1;
  return wanted.filter((t) => found(t, candidate, t === lastWord)).length / wanted.length;
}

// ─── SEARCH ─────────────────────────────────────────────

async function photonSearch(q: string, near?: { lat: number; lng: number }, limit = 8): Promise<Place[] | null> {
  const at = near ?? LAGOS_CENTER;
  const bias = near ? '&location_bias_scale=0.1&zoom=14' : '';
  const json = await getJson(`https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&lat=${at.lat}&lon=${at.lng}&limit=${limit}&bbox=${BBOX}${bias}`);
  if (!json) return null;
  return ((json.features || []) as any[]).map(fromPhoton).filter((p): p is Place => !!p && inLagos(p));
}

async function mapboxSearch(q: string): Promise<Place[] | null> {
  if (!MAPBOX_TOKEN) return null;
  const json = await getJson(`https://api.mapbox.com/geocoding/v5/mapbox.places/${encodeURIComponent(q)}.json?access_token=${MAPBOX_TOKEN}&country=ng&bbox=${BBOX}&proximity=${LAGOS_CENTER.lng},${LAGOS_CENTER.lat}&limit=5&autocomplete=true&types=address,poi,neighborhood,locality,place`);
  if (!json) return null;
  return ((json.features || []) as any[]).map(fromMapbox).filter((p): p is Place => !!p && inLagos(p));
}

/**
 * Judge each candidate against what was typed and put the best first.
 *  - everything typed is in it                                   -> 'full'
 *  - only the kind of road differs ("Allen Road" / Allen Avenue)  -> 'full'
 *  - it is the area named, the rest was not found ("Ojota bus stop" / Ojota) -> 'area'
 *  - it has most of the words, or every name typed               -> 'part'
 *  - anything else (shares only words like "street" or "market")  -> left out
 * Ties keep the map service's own order, which puts well-known places first.
 */
export function judge(places: Place[], wanted: string[]): Place[] {
  const names = namingWords(wanted);
  const last = wanted[wanted.length - 1];
  const rows = places.map((p, index) => {
    const nameWords = wordsOf(p.name);
    const all = wordsOf(`${p.name} ${p.address}`);
    const strict = share(wanted, all, last);
    const core = share(names, all, last);
    const missing = wanted.filter((w) => !found(w, all, w === last));
    const onlyRoadKind = missing.length > 0 && missing.every((w) => ROAD_KINDS.has(w)) && p.kind === 'address';
    let match: PlaceMatch | null = null;
    if (strict >= 0.999 || (core >= 0.999 && onlyRoadKind)) match = 'full';
    else if (core >= 0.999 && p.kind === 'area' && missing.every((w) => KINDS.has(w) || /^\d+$/.test(w))) match = 'area';
    // Words in the name that were not typed: "Lekki Phase 1" should beat "Alluvia Marine (Lekki Phase 1)".
    const extra = nameWords.filter((w) => !wanted.some((t) => w.startsWith(t))).length;
    // Part of it: more than half the words, or every name typed, or a place whose whole name was
    // typed among other things ("opposite Mr Biggs, Allen Avenue" -> Allen Avenue).
    if (!match && core > 0 && (strict > 0.5 || core >= 0.999 || (strict >= 0.5 && extra === 0))) match = 'part';
    return { p, match, strict, inName: share(wanted, nameWords, last), extra, index };
  });
  const order: Record<PlaceMatch, number> = { full: 0, area: 1, part: 2 };
  return rows
    .filter((r): r is typeof r & { match: PlaceMatch } => r.match !== null)
    .sort((a, b) => order[a.match] - order[b.match] || b.strict - a.strict || b.inName - a.inName || a.extra - b.extra || a.index - b.index)
    .map((r) => ({ ...r.p, match: r.match }));
}

function dedupe(places: Place[], max: number): Place[] {
  const out: Place[] = [];
  for (const p of places) {
    const dup = out.some((o) => o.name.toLowerCase() === p.name.toLowerCase()
      && haversineDistance(o.lat, o.lng, p.lat, p.lng) < (p.kind === 'area' && o.kind === 'area' ? 5 : 0.4));
    if (!dup) out.push(p);
    if (out.length >= max) break;
  }
  return out;
}

/** The area a text names, looked for from its last word backwards ("23 Bode Thomas Surulere" -> Surulere). */
async function areaNamedIn(wanted: string[]): Promise<Place | null> {
  const words = namingWords(wanted).filter((w) => w.length >= 4).reverse().slice(0, 3);
  const lists = await Promise.all(words.map((word) => photonSearch(word, undefined, 4)));
  for (let i = 0; i < words.length; i++) {
    const area = lists[i]?.find((p) => p.kind === 'area' && wordsOf(p.name).some((w) => w.startsWith(words[i])));
    if (area) return area;
  }
  return null;
}

/**
 * Places matching what was typed, best first, at most `max`. `ok` is false when no map service
 * answered (so "nothing found" should not be remembered).
 */
export async function searchPlaces(text: string, max = 6): Promise<{ places: Place[]; ok: boolean }> {
  const q = tidyQuery(text).slice(0, 120);
  if (q.length < 3) return { places: [], ok: true };
  const key = `s2:${q.toLowerCase()}`;
  const hit = cached<Place[]>(key);
  if (hit) return { places: hit, ok: true };

  const wanted = wantedWords(q);
  const [photon, mapbox] = await Promise.all([photonSearch(q), mapboxSearch(q)]);
  const ok = !!(photon || mapbox);
  let out = judge([...(photon || []), ...(mapbox || [])], wanted);

  if (!out.some((p) => p.match === 'full')) {
    // Nothing has all of it. Find the area it names and look for the rest near there.
    const area = await areaNamedIn(wanted);
    if (area) {
      const areaWords = wordsOf(area.name);
      const rest = wanted.filter((w) => !areaWords.some((a) => a.startsWith(w) || w.startsWith(a)));
      const there = (p: Place) => haversineDistance(p.lat, p.lng, area.lat, area.lng) <= 6;
      let inArea: Place[] = [];
      // "bus stop", "phase 2", "under bridge" say nothing about which place: only names are looked for.
      if (rest.some((w) => !KINDS.has(w) && !/^\d+$/.test(w))) {
        const nearby = await photonSearch(rest.join(' '), { lat: area.lat, lng: area.lng }, 8);
        inArea = judge((nearby || []).filter(there), rest).filter((p) => p.match === 'full');
      }
      // Only what is in or beside the area named counts as "part of it"; a look-alike across town does not.
      const partThere = out.filter((p) => p.match === 'part' && there(p));
      const theArea: Place = { ...area, match: 'area' };
      out = [...inArea, ...out.filter((p) => p.match === 'area'), theArea, ...partThere];
    }
  }

  if (!out.length && wanted.length >= 3) {
    // Still nothing: a landmark nobody has mapped in front of a street that is ("opposite Mr Biggs,
    // Allen Avenue"). Try the last two words alone; what that finds is only part of what was typed.
    const tail = wanted.slice(-2);
    const hits = await photonSearch(tail.join(' '), undefined, 5);
    out = judge(hits || [], tail).filter((p) => p.match === 'full').map((p) => ({ ...p, match: 'part' as const }));
  }

  const places = dedupe(out, max);
  if (ok) remember(key, places);
  return { places, ok };
}

// ─── REVERSE (what is at this point?) ───────────────────

async function photonNear(lat: number, lng: number, radiusKm: number, limit: number) {
  const json = await getJson(`https://photon.komoot.io/reverse?lat=${lat}&lon=${lng}&limit=${limit}&radius=${radiusKm}`);
  if (!json) return null;
  return ((json.features || []) as any[])
    .map((f) => ({ f, place: fromPhoton(f) }))
    .filter((x): x is { f: any; place: Place } => !!x.place)
    .map((x) => ({ ...x, km: haversineDistance(lat, lng, x.place.lat, x.place.lng) }))
    .sort((a, b) => a.km - b.km);
}

export async function describePoint(lat: number, lng: number): Promise<{ data: PointDescription; ok: boolean }> {
  // ~11 m grid: neighbouring pan positions share a cache entry.
  const key = `r2:${lat.toFixed(4)},${lng.toFixed(4)}`;
  const hit = cached<PointDescription>(key);
  if (hit) return { data: hit, ok: true };

  const [mapbox, close] = await Promise.all([
    !MAPBOX_TOKEN ? null : getJson(`https://api.mapbox.com/geocoding/v5/mapbox.places/${lng},${lat}.json?access_token=${MAPBOX_TOKEN}&limit=1&types=address,neighborhood,locality,place`),
    photonNear(lat, lng, 0.4, 8),
  ]);
  const near = close || [];

  // The street this point is on. OpenStreetMap first: it names the street and
  // the district correctly in Lagos. Mapbox is the fallback — its reverse
  // lookups here return guessed house numbers, often on a neighbouring street.
  const mapboxStreet = fromMapbox(mapbox?.features?.[0]);
  let address = '';
  let streetName = '';
  let exact = false;
  const onStreet = near.find((x) => x.km < 0.25 && (x.f.properties.type === 'street' || x.f.properties.street));
  if (onStreet) {
    const p = onStreet.f.properties;
    streetName = p.type === 'street' ? p.name : p.street;
    address = uniq([streetName, p.district || p.locality, p.city]).join(', ');
    exact = true;
  } else if (mapboxStreet?.kind === 'address') {
    streetName = mapboxStreet.name;
    address = uniq([mapboxStreet.name, ...mapboxStreet.address.split(', ').slice(0, 2)]).join(', ');
    exact = true;
  }
  // Nearest named place within ~300 m makes a useful landmark.
  const landmarkPlace = near.find((x) => x.place.kind === 'place' && x.km < 0.3
    && x.place.name.toLowerCase() !== streetName.toLowerCase() && !/\btest\b/i.test(x.place.name))?.place;
  if (!address && landmarkPlace) {
    address = uniq([`Near ${landmarkPlace.name}`, ...landmarkPlace.address.split(', ').slice(-2)]).join(', ');
  }
  let wide: Awaited<ReturnType<typeof photonNear>> = null;
  if (!address) {
    // Nothing named within a few hundred metres (new estates, unmapped streets). Look wider, so the
    // spot still gets a name a person recognises: the nearest street or place, else the area.
    wide = await photonNear(lat, lng, 3, 12);
    const street = wide?.find((x) => x.f.properties.type === 'street' || x.f.properties.street);
    const anything = wide?.[0];
    if (street && street.km <= 1) {
      const p = street.f.properties;
      address = uniq([`Near ${p.type === 'street' ? p.name : p.street}`, p.district || p.locality, p.city]).join(', ');
    } else if (anything) {
      const p = anything.f.properties;
      const area = uniq([p.district || p.locality, p.city, p.county]).slice(0, 2).join(', ');
      address = anything.km <= 1 && anything.place.kind !== 'area' ? uniq([`Near ${anything.place.name}`, p.district || p.locality || p.city]).join(', ') : area || anything.place.name;
    } else if (mapboxStreet) {
      address = uniq([mapboxStreet.name, ...mapboxStreet.address.split(', ').slice(0, 1)]).join(', ');
    }
  }

  const data: PointDescription = { lat, lng, address, landmark: landmarkPlace?.name || '', exact, inServiceArea: inLagos({ lat, lng }) };
  const ok = !!(mapbox || close || wide);
  if (ok) remember(key, data);
  return { data, ok };
}
