import path from 'path';
import * as ort from 'onnxruntime-node';
import sharp from 'sharp';

/**
 * Finds the faces in a photo and turns one into a "face print": 128 numbers
 * that stay close for the same person and far apart for different people.
 *
 * Two open models from the OpenCV model zoo (see models/face/NOTICE.md), run on
 * our own server with ONNX Runtime, so there is no outside service and no fee.
 * YuNet finds the faces, SFace makes the print. The steps follow OpenCV's own
 * code (objdetect/src/face_detect.cpp and face_recognize.cpp) and the scores
 * were checked against it.
 *
 * Only faceWorker loads this file: the libraries are large and native, so they
 * are kept out of the API process.
 */

// The server is small: no cache of past work, and one photo operation at a time.
sharp.cache(false);
sharp.concurrency(1);

const DETECTOR_SIZE = 640; // the detector's fixed input, in pixels
const WORK_MAX = 2000; // photos are worked on at no more than this on the long side
// Where the eyes, nose tip and mouth corners sit in the 112x112 picture the recogniser expects.
const TEMPLATE: Point[] = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041],
];

type Point = [number, number];

export interface Photo {
  /** RGB pixels, the right way up. */
  data: Buffer;
  width: number;
  height: number;
}

export interface Face {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Right eye, left eye, nose tip, right and left corner of the mouth. */
  points: Point[];
  /** How sure the detector is, 0 to 1. */
  score: number;
}

export type Model = ort.InferenceSession;

// One thread and no memory pool: the server is small, and a check that takes a few seconds is fine.
const SESSION: ort.InferenceSession.SessionOptions = {
  intraOpNumThreads: 1,
  interOpNumThreads: 1,
  executionMode: 'sequential',
  enableCpuMemArena: false,
  enableMemPattern: false,
  logSeverityLevel: 3,
};

// The two models are loaded one at a time, and the recogniser (the big one) only when there are
// faces to compare, so the worker never holds more than it needs.
export const loadDetector = (dir: string): Promise<Model> => ort.InferenceSession.create(path.join(dir, 'face_detection_yunet_2023mar.onnx'), SESSION);
export const loadRecogniser = (dir: string): Promise<Model> => ort.InferenceSession.create(path.join(dir, 'face_recognition_sface_2021dec.onnx'), SESSION);

/** The photo turned the right way up (phones store the turn separately), as plain RGB pixels. */
export async function open(file: Buffer): Promise<Photo> {
  const { data, info } = await sharp(file, { failOn: 'none' })
    .rotate()
    .flatten({ background: '#ffffff' })
    .toColourspace('srgb')
    .resize(WORK_MAX, WORK_MAX, { fit: 'inside', withoutEnlargement: true })
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== 3) throw new Error(`expected an RGB photo, got ${info.channels} channels`);
  return { data, width: info.width, height: info.height };
}

/** The photo turned clockwise by a quarter, a half or three quarters of a turn. */
export async function turned(photo: Photo, degrees: 90 | 180 | 270): Promise<Photo> {
  const { data, info } = await pixels(photo).rotate(degrees).raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/**
 * Is this face the right way up: eyes above the mouth, tilted less than 45 degrees?
 * The detector expects upright faces. On a sideways one it may still report a face,
 * but with the eyes and mouth misplaced, and the print made from that is worthless.
 */
export function isUpright(face: Face): boolean {
  const [rightEye, leftEye, , rightMouth, leftMouth] = face.points;
  const down = (rightMouth[1] + leftMouth[1]) / 2 - (rightEye[1] + leftEye[1]) / 2;
  const across = (rightMouth[0] + leftMouth[0]) / 2 - (rightEye[0] + leftEye[0]) / 2;
  return down > 0 && Math.abs(across) < down && rightEye[0] < leftEye[0];
}

const pixels = (photo: Photo) => sharp(photo.data, { raw: { width: photo.width, height: photo.height, channels: 3 } });

// The detector's input canvas, reused for every block instead of making a new 5 MB one each time.
const canvas = new Float32Array(3 * DETECTOR_SIZE * DETECTOR_SIZE);

/** Faces in a block of RGB pixels no bigger than the detector's input. Positions are in that block's pixels. */
async function runDetector(detector: Model, rgb: Buffer, w: number, h: number, minScore: number): Promise<Face[]> {
  // Blue-green-red, 0 to 255, one colour plane after another, on a black canvas.
  const plane = DETECTOR_SIZE * DETECTOR_SIZE;
  const input = canvas.fill(0);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const from = (y * w + x) * 3;
      const to = y * DETECTOR_SIZE + x;
      input[to] = rgb[from + 2];
      input[plane + to] = rgb[from + 1];
      input[2 * plane + to] = rgb[from];
    }
  }
  const out = await detector.run({ [detector.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, DETECTOR_SIZE, DETECTOR_SIZE]) });

  const faces: Face[] = [];
  for (const stride of [8, 16, 32]) {
    const cols = DETECTOR_SIZE / stride;
    const rows = DETECTOR_SIZE / stride;
    const cls = out[`cls_${stride}`].data as Float32Array;
    const obj = out[`obj_${stride}`].data as Float32Array;
    const box = out[`bbox_${stride}`].data as Float32Array;
    const kps = out[`kps_${stride}`].data as Float32Array;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        const score = Math.sqrt(Math.min(1, Math.max(0, cls[i])) * Math.min(1, Math.max(0, obj[i])));
        if (score < minScore) continue;
        const cx = (c + box[i * 4]) * stride;
        const cy = (r + box[i * 4 + 1]) * stride;
        const bw = Math.exp(box[i * 4 + 2]) * stride;
        const bh = Math.exp(box[i * 4 + 3]) * stride;
        const points: Point[] = [];
        for (let n = 0; n < 5; n++) points.push([(kps[i * 10 + 2 * n] + c) * stride, (kps[i * 10 + 2 * n + 1] + r) * stride]);
        faces.push({ x: cx - bw / 2, y: cy - bh / 2, w: bw, h: bh, points, score });
      }
    }
  }
  return faces;
}

/** Moves a face found in a shrunk or cut-out block back into the photo's own pixels. */
const place = (f: Face, scale: number, left: number, top: number): Face => ({
  x: (f.x + left) / scale,
  y: (f.y + top) / scale,
  w: f.w / scale,
  h: f.h / scale,
  points: f.points.map(([x, y]): Point => [(x + left) / scale, (y + top) / scale]),
  score: f.score,
});

/** How much of the smaller box lies inside the other, 0 to 1. */
function overlap(a: Face, b: Face): number {
  const x = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const y = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return (x * y) / Math.min(a.w * a.h, b.w * b.h);
}

/**
 * Every face in the photo, biggest first. The photo is searched whole at two
 * sizes (a face filling the frame, an ordinary face). With `fine` it is searched
 * again in overlapping blocks at a larger size, which is what finds the small
 * portrait printed on a card.
 */
export async function detect(detector: Model, photo: Photo, { minScore = 0.7, fine = false } = {}): Promise<Face[]> {
  const long = Math.max(photo.width, photo.height);
  const found: Face[] = [];

  for (const side of [DETECTOR_SIZE, 256]) {
    const scale = Math.min(side / long, 2);
    const w = Math.max(1, Math.min(DETECTOR_SIZE, Math.round(photo.width * scale)));
    const h = Math.max(1, Math.min(DETECTOR_SIZE, Math.round(photo.height * scale)));
    const small = await pixels(photo).resize(w, h, { fit: 'fill' }).raw().toBuffer();
    for (const f of await runDetector(detector, small, w, h, minScore)) found.push(place(f, w / photo.width, 0, 0));
  }

  if (fine && long > 800) {
    const scale = Math.min(1280 / long, 1);
    const W = Math.round(photo.width * scale);
    const H = Math.round(photo.height * scale);
    const big = await pixels(photo).resize(W, H, { fit: 'fill' }).raw().toBuffer();
    const starts = (length: number) => {
      if (length <= DETECTOR_SIZE) return [0];
      const n = Math.ceil((length - DETECTOR_SIZE) / 440) + 1;
      return Array.from({ length: n }, (_, i) => Math.round((i * (length - DETECTOR_SIZE)) / (n - 1)));
    };
    for (const top of starts(H)) {
      for (const left of starts(W)) {
        const w = Math.min(DETECTOR_SIZE, W - left);
        const h = Math.min(DETECTOR_SIZE, H - top);
        const block = Buffer.allocUnsafe(w * h * 3);
        for (let y = 0; y < h; y++) big.copy(block, y * w * 3, ((top + y) * W + left) * 3, ((top + y) * W + left + w) * 3);
        for (const f of await runDetector(detector, block, w, h, minScore)) {
          // A face cut by the edge of a block is seen whole in the next block, so the cut one is dropped.
          const cut = (f.x < 2 && left > 0) || (f.y < 2 && top > 0) || (f.x + f.w > w - 2 && left + w < W) || (f.y + f.h > h - 2 && top + h < H);
          if (!cut) found.push(place(f, W / photo.width, left, top));
        }
      }
    }
  }

  // The same face is found more than once; the surest sighting of each is kept.
  found.sort((a, b) => b.score - a.score);
  const kept: Face[] = [];
  for (const face of found) if (!kept.some((k) => overlap(k, face) > 0.4)) kept.push(face);
  return kept.sort((a, b) => b.w * b.h - a.w * a.h);
}

/** The move, turn and resize that puts the face's eyes, nose and mouth on the recogniser's template. */
function ontoTemplate(points: Point[]) {
  const mean = (list: Point[], k: 0 | 1) => list.reduce((sum, p) => sum + p[k], 0) / list.length;
  const sx = mean(points, 0);
  const sy = mean(points, 1);
  const tx = mean(TEMPLATE, 0);
  const ty = mean(TEMPLATE, 1);
  let a = 0;
  let b = 0;
  let spread = 0;
  for (let i = 0; i < 5; i++) {
    const px = points[i][0] - sx;
    const py = points[i][1] - sy;
    const qx = TEMPLATE[i][0] - tx;
    const qy = TEMPLATE[i][1] - ty;
    a += px * qx + py * qy;
    b += px * qy - py * qx;
    spread += px * px + py * py;
  }
  // template point = [cos -sin; sin cos] x face point + shift
  const cos = a / spread;
  const sin = b / spread;
  return { cos, sin, dx: tx - (cos * sx - sin * sy), dy: ty - (sin * sx + cos * sy) };
}

/** The face cut out, straightened and resized to 112x112 RGB: all the recogniser needs, so the photo itself can be let go. */
export async function straighten(photo: Photo, face: Face): Promise<Uint8Array> {
  // A generous square around the face is first brought to a steady size, so a face that fills a
  // selfie is shrunk smoothly and a tiny ID portrait is enlarged smoothly before the final step.
  const cx = face.x + face.w / 2;
  const cy = face.y + face.h / 2;
  const half = Math.max(face.w, face.h) * 0.9;
  const left = Math.max(0, Math.floor(cx - half));
  const top = Math.max(0, Math.floor(cy - half));
  const cw = Math.max(1, Math.min(photo.width, Math.ceil(cx + half)) - left);
  const ch = Math.max(1, Math.min(photo.height, Math.ceil(cy + half)) - top);
  const k = 288 / Math.max(cw, ch);
  const rw = Math.max(1, Math.round(cw * k));
  const rh = Math.max(1, Math.round(ch * k));
  const crop = await pixels(photo).extract({ left, top, width: cw, height: ch }).resize(rw, rh, { fit: 'fill' }).raw().toBuffer();
  const t = ontoTemplate(face.points.map(([x, y]): Point => [((x - left) * rw) / cw, ((y - top) * rh) / ch]));

  // Each pixel of the result is traced back to where it comes from in the crop, and the four nearest pixels are blended.
  const size = t.cos * t.cos + t.sin * t.sin;
  const out = new Uint8Array(112 * 112 * 3);
  for (let y = 0; y < 112; y++) {
    for (let x = 0; x < 112; x++) {
      const ux = x - t.dx;
      const uy = y - t.dy;
      const px = (t.cos * ux + t.sin * uy) / size;
      const py = (-t.sin * ux + t.cos * uy) / size;
      const x0 = Math.floor(px);
      const y0 = Math.floor(py);
      const fx = px - x0;
      const fy = py - y0;
      const near: [number, number, number][] = [
        [x0, y0, (1 - fx) * (1 - fy)],
        [x0 + 1, y0, fx * (1 - fy)],
        [x0, y0 + 1, (1 - fx) * fy],
        [x0 + 1, y0 + 1, fx * fy],
      ];
      for (let c = 0; c < 3; c++) {
        let value = 0;
        for (const [xx, yy, weight] of near) if (xx >= 0 && yy >= 0 && xx < rw && yy < rh) value += crop[(yy * rw + xx) * 3 + c] * weight;
        out[(y * 112 + x) * 3 + c] = Math.round(value);
      }
    }
  }
  return out;
}

function unit(v: number[]): number[] {
  const length = Math.sqrt(v.reduce((sum, x) => sum + x * x, 0)) || 1;
  return v.map((x) => x / length);
}

async function printOf(recogniser: Model, straight: Uint8Array, mirrored: boolean): Promise<number[]> {
  // Red-green-blue, 0 to 255, one colour plane after another.
  const input = new Float32Array(3 * 112 * 112);
  for (let y = 0; y < 112; y++) for (let x = 0; x < 112; x++) for (let c = 0; c < 3; c++) input[c * 12544 + y * 112 + x] = straight[(y * 112 + (mirrored ? 111 - x : x)) * 3 + c];
  const out = await recogniser.run({ [recogniser.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, 112, 112]) });
  return unit(Array.from(out[recogniser.outputNames[0]].data as Float32Array));
}

/** The face print of a straightened face. The face and its mirror image are both read and averaged, which steadies the result. */
export async function facePrint(recogniser: Model, straight: Uint8Array): Promise<number[]> {
  const a = await printOf(recogniser, straight, false);
  const b = await printOf(recogniser, straight, true);
  return unit(a.map((x, i) => x + b[i]));
}

/** How alike two face prints are: 1 is identical, around 0 is unrelated. */
export const likeness = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * b[i], 0);
