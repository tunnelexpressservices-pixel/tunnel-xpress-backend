/**
 * Matching rules for the document checker: is this the same name, date or
 * number? Kept free of I/O so the rules can be tested on their own.
 */

export type Match = 'same' | 'close' | 'different';

// ─── Names ──────────────────────────────────────────────

/** Name parts, lower-cased, accents and punctuation removed, initials dropped. */
export function nameParts(name: string): string[] {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/['’`.]/g, '')
    .split(/[^a-z]+/)
    .filter((p) => p.length > 1);
}

/** One wrong, missing or extra letter (only for parts long enough to be distinctive). */
function nearlyEqual(a: string, b: string): boolean {
  if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else {
      i++;
      j++;
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

/**
 * Compares two full names regardless of the order of the parts.
 * - same: every part of the shorter name appears in the longer one (a missing
 *   middle name is fine), with at least two parts agreeing.
 * - close: the names agree apart from a one-letter difference, or one side is
 *   a single name, or two parts agree while another differs.
 * - different: anything else.
 */
export function compareNames(a: string, b: string): Match {
  const A = nameParts(a);
  const B = nameParts(b);
  if (!A.length || !B.length) return 'different';
  const [short, long] = A.length <= B.length ? [A, B] : [B, A];

  const used = new Set<number>();
  let exact = 0;
  let fuzzy = 0;
  for (const part of short) {
    let k = long.findIndex((p, i) => !used.has(i) && p === part);
    if (k >= 0) {
      used.add(k);
      exact++;
      continue;
    }
    k = long.findIndex((p, i) => !used.has(i) && nearlyEqual(p, part));
    if (k >= 0) {
      used.add(k);
      fuzzy++;
    }
  }

  const agreed = exact + fuzzy;
  if (agreed === short.length) {
    if (short.length === 1 && long.length > 1) return 'close';
    return fuzzy ? 'close' : 'same';
  }
  return agreed >= 2 ? 'close' : 'different';
}

/** The same set of name parts, for spotting one person on two accounts. */
export const nameKey = (name: string) => nameParts(name).sort().join(' ');

// ─── Dates ──────────────────────────────────────────────

export interface Ymd {
  y: number;
  m: number;
  d: number;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function real(y: number, m: number, d: number): Ymd | null {
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? { y, m, d } : null;
}

/**
 * Reads a date the way riders type it (DD/MM/YYYY) or the way documents print
 * it (YYYY-MM-DD, 12 JAN 2027). Two-digit years are not accepted: they are
 * ambiguous, and the caller reports them as unreadable.
 */
export function parseDate(text: string | null | undefined): Ymd | null {
  if (!text) return null;
  const s = text.trim().toLowerCase();

  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s);
  if (m) return real(+m[1], +m[2], +m[3]);

  m = /^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{4})$/.exec(s);
  if (m) return real(+m[3], +m[2], +m[1]);

  m = /^(\d{1,2})[-/. ]*([a-z]{3})[a-z]*[-/., ]*(\d{4})$/.exec(s);
  if (m) {
    const month = MONTHS.indexOf(m[2]);
    return month >= 0 ? real(+m[3], month + 1, +m[1]) : null;
  }
  return null;
}

export const sameDate = (a: Ymd, b: Ymd) => a.y === b.y && a.m === b.m && a.d === b.d;

const utc = (d: Ymd) => Date.UTC(d.y, d.m - 1, d.d);

/** Whole days from `from` to `to` (negative when `to` is earlier). */
export const daysBetween = (from: Ymd, to: Ymd) => Math.round((utc(to) - utc(from)) / 86_400_000);

export const today = (now: Date): Ymd => ({ y: now.getUTCFullYear(), m: now.getUTCMonth() + 1, d: now.getUTCDate() });

export function ageOn(birth: Ymd, on: Ymd): number {
  const hadBirthday = on.m > birth.m || (on.m === birth.m && on.d >= birth.d);
  return on.y - birth.y - (hadBirthday ? 0 : 1);
}

export function formatDate(d: Ymd): string {
  const month = MONTHS[d.m - 1];
  return `${d.d} ${month[0].toUpperCase()}${month.slice(1)} ${d.y}`;
}

// ─── Numbers on documents (ID, permit, plate) ───────────

/** Letters and digits only, upper-cased: "eky-554 al" → "EKY554AL". */
export const codeKey = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '');

// Characters that are easily confused when reading or typing a document number.
const LOOKALIKES: Record<string, string> = { O: '0', Q: '0', D: '0', I: '1', L: '1', S: '5', B: '8', Z: '2', G: '6' };
const looseKey = (code: string) => codeKey(code).replace(/[A-Z]/g, (c) => LOOKALIKES[c] ?? c);

/**
 * - same: identical once spaces and dashes are removed.
 * - close: identical apart from look-alike characters (O/0, I/1, S/5, B/8),
 *   or one character off in a number of six or more.
 * - different: anything else.
 */
export function compareCodes(a: string, b: string): Match {
  const A = codeKey(a);
  const B = codeKey(b);
  if (!A || !B) return 'different';
  if (A === B) return 'same';
  if (looseKey(a) === looseKey(b)) return 'close';
  if (A.length >= 6 && A.length === B.length) {
    let diff = 0;
    for (let i = 0; i < A.length; i++) if (A[i] !== B[i]) diff++;
    if (diff === 1) return 'close';
  }
  return 'different';
}

// ─── Finding typed details in the text read from a photo ─

/** Which parts of a typed name appear in the text of a document. */
export function findName(name: string, text: string): { found: string[]; missing: string[] } {
  const words = nameParts(text);
  const found: string[] = [];
  const missing: string[] = [];
  for (const part of nameParts(name)) (words.some((w) => w === part || nearlyEqual(w, part)) ? found : missing).push(part);
  return { found, missing };
}

/** A date printed on a document. `short` means only two digits of the year were printed. */
export interface PrintedDate extends Ymd {
  short?: boolean;
}

// "03 NOV 1998", "3-Nov-1998"
const DAY_MONTH_YEAR = /\b(\d{1,2})[-/. ]*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[-/., ]*(\d{4})\b/g;
// Two-digit years: passports print "03 NOV /NOV 98", some cards "03 NOV 98".
const DAY_MONTH_SHORT_YEAR = /\b(\d{1,2})[-/. ]*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*(?:\s*\/\s*[a-z]+)?[-/., ]*(\d{2})\b(?!\d)/g;

/** Every date that can be read in the text, in the formats Nigerian documents print. */
export function datesIn(text: string): PrintedDate[] {
  const s = text.toLowerCase();
  const out: PrintedDate[] = [];
  const add = (d: Ymd | null, short?: boolean) => {
    if (d && !out.some((o) => sameDate(o, d) && Boolean(o.short) === Boolean(short))) out.push(short ? { ...d, short } : d);
  };
  const century = (yy: number) => (yy > (new Date().getUTCFullYear() % 100) + 15 ? 1900 + yy : 2000 + yy);

  for (const m of s.matchAll(/\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/g)) add(real(+m[1], +m[2], +m[3]));
  for (const m of s.matchAll(/\b(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{4})\b/g)) add(real(+m[3], +m[2], +m[1]));
  for (const m of s.matchAll(DAY_MONTH_YEAR)) add(real(+m[3], MONTHS.indexOf(m[2]) + 1, +m[1]));
  for (const m of s.matchAll(DAY_MONTH_SHORT_YEAR)) add(real(century(+m[3]), MONTHS.indexOf(m[2]) + 1, +m[1]), true);
  return out;
}

/** Whether a typed date is among the dates printed on a document. */
export const dateIsPrinted = (typed: Ymd, printed: PrintedDate[]) =>
  printed.some((p) => p.d === typed.d && p.m === typed.m && (p.short ? p.y % 100 === typed.y % 100 : p.y === typed.y));

/**
 * Looks for a typed number (permit, plate) in the text of a photo.
 * - same: it is there, ignoring spaces, dashes and line breaks.
 * - close: it is there only if look-alike characters are swapped, or one
 *   character of it differs (`seen` is what the photo shows).
 * - different: it is not there.
 */
export function findCode(typed: string, text: string): { match: Match; seen?: string } {
  const want = codeKey(typed);
  if (!want) return { match: 'different' };
  if (codeKey(text).includes(want)) return { match: 'same' };
  if (looseKey(text).includes(looseKey(typed))) return { match: 'close' };

  if (want.length >= 6) {
    // Numbers are often split over two or three words ("EKY 554 AL"), so try runs of neighbouring words.
    const words = text.split(/\s+/).map(codeKey).filter(Boolean);
    for (let i = 0; i < words.length; i++) {
      let run = '';
      for (let j = i; j < Math.min(i + 4, words.length) && run.length < want.length; j++) {
        run += words[j];
        if (run.length !== want.length) continue;
        let diff = 0;
        for (let k = 0; k < want.length; k++) if (run[k] !== want[k]) diff++;
        if (diff === 1) return { match: 'close', seen: run };
      }
    }
  }
  return { match: 'different' };
}

/** Number plates that can be read in a photo's text, e.g. "EKY 554 AL" → "EKY554AL". */
export function platesIn(text: string): string[] {
  const lines = text.split(/\n+/).map(codeKey).filter(Boolean);
  const out = new Set<string>();
  const plate = /^[A-Z]{2,3}\d{2,3}[A-Z]{2,3}$/;
  lines.forEach((line, i) => {
    if (plate.test(line)) out.add(line);
    else if (i + 1 < lines.length && plate.test(line + lines[i + 1])) out.add(line + lines[i + 1]);
  });
  return [...out];
}

/**
 * Identity numbers printed on a document: NIN (11 digits), passport number,
 * driver's licence number and voter's number. Used to spot one document on two accounts.
 */
export function idNumbersIn(text: string): string[] {
  const s = text.toUpperCase();
  const out = new Set<string>();
  for (const m of s.matchAll(/(?<![\dA-Z])(\d{11}|\d{4} \d{3} \d{4})(?![\dA-Z])/g)) {
    const n = m[1].replace(/ /g, '');
    if (!/^0[789]\d/.test(n)) out.add(n); // not a phone number
  }
  for (const m of s.matchAll(/(?<![\dA-Z])[A-Z]\d{8}(?![\dA-Z])/g)) out.add(m[0]);
  for (const m of s.matchAll(/(?<![\dA-Z])[A-Z]{3}\d{5,6}[A-Z]{2}\d{1,2}(?![\dA-Z])/g)) out.add(m[0]);
  for (const m of s.matchAll(/(?<![\dA-Z])[0-9A-F]{4} ?[0-9A-F]{4} ?[0-9A-F]{4} ?[0-9A-F]{4} ?[0-9A-F]{3}(?![\dA-Z])/g)) out.add(m[0].replace(/ /g, ''));
  return [...out];
}
