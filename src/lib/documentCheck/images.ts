import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { config } from '../../config';

/** The photos a rider sends with their verification. */
export type Slot = 'idFront' | 'idBack' | 'selfie' | 'permit' | 'vehicle';

export const SLOT_NAMES: Record<Slot, string> = {
  idFront: 'ID (front)',
  idBack: 'ID (back)',
  selfie: 'Selfie',
  permit: 'Permit',
  vehicle: 'Vehicle photo',
};

type MediaType = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';

export interface LoadedImage {
  slot: Slot;
  /** Why the photo could not be used, in words the reviewer can act on. */
  problem?: 'missing' | 'not_ours' | 'not_an_image';
  /** SHA-256 of the file as uploaded: the same file always gives the same value. */
  fingerprint?: string;
  /** A copy small enough to send to the reader. Absent when the file is too large to send. */
  forReader?: { mediaType: MediaType; data: string };
}

const MAX_DOWNLOAD = 15 * 1024 * 1024;
// Sent as-is below this size; larger files are fetched again as a resized copy.
const SEND_AS_IS = 1.5 * 1024 * 1024;
const MAX_SEND = 3.5 * 1024 * 1024;
const UPLOADS_DIR = path.join(__dirname, '../../../uploads');

function sniff(buf: Buffer): MediaType | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('latin1', 0, 4) === 'GIF8') return 'image/gif';
  return null;
}

async function download(url: string): Promise<Buffer | null> {
  try {
    // No redirects: the address was checked, and a redirect could lead anywhere.
    const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return null;
    if (Number(res.headers.get('content-length') || 0) > MAX_DOWNLOAD) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length <= MAX_DOWNLOAD ? buf : null;
  } catch {
    return null;
  }
}

/**
 * Where a submitted photo address points. The address comes from the rider's
 * request, so only our own storage is ever fetched: our Cloudinary account, or
 * a file in the server's uploads folder (the fallback when Cloudinary is off).
 */
function locate(url: string): { kind: 'cloudinary'; url: URL } | { kind: 'local'; file: string } | null {
  const local = /^\/uploads\/([\w.-]+)$/.exec(url);
  if (local) return local[1].includes('..') ? null : { kind: 'local', file: path.join(UPLOADS_DIR, local[1]) };

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'res.cloudinary.com' || parsed.username || parsed.port) return null;
  const cloud = config.cloudinary.cloudName;
  if (cloud && !parsed.pathname.startsWith(`/${cloud}/image/upload/`)) return null;
  return { kind: 'cloudinary', url: parsed };
}

/** Cloudinary serves a resized JPEG when a transformation is added after /upload/. */
const resized = (url: URL) => url.href.replace('/image/upload/', '/image/upload/c_limit,w_1800,h_1800,q_auto:good,f_jpg/');

export async function loadImage(slot: Slot, url: string): Promise<LoadedImage> {
  const where = locate(url);
  if (!where) return { slot, problem: 'not_ours' };

  const original = where.kind === 'local' ? await fs.readFile(where.file).catch(() => null) : await download(where.url.href);
  if (!original) return { slot, problem: 'missing' };

  const fingerprint = crypto.createHash('sha256').update(original).digest('hex');
  const mediaType = sniff(original);

  if (mediaType && original.length <= SEND_AS_IS) {
    return { slot, fingerprint, forReader: { mediaType, data: original.toString('base64') } };
  }
  if (where.kind === 'cloudinary') {
    const small = await download(resized(where.url));
    if (small && sniff(small) && small.length <= MAX_SEND) {
      return { slot, fingerprint, forReader: { mediaType: sniff(small)!, data: small.toString('base64') } };
    }
  }
  if (!mediaType) return { slot, fingerprint, problem: 'not_an_image' };
  return {
    slot,
    fingerprint,
    forReader: original.length <= MAX_SEND ? { mediaType, data: original.toString('base64') } : undefined,
  };
}
