import { config } from '../../config';
import type { LoadedImage, Slot } from './images';

/**
 * Reads the rider's photos with Google Cloud Vision: the text printed on each
 * document, the faces in the selfie, and what the vehicle photo shows. It only
 * reports what is in the photos; the comparing with what the rider typed is
 * done in code (report.ts).
 *
 * Each feature used on a photo is one billable unit; Google gives the first
 * 1,000 units a month free. A rider uses 4 to 7.
 */

type Feature = 'DOCUMENT_TEXT_DETECTION' | 'TEXT_DETECTION' | 'FACE_DETECTION' | 'LABEL_DETECTION';

const FEATURES: Record<Slot, Feature[]> = {
  idFront: ['DOCUMENT_TEXT_DETECTION'],
  idBack: ['DOCUMENT_TEXT_DETECTION'],
  permit: ['DOCUMENT_TEXT_DETECTION'],
  // Text tells a real selfie from a photo of an ID card, which also has a face on it.
  selfie: ['FACE_DETECTION', 'TEXT_DETECTION'],
  vehicle: ['TEXT_DETECTION', 'LABEL_DETECTION'],
};

export type VehicleKind = 'motorcycle' | 'tricycle' | 'car' | 'van' | 'truck' | 'bicycle';

const VEHICLE_LABELS: [RegExp, VehicleKind][] = [
  [/motorcycl|motorbike|scooter|moped/, 'motorcycle'],
  [/rickshaw|tricycle|three-wheeler/, 'tricycle'],
  [/\bvan\b|minivan|minibus/, 'van'],
  [/truck|lorry/, 'truck'],
  [/bicycle/, 'bicycle'],
  [/\bcar\b|sedan|hatchback|sport utility|\bsuv\b/, 'car'],
];
const ANY_VEHICLE = /vehicle|wheel|tire|automotive|transport/;

export interface Reading {
  /** The text printed in each photo that was read ("" when there is none). */
  text: Partial<Record<Slot, string>>;
  /** Photos Google could not process. */
  failed: Slot[];
  selfie: { faces: number; blurred: boolean; dark: boolean } | null;
  vehicle: { kinds: VehicleKind[]; anyVehicle: boolean } | null;
}

export interface ReaderResult {
  reading: Reading | null;
  /** Why there is no reading, for the reviewer. */
  note?: string;
  /** Billable units used. */
  units?: number;
}

export const readerConnected = () => Boolean(config.googleVision.apiKey);

const LIKELY = new Set(['LIKELY', 'VERY_LIKELY']);

interface VisionResponse {
  error?: { code?: number; message?: string };
  fullTextAnnotation?: { text?: string };
  faceAnnotations?: { blurredLikelihood?: string; underExposedLikelihood?: string }[];
  labelAnnotations?: { description?: string; score?: number }[];
}

class VisionError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** One photo, one request: keeps each request small and lets one bad photo fail on its own. */
async function annotate(data: string, features: Feature[]): Promise<VisionResponse> {
  const res = await fetch('https://vision.googleapis.com/v1/images:annotate', {
    method: 'POST',
    // The key travels in a header, never in the address, so it cannot end up in a log.
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': config.googleVision.apiKey },
    body: JSON.stringify({ requests: [{ image: { content: data }, features: features.map((type) => ({ type })), imageContext: { languageHints: ['en'] } }] }),
    signal: AbortSignal.timeout(45_000),
  });
  const body = (await res.json().catch(() => ({}))) as { error?: { message?: string }; responses?: VisionResponse[] };
  if (!res.ok) throw new VisionError(res.status, body.error?.message ?? '');
  return body.responses?.[0] ?? {};
}

/** Google's refusal in words the admin can act on. */
function explain(err: unknown): string {
  if (!(err instanceof VisionError)) return 'Google Vision could not be reached. Check again in a moment.';
  const m = err.message.toLowerCase();
  if (m.includes('billing')) return 'Google Vision needs billing switched on for the Google Cloud project (it stays free for the first 1,000 photos a month).';
  if (m.includes('has not been used') || m.includes('is disabled') || m.includes('not enabled')) return 'Cloud Vision is not switched on in the Google Cloud project yet. Enable "Cloud Vision API" there.';
  if (m.includes('api key not valid') || m.includes('api_key_invalid')) return 'Google rejected the key. Check GOOGLE_VISION_API_KEY on the server.';
  if (m.includes('blocked') || m.includes('referer') || m.includes('ip address')) return 'This Google key is restricted and is not allowed to use Cloud Vision. Allow "Cloud Vision API" on the key.';
  if (err.status === 429 || m.includes('quota') || m.includes('exhausted')) return "Google Vision's limit was reached. Check again later.";
  // Google's catch-all refusal: it does not say which setting is wrong.
  if (err.status === 403) return 'Google refused this key for Cloud Vision. In the Google Cloud project the key was created in: enable "Cloud Vision API", switch billing on, and make sure the key\'s API restrictions allow Cloud Vision API.';
  return `Google Vision refused the request (error ${err.status}). Check again in a moment.`;
}

/** Google's own wording, with project numbers masked, for the connection test. */
const googleSays = (err: unknown) => (err instanceof VisionError && err.message ? err.message.replace(/\d{6,}/g, '######').slice(0, 300) : undefined);

export async function readDocuments(images: LoadedImage[]): Promise<ReaderResult> {
  if (!readerConnected()) return { reading: null, note: 'Google Vision is not connected yet.' };
  const ready = images.filter((i) => i.forReader);
  if (!ready.some((i) => i.slot === 'idFront')) return { reading: null, note: 'The ID photo could not be opened, so the photos were not read.' };

  const results = await Promise.allSettled(ready.map((i) => annotate(i.forReader!.data, FEATURES[i.slot])));

  // Nothing came back at all: report why instead of a report full of gaps.
  const refused = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (refused && results.every((r) => r.status === 'rejected')) {
    console.error('[document-check] Google Vision failed:', refused.reason instanceof VisionError ? `${refused.reason.status} ${refused.reason.message.slice(0, 200)}` : 'network error');
    return { reading: null, note: explain(refused.reason) };
  }

  const reading: Reading = { text: {}, failed: [], selfie: null, vehicle: null };
  let units = 0;
  results.forEach((result, n) => {
    const slot = ready[n].slot;
    if (result.status === 'rejected' || result.value.error) {
      reading.failed.push(slot);
      return;
    }
    const r = result.value;
    units += FEATURES[slot].length;
    reading.text[slot] = r.fullTextAnnotation?.text?.trim() ?? '';
    if (slot === 'selfie') {
      const faces = r.faceAnnotations ?? [];
      reading.selfie = {
        faces: faces.length,
        blurred: faces.some((f) => LIKELY.has(f.blurredLikelihood ?? '')),
        dark: faces.some((f) => LIKELY.has(f.underExposedLikelihood ?? '')),
      };
    }
    if (slot === 'vehicle') {
      const labels = (r.labelAnnotations ?? []).filter((l) => (l.score ?? 0) >= 0.6).map((l) => (l.description ?? '').toLowerCase());
      const kinds = VEHICLE_LABELS.filter(([pattern]) => labels.some((l) => pattern.test(l))).map(([, kind]) => kind);
      reading.vehicle = { kinds: [...new Set(kinds)], anyVehicle: kinds.length > 0 || labels.some((l) => ANY_VEHICLE.test(l)) };
    }
  });
  return { reading, units };
}

// A tiny blank image, for testing that the key works without sending anyone's photo.
const BLANK_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAS0lEQVR42u3PMQ0AAAwDoPo33UrYvQQckD4XAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAYHLAMpT0sIcNbcEAAAAAElFTkSuQmCC';

/** Sends one blank image to Google Vision and reports whether it was accepted (uses one unit). */
export async function testReader(): Promise<{ ok: boolean; note?: string; google?: string }> {
  if (!readerConnected()) return { ok: false, note: 'GOOGLE_VISION_API_KEY is not set on the server.' };
  try {
    const r = await annotate(BLANK_PNG, ['TEXT_DETECTION']);
    return r.error ? { ok: false, note: r.error.message?.slice(0, 300) } : { ok: true };
  } catch (err) {
    return { ok: false, note: explain(err), google: googleSays(err) };
  }
}
