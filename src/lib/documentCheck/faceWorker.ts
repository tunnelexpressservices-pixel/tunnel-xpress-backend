import path from 'path';
import type { FaceFindings, FaceJob, FaceReply, PhotoFaces } from './faceCheck';
import { detect, facePrint, isUpright, likeness, loadDetector, loadRecogniser, open, straighten, turned, type Face, type Model, type Photo } from './faces';

/**
 * Runs in a process of its own, started by faceCheck: receives the rider's
 * photos, answers with the faces found and how alike they are, and ends.
 *
 * The server is small, so the work is ordered to hold little at a time: each
 * photo is searched and let go before the next, only a small straightened cut-out
 * of each face is kept, and the recogniser is loaded last and only if needed.
 */

const MODELS = path.join(__dirname, '../../../models/face');

interface Seen {
  faces: PhotoFaces;
  /** The main face, straightened, ready for the recogniser. */
  face: Uint8Array | null;
}

/** A face the detector is this sure of settles which way up the photo is. */
const SURE = 0.85;

/** Photo buffers live outside the JavaScript heap and are only freed when it is tidied, so it is tidied as the work goes. */
const tidy = () => (global as { gc?: () => void }).gc?.();

async function look(detector: Model, bytes: Uint8Array | undefined, isDocument: boolean): Promise<Seen | null> {
  if (!bytes) return null;
  try {
    const asSent = await open(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    // A card is often photographed lying sideways, and some photos are stored turned. The photo is
    // tried as sent first, then turned each way, until a clear upright face is found.
    let best: { photo: Photo; found: Face[]; main: Face } | null = null;
    for (const turn of [0, 90, 270, 180] as const) {
      const photo = turn ? await turned(asSent, turn) : asSent;
      const found = (await detect(detector, photo, { fine: isDocument })).filter(isUpright);
      if (found.length) {
        // The biggest face is the person. A face the detector is sure of is preferred over a bigger doubtful one (a crest, a watermark).
        const sure = found.filter((f) => f.score >= SURE);
        const main = (sure.length ? sure : found)[0];
        if (!best || main.score > best.main.score) best = { photo, found, main };
        if (best.main.score >= SURE) break;
      }
      tidy();
    }
    if (!best) return { faces: { count: 0, width: null }, face: null };
    const { photo, found, main } = best;
    const count = found.filter((f) => f.w >= main.w * 0.35).length;
    return { faces: { count, width: Math.round(main.w) }, face: await straighten(photo, main) };
  } catch {
    return null; // a photo that cannot be opened is reported by the file checks
  } finally {
    tidy();
  }
}

async function examine(job: FaceJob): Promise<FaceFindings> {
  const started = Date.now();
  const detector = await loadDetector(MODELS);
  const selfie = await look(detector, job.selfie, false);
  const id = await look(detector, job.idFront, true);
  const permit = await look(detector, job.permit, true);
  await detector.release();
  tidy();

  let selfieVsId: number | null = null;
  let selfieVsPermit: number | null = null;
  if (selfie?.face && (id?.face || permit?.face)) {
    const recogniser = await loadRecogniser(MODELS);
    const mine = await facePrint(recogniser, selfie.face);
    const versus = async (document: Seen | null | undefined) => (document?.face ? Math.round(likeness(mine, await facePrint(recogniser, document.face)) * 1000) / 1000 : null);
    selfieVsId = await versus(id);
    selfieVsPermit = await versus(permit);
  }
  return {
    selfie: selfie?.faces ?? null,
    id: id?.faces ?? null,
    permit: permit?.faces ?? null,
    selfieVsId,
    selfieVsPermit,
    ms: Date.now() - started,
    // maxRSS is in kilobytes on Linux and Windows, and in bytes on macOS.
    peakMb: Math.round(process.resourceUsage().maxRSS / (process.platform === 'darwin' ? 1024 * 1024 : 1024)),
  };
}

process.once('message', (job: FaceJob) => {
  examine(job)
    .then(
      (findings): FaceReply => ({ ok: true, findings }),
      (err): FaceReply => ({ ok: false, error: err instanceof Error ? err.message : String(err) }),
    )
    .then((reply) => process.send?.(reply, () => process.exit(0)));
});
