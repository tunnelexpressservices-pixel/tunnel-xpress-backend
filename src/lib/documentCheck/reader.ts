import type { Slot } from './images';

/**
 * What the rider's phone read from the photos. The app (1.1.9 and later) reads
 * each photo on the phone with Google ML Kit, which is free, and sends the text
 * and the number of faces in the selfie with the submission
 * (tunnel-express/src/lib/documentReader.ts). Nothing is read on the server.
 *
 * The readings come from the rider's phone, so they are treated as input: only
 * used for comparing and for showing to the reviewer.
 */

export interface Reading {
  /** The text printed in each photo that was read ("" when there is none). */
  text: Partial<Record<Slot, string>>;
  /** Faces found in the selfie; null when the phone could not count them. */
  selfieFaces: number | null;
}

const SLOTS: Slot[] = ['idFront', 'idBack', 'permit', 'selfie', 'vehicle'];
const MAX_TEXT = 8000;

/** The stored readings in a known shape, or null when the app sent none. */
export function readingFromApp(stored: unknown): Reading | null {
  if (!stored || typeof stored !== 'object') return null;
  const { text, selfieFaces } = stored as { text?: unknown; selfieFaces?: unknown };

  const reading: Reading = { text: {}, selfieFaces: typeof selfieFaces === 'number' && Number.isInteger(selfieFaces) && selfieFaces >= 0 ? selfieFaces : null };
  if (text && typeof text === 'object') {
    for (const slot of SLOTS) {
      const value = (text as Record<string, unknown>)[slot];
      if (typeof value === 'string') reading.text[slot] = value.slice(0, MAX_TEXT);
    }
  }
  return Object.keys(reading.text).length || reading.selfieFaces !== null ? reading : null;
}

export const NO_READING_NOTE = "The rider's app did not read these photos. Reading needs app version 1.1.9 or newer; riders on an older version are asked to update when they send documents again.";
