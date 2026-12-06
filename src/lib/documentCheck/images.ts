import crypto from 'crypto';
import exifr from 'exifr';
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

type Kind = 'jpeg' | 'png' | 'webp' | 'gif';

/**
 * Where a photo came from, as far as the file itself says. A phone camera
 * writes its make, model and the time into every photo, and the app keeps those
 * when it sends the photo. Screenshots, downloads and pictures forwarded
 * through WhatsApp carry none, and editing programs write their own name.
 */
export interface PhotoSource {
  kind: Kind;
  width: number | null;
  height: number | null;
  /** The camera's make and model, e.g. "TECNO KG5j". */
  camera: string | null;
  /** The program the file names as having saved it. On an untouched phone photo this is the phone's own software. */
  software: string | null;
  /** When the camera took it. */
  takenAt: string | null;
}

export interface LoadedImage {
  slot: Slot;
  /**
   * Why the photo could not be used. `missing`: storage says plainly there is no such file.
   * `unavailable`: it could not be fetched this time (storage did not answer, or the file is too
   * large), which says nothing about the rider.
   */
  problem?: 'missing' | 'unavailable' | 'not_ours' | 'not_an_image';
  /** SHA-256 of the file as uploaded: the same file always gives the same value. */
  fingerprint?: string;
  source?: PhotoSource;
  /** The file itself, kept only when asked for. */
  bytes?: Buffer;
}

const MAX_DOWNLOAD = 15 * 1024 * 1024;
const UPLOADS_DIR = path.join(__dirname, '../../../uploads');

function kindOf(buf: Buffer): Kind | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return buf.toString('latin1', 0, 4) === 'GIF8' ? 'gif' : null;
}

/** The picture's width and height, read from the file's header. */
function sizeOf(buf: Buffer, kind: Kind): { width: number; height: number } | null {
  try {
    if (kind === 'png') return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    if (kind === 'gif') return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    if (kind === 'webp') {
      const format = buf.toString('latin1', 12, 16);
      if (format === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
      if (format === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      if (format === 'VP8L') {
        const bits = buf.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
      }
      return null;
    }
    // JPEG: walk the sections until the one that describes the picture.
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null;
      const marker = buf[i + 1];
      if (marker === 0xff) {
        i++;
      } else if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        i += 2;
      } else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      } else {
        i += 2 + buf.readUInt16BE(i + 2);
      }
    }
    return null;
  } catch {
    return null;
  }
}

const clean = (value: unknown) => (typeof value === 'string' ? value.replace(/\0/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) : '');

/** "2026:12:05 14:02:11" as written by the camera, which records local time. Without a zone in the file, Nigerian time is assumed. */
function cameraTime(value: unknown, offset: unknown): string | null {
  const m = /^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(clean(value));
  if (!m) return null;
  const zone = /^([+-])(\d{2}):?(\d{2})$/.exec(clean(offset));
  const minutes = zone ? (zone[1] === '-' ? -1 : 1) * (+zone[2] * 60 + +zone[3]) : 60;
  const at = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - minutes * 60_000;
  return Number.isFinite(at) && +m[1] >= 1990 ? new Date(at).toISOString() : null;
}

async function sourceOf(buf: Buffer, kind: Kind): Promise<PhotoSource> {
  const size = sizeOf(buf, kind);
  const source: PhotoSource = { kind, width: size?.width ?? null, height: size?.height ?? null, camera: null, software: null, takenAt: null };
  try {
    const tags: Record<string, unknown> | undefined = await exifr.parse(buf, { pick: ['Make', 'Model', 'Software', 'DateTimeOriginal', 'CreateDate', 'OffsetTimeOriginal'], reviveValues: false });
    if (tags) {
      const make = clean(tags.Make);
      const model = clean(tags.Model);
      // Many phones repeat the make inside the model ("TECNO" + "TECNO KG5j").
      source.camera = (model.toLowerCase().startsWith(make.toLowerCase()) ? model : `${make} ${model}`).trim() || null;
      source.software = clean(tags.Software) || null;
      source.takenAt = cameraTime(tags.DateTimeOriginal ?? tags.CreateDate, tags.OffsetTimeOriginal);
    }
  } catch {
    /* no readable details: the same as a file that carries none */
  }
  return source;
}

/** The file, or why there is none: 'missing' only when storage says so plainly, 'unavailable' for anything else. */
type Fetched = Buffer | 'missing' | 'unavailable';

async function download(url: string): Promise<Fetched> {
  try {
    // No redirects: the address was checked, and a redirect could lead anywhere.
    const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20_000) });
    if (res.status === 404 || res.status === 410) return 'missing';
    if (!res.ok) return 'unavailable';
    if (Number(res.headers.get('content-length') || 0) > MAX_DOWNLOAD) return 'unavailable';
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length <= MAX_DOWNLOAD ? buf : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

async function readLocal(file: string): Promise<Fetched> {
  try {
    return await fs.readFile(file);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable';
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

/** Fetches one submitted photo and describes it. `keepBytes` also returns the file, for the face comparison. */
export async function loadImage(slot: Slot, url: string, keepBytes = false): Promise<LoadedImage> {
  const where = locate(url);
  if (!where) return { slot, problem: 'not_ours' };

  const file = where.kind === 'local' ? await readLocal(where.file) : await download(where.url.href);
  if (typeof file === 'string') return { slot, problem: file };

  const fingerprint = crypto.createHash('sha256').update(file).digest('hex');
  const kind = kindOf(file);
  if (!kind) return { slot, fingerprint, problem: 'not_an_image' };
  return { slot, fingerprint, source: await sourceOf(file, kind), ...(keepBytes ? { bytes: file } : {}) };
}
