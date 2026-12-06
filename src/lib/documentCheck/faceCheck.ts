import { fork, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * Compares the rider's selfie with the portrait on their ID and permit.
 *
 * The work is done by faceWorker in a process of its own that ends when the
 * comparison is done. That keeps the face libraries and the memory they need
 * out of the API process, and a failure there cannot take the API down. If the
 * comparison cannot run, the report says so and the reviewer compares by eye
 * as before.
 */

export interface PhotoFaces {
  /** Faces in the photo. Faces much smaller than the main one (people in the background) are not counted. */
  count: number;
  /** Width of the main face in pixels, with the photo's long side at no more than 2000. Null when there is no face. */
  width: number | null;
}

export interface FaceFindings {
  /** Null when that photo was not sent or could not be opened. */
  selfie: PhotoFaces | null;
  id: PhotoFaces | null;
  permit: PhotoFaces | null;
  /** How alike the selfie and the document portrait are; see SAME_PERSON and DIFFERENT_PERSON. Null when either face is missing. */
  selfieVsId: number | null;
  selfieVsPermit: number | null;
  /** How long the comparison took, and the most memory its process used: kept to watch the load on a small server. */
  ms: number;
  peakMb: number;
  /** Memory the server had free when the comparison started; null when that cannot be told. */
  freeMb?: number | null;
}

/**
 * Where the likeness score is read as a match, and where as a mismatch. Between
 * the two it is too close to call. Measured with this code on public photo sets:
 *
 *                                    0.40 and up   between   under 0.25
 *   same adult, under 10 years apart     98%          1%         1%
 *   same adult, 10 to 19 years apart     94%          5%         1%
 *   same adult, 20 or more years apart   87%         12%         1%
 *   two different people                  0%          6%        94%
 *
 * (FG-NET, 362 photos of 64 adults; LFW gave the same picture, also with one
 * photo of each pair made small and grey like an ID portrait.) Those sets are
 * not Nigerian riders with Nigerian IDs, so the score guides the reviewer and
 * never decides on its own.
 */
export const SAME_PERSON = 0.4;
export const DIFFERENT_PERSON = 0.25;

/** The photos to look at, as the files' bytes. */
export interface FaceJob {
  selfie?: Uint8Array;
  idFront?: Uint8Array;
  permit?: Uint8Array;
}

export type FaceReply = { ok: true; findings: FaceFindings } | { ok: false; error: string };

const WORKER = path.join(__dirname, `faceWorker${path.extname(__filename)}`);
const TIME_LIMIT = 120_000;
// The worker has peaked at about 230 MB on the live server (150 MB on a Windows machine). With less
// than this free it is not started: running out of memory would restart the whole server, and a
// skipped comparison only means the reviewer compares the photos by eye.
const MEMORY_NEEDED_MB = 320;

/**
 * Memory the server may still use, in MB: its limit minus what is in use, not counting file cache
 * the system gives back on demand. Null where there is no limit to read (a developer's machine).
 */
function freeMemoryMb(): number | null {
  try {
    const read = (file: string) => fs.readFileSync(file, 'utf8').trim();
    const stat = (file: string, key: string) => Number(new RegExp(`^${key} (\\d+)$`, 'm').exec(read(file))?.[1] ?? 0);
    let limit: number;
    let used: number;
    let cache: number;
    if (fs.existsSync('/sys/fs/cgroup/memory.max')) {
      const max = read('/sys/fs/cgroup/memory.max');
      if (max === 'max') return null;
      limit = Number(max);
      used = Number(read('/sys/fs/cgroup/memory.current'));
      cache = stat('/sys/fs/cgroup/memory.stat', 'inactive_file');
    } else if (fs.existsSync('/sys/fs/cgroup/memory/memory.limit_in_bytes')) {
      limit = Number(read('/sys/fs/cgroup/memory/memory.limit_in_bytes'));
      used = Number(read('/sys/fs/cgroup/memory/memory.usage_in_bytes'));
      cache = stat('/sys/fs/cgroup/memory/memory.stat', 'total_inactive_file');
    } else {
      return null;
    }
    const free = (limit - (used - cache)) / 1_048_576;
    // "No limit" is written as an enormous number on older systems.
    return Number.isFinite(free) && limit < 1e14 ? Math.round(free) : null;
  } catch {
    return null;
  }
}

export interface FaceResult {
  /** Null when the comparison did not run. */
  findings: FaceFindings | null;
  /** Why it did not run, for whoever maintains the server. Null when it ran, or when there was nothing to compare. */
  error: string | null;
}

/** The faces in the rider's photos and how alike they are. Never throws: a comparison that cannot run is reported, not raised. */
export function findFaces(job: FaceJob): Promise<FaceResult> {
  if (process.env.DOCUMENT_CHECK_FACES === 'off') return Promise.resolve({ findings: null, error: 'switched off (DOCUMENT_CHECK_FACES=off)' });
  if (!job.selfie && !job.idFront) return Promise.resolve({ findings: null, error: null });
  const freeMb = freeMemoryMb();
  if (freeMb !== null && freeMb < MEMORY_NEEDED_MB) {
    console.error(`[document-check] faces were not compared: ${freeMb} MB of memory free, ${MEMORY_NEEDED_MB} needed`);
    return Promise.resolve({ findings: null, error: `not enough free memory (${freeMb} MB free, ${MEMORY_NEEDED_MB} MB needed)` });
  }

  return new Promise((resolve) => {
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (findings: FaceFindings | null, why?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (why) console.error('[document-check] faces were not compared:', why);
      resolve({ findings: findings && { ...findings, freeMb }, error: why ? why.slice(0, 300) : null });
    };

    let worker: ChildProcess;
    try {
      // "advanced" lets the photos cross to the worker as bytes instead of text.
      worker = fork(WORKER, [], {
        serialization: 'advanced',
        execArgv: [...process.execArgv, '--max-old-space-size=256', '--expose-gc'],
        // On Linux the default allocator keeps a pool per thread and returns little of it; two pools hold the worker's memory down.
        env: { ...process.env, MALLOC_ARENA_MAX: '2' },
      });
    } catch (err) {
      return finish(null, err instanceof Error ? err.message : String(err));
    }
    timer = setTimeout(() => {
      worker.kill('SIGKILL');
      finish(null, 'it took too long');
    }, TIME_LIMIT);

    worker.once('message', (reply: FaceReply) => (reply.ok ? finish(reply.findings) : finish(null, reply.error)));
    worker.once('error', (err) => finish(null, err.message));
    // The answer can arrive just after the worker ends, so it is given a moment.
    worker.once('exit', (code, signal) => setTimeout(() => finish(null, `the worker stopped early (${signal ?? code})`), 1000));

    // The API's own work comes first on a small server.
    try {
      if (worker.pid) os.setPriority(worker.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
    } catch {
      /* not allowed on this system; the comparison still runs */
    }
    worker.send(job, (err) => {
      if (err) finish(null, err.message);
    });
  });
}
