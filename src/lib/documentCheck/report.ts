import { ageOn, codeKey, compareNames, dateIsPrinted, datesIn, daysBetween, findCode, findName, formatDate, idNumbersIn, nameKey, parseDate, platesIn, sameDate, today, type PrintedDate } from './compare';
import { DIFFERENT_PERSON, SAME_PERSON, type FaceFindings } from './faceCheck';
import { SLOT_NAMES, type LoadedImage, type Slot } from './images';
import type { Reading } from './reader';

/**
 * Turns what was typed, what the photos show and what other riders submitted
 * into a list of checks the reviewer can read at a glance. No I/O here: the
 * decisions are plain code, so the same inputs always give the same report.
 *
 * The photos are read as text, so the question for each typed detail is
 * whether it can be found on the document. The selfie is compared with the
 * portrait on the ID and the permit, and each file is asked where it came from.
 */

/** Raised when the checks change, so riders still waiting are checked again. */
export const REPORT_VERSION = 6;

export type Result = 'pass' | 'warn' | 'fail' | 'info';
export type Group = 'Photos' | 'Identity' | 'Selfie' | 'Permit' | 'Vehicle' | 'Other riders';
export type Verdict = 'CLEAR' | 'REVIEW' | 'PROBLEM';

export interface Check {
  id: string;
  group: Group;
  title: string;
  result: Result;
  detail: string;
  /** What to tell the rider so they can fix it. Absent when the rider should not be told (e.g. duplicates). */
  riderMessage?: string;
  /**
   * So plainly wrong that nobody needs to look at it: the photo is not a photo, not from the camera,
   * shows no face, cannot be read at all, or the rider's own typed dates rule them out. Documents with
   * one of these are sent back to the rider without waiting for a reviewer (see index.ts). Anything that
   * depends on judging a likeness or on reading a word exactly is never marked.
   */
  clear?: true;
}

export interface OtherRider {
  riderName: string;
  fullName: string;
  dateOfBirth: string;
  plateNumber: string;
  permitNumber: string;
  idNumbers: string[];
  fingerprints: string[];
}

export interface ReportInput {
  typed: { fullName: string; dateOfBirth: string; idType: string; permitType: string; permitNumber: string; permitExpiry: string; plateNumber: string };
  account: { name: string; bankAccountName: string | null };
  /** One entry per photo the rider sent. */
  images: LoadedImage[];
  reading: Reading | null;
  readerNote?: string;
  /** The faces found in the selfie, ID and permit; null when the comparison did not run. */
  faces: FaceFindings | null;
  /** Why the comparison did not run, when it should have. */
  facesError?: string | null;
  others: OtherRider[];
  /** When the rider sent the documents. */
  sentAt: Date;
  now: Date;
}

export interface Report {
  version: number;
  ranAt: string;
  verdict: Verdict;
  summary: string;
  /** False when only the basic checks ran (the rider's app did not read the photos). */
  documentsRead: boolean;
  readerNote: string | null;
  checks: Check[];
  /** The text read from each photo, so the reviewer can see what the checks were based on. */
  read: { id: string | null; permit: string | null; vehicle: string | null } | null;
  /** The face comparison behind the selfie checks, kept so the cut-off points can be tuned on real riders. */
  faces: FaceFindings | null;
  /** Why the faces were not compared, for whoever maintains the server; not shown to the reviewer. */
  facesError: string | null;
  /** A ready-to-send message for the rider, built from the problems they can fix. */
  suggestedMessage: string | null;
  /** The plainly wrong things only: what an automatic send-back tells the rider. Null when there are none. */
  sendBack: { message: string; checks: string[] } | null;
  /** Kept so later submissions can be compared with this one. */
  fingerprints: Partial<Record<Slot, string>>;
  idNumbers: string[];
}

type DocKind = 'nin' | 'voters_card' | 'drivers_licence' | 'passport';

// The wording printed on each kind of Nigerian document.
const KIND_WORDING: [DocKind, RegExp][] = [
  ['nin', /national identi(ty|fication)|\bnimc\b|\bnin\b/i],
  ['voters_card', /voter|\binec\b|electoral commission/i],
  ['drivers_licence', /driver'?s?\s+licen[cs]e|\bfrsc\b|road safety/i],
  ['passport', /passport|p<nga/i],
];
const KIND_WORDS: Record<DocKind, string> = { nin: 'a National ID / NIN slip', voters_card: "a voter's card", drivers_licence: "a driver's licence", passport: 'a passport' };
const kindsIn = (text: string) => KIND_WORDING.filter(([, wording]) => wording.test(text)).map(([kind]) => kind);

// What each choice in the app should read as.
const ID_KINDS: Record<string, DocKind> = { 'National ID (NIN)': 'nin', 'Voters ID': 'voters_card', "Driver's License": 'drivers_licence', 'International Passport': 'passport' };

const list = (items: string[]) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const quote = (s: string) => `“${s.trim()}”`;
/** For the middle of a sentence: "Selfie" → "selfie", but "ID (front)" stays as it is. */
const inSentence = (name: string) => (name.startsWith('ID') ? name : name[0].toLowerCase() + name.slice(1));
const cap = (word: string) => word[0].toUpperCase() + word.slice(1);
const lettersAndDigits = (text: string) => text.replace(/[^A-Za-z0-9]/g, '').length;
/** Too little text to be a readable document. */
const unreadable = (text: string) => lettersAndDigits(text) < 25;
const snippet = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};
/** Likeness as the reviewer sees it: 0 to 100. */
const outOf100 = (score: number) => Math.max(0, Math.round(score * 100));

// Programs that change pictures. A phone's own camera software is not one of them.
const EDITORS = /photoshop|lightroom|adobe|gimp|picsart|snapseed|canva|pixlr|photopea|affinity|paint\.net|paintshop|corel|inshot|polarr|vsco|facetune|faceapp|remini|meitu|airbrush|youcam|pixelmator|luminar|capture one|fotor|befunky|lunapic|photoscape|photodirector|photo ?editor|ms paint|windows photo|microsoft/i;

/** The day a photo was taken, in Nigerian time, and how long before it was sent when that is more than a few days. */
function takenInWords(takenAt: string, sentAt: Date): string {
  const at = new Date(Date.parse(takenAt) + 3_600_000);
  const day = formatDate({ y: at.getUTCFullYear(), m: at.getUTCMonth() + 1, d: at.getUTCDate() });
  const days = Math.floor((sentAt.getTime() - Date.parse(takenAt)) / 86_400_000);
  if (days < 3) return `taken ${day}`;
  const ago = days < 60 ? `${days} days` : days < 730 ? `${Math.round(days / 30)} months` : `${Math.floor(days / 365)} years`;
  return `taken ${day}, ${ago} before it was sent`;
}

const datesInWords = (dates: PrintedDate[]) => list(dates.slice(0, 5).map((d) => (d.short ? `${formatDate(d).slice(0, -4)}’${String(d.y).slice(2)}` : formatDate(d))));

export function buildReport(input: ReportInput): Report {
  const { typed, account, images, reading, faces, others } = input;
  const now = today(input.now);
  const checks: Check[] = [];
  const add = (group: Group, id: string, result: Result, title: string, detail: string, riderMessage?: string, clear = false) =>
    checks.push({ id, group, title, result, detail, ...(riderMessage ? { riderMessage } : {}), ...(clear ? { clear: true as const } : {}) });
  const sent = (slot: Slot) => images.find((i) => i.slot === slot);
  /** The text read from a photo; undefined when that photo was not read. */
  const textOf = (slot: Slot) => reading?.text[slot];

  /** Is the typed name on this document? */
  const checkName = (group: Group, id: string, doc: string, text: string, another: string, riderMessage: string) => {
    const { found, missing } = findName(typed.fullName, text);
    const names = (parts: string[]) => list(parts.map((p) => quote(cap(p))));
    if (!missing.length) add(group, id, 'pass', `Name is on the ${doc}`, `${names(found)} ${found.length === 1 ? 'was' : 'were'} found on it.`);
    else if (found.length >= 2) add(group, id, 'warn', `Part of the name is not on the ${doc}`, `${names(missing)} ${missing.length === 1 ? 'was' : 'were'} not found on it. Found: ${names(found)}.`);
    else if (found.length) add(group, id, 'fail', another, `Only ${names(found)} was found on the ${doc}; ${names(missing)} ${missing.length === 1 ? 'was' : 'were'} not.`, riderMessage);
    else add(group, id, 'fail', another, `None of ${quote(typed.fullName)} was found on the ${doc}.`, riderMessage);
  };

  // ─── Photos ───────────────────────────────────────────
  let broken = 0;
  for (const image of images) {
    const name = SLOT_NAMES[image.slot];
    if (image.problem === 'missing') {
      broken++;
      add('Photos', `file_${image.slot}`, 'fail', `${name} cannot be opened`, 'The file is missing or broken, so it could not be checked.', `Your ${inSentence(name)} did not upload properly. Please send it again.`, true);
    } else if (image.problem === 'unavailable') {
      // Our storage did not hand the file over this time. Nothing the rider did, so nothing is sent back.
      broken++;
      add('Photos', `file_${image.slot}`, 'warn', `${name} could not be opened just now`, 'Our storage did not hand the file over, so it was not checked. Run the check again, and look at the photo yourself.');
    } else if (image.problem === 'not_ours') {
      broken++;
      add('Photos', `file_${image.slot}`, 'fail', `${name} was not uploaded through the app`, 'Its address points outside our storage, so it was not opened. This does not happen in normal use.', 'One of your photos did not come through the app. Please send your documents again from the app.', true);
    } else if (image.problem === 'not_an_image') {
      broken++;
      add('Photos', `file_${image.slot}`, 'fail', `${name} is not a photo`, 'The file is not a JPEG, PNG or WebP image.', `Your ${inSentence(name)} is not a photo. Please send a photo.`, true);
    }
  }
  if (!broken) add('Photos', 'files', 'pass', 'All photos open', `${plural(images.length, 'photo', 'photos')} received.`);
  // A photo the rider's phone could not read at all (not the same as a photo with no text in it).
  if (reading) for (const image of images) if (image.slot !== 'selfie' && !image.problem && textOf(image.slot) === undefined) add('Photos', `read_${image.slot}`, 'warn', `${SLOT_NAMES[image.slot]} was not read`, "The rider's phone could not read this photo. Look at it yourself.");

  const bySame = new Map<string, Slot[]>();
  for (const image of images) if (image.fingerprint) bySame.set(image.fingerprint, [...(bySame.get(image.fingerprint) ?? []), image.slot]);
  for (const slots of bySame.values()) {
    if (slots.length < 2) continue;
    const names = list(slots.map((s) => inSentence(SLOT_NAMES[s])));
    const licenceAsBoth = slots.length === 2 && slots.includes('idFront') && slots.includes('permit') && ID_KINDS[typed.idType] === 'drivers_licence';
    if (licenceAsBoth) add('Photos', 'same_photo', 'info', 'Same photo used for the ID and the permit', "That is fine here: the rider's driver's licence is both.");
    else add('Photos', 'same_photo', 'fail', 'Same photo used twice', `The ${names} are the exact same file.`, `You sent the same photo for your ${names}. Please send a separate photo for each.`, true);
  }

  // Where each photo came from, as far as the file says. The vehicle photo is left out: it proves nothing about the rider.
  const fromCamera: string[] = [];
  const notCamera: Slot[] = [];
  const screenshots: Slot[] = [];
  const noDetails: Slot[] = [];
  const named = (slots: Slot[]) => list(slots.map((slot) => inSentence(SLOT_NAMES[slot])));
  const retake = (slots: Slot[]) => {
    if (slots.length === 1 && slots[0] === 'selfie') return 'Please take a new selfie with your phone camera and send that one, not a saved picture.';
    if (slots.length === 1) return `Please take a new photo of your ${named(slots)} with your phone camera and send that one, not a saved or edited copy.`;
    return `Please take new photos of your ${named(slots)} with your phone camera and send those, not saved or edited copies.`;
  };
  for (const slot of ['idFront', 'idBack', 'selfie', 'permit'] as Slot[]) {
    const source = sent(slot)?.source;
    if (!source) continue;
    const name = SLOT_NAMES[slot];
    const long = Math.max(source.width ?? 0, source.height ?? 0);
    const short = Math.min(source.width ?? 0, source.height ?? 0);
    if (source.software && EDITORS.test(source.software)) {
      add('Photos', `source_${slot}`, 'fail', `${name} was saved by an editing program`, `The file names ${quote(source.software)}. That does not prove anything was changed, but a photo for verification must come straight from the camera.`, retake([slot]), true);
    } else if (source.kind === 'png' || source.kind === 'gif') {
      notCamera.push(slot);
    } else if (!source.camera && short > 0 && long / short >= 1.95) {
      screenshots.push(slot);
    } else if (source.camera) {
      fromCamera.push(`${name}: ${source.camera}${source.takenAt ? `, ${takenInWords(source.takenAt, input.sentAt)}` : ''}`);
    } else {
      noDetails.push(slot);
    }
  }
  if (notCamera.length) {
    add('Photos', 'source_not_camera', 'fail', `${cap(named(notCamera))} ${notCamera.length === 1 ? 'is not a camera photo' : 'are not camera photos'}`, 'Phone cameras do not save photos in this file format. Screenshots and pictures saved from an editing or picture-making app are stored this way.', retake(notCamera), true);
  }
  if (screenshots.length) {
    add('Photos', 'source_screenshot', 'warn', `${cap(named(screenshots))} ${screenshots.length === 1 ? 'looks like a screenshot' : 'look like screenshots'}`, `${screenshots.length === 1 ? 'It has' : 'They have'} the tall shape of a phone screen and ${screenshots.length === 1 ? 'carries' : 'carry'} no camera details.`, retake(screenshots));
  }
  if (fromCamera.length) add('Photos', 'source_camera', 'pass', 'Taken with a phone camera', `${fromCamera.join('. ')}.`);
  if (noDetails.length) {
    add(
      'Photos',
      'source_unknown',
      'info',
      `No camera details on the ${named(noDetails)}`,
      `A photo taken with the phone camera carries the phone's make and the time. ${noDetails.length === 1 ? 'This one does' : 'These do'} not, so ${noDetails.length === 1 ? 'it' : 'they'} may be a download or a picture forwarded through WhatsApp, which removes the details. Photos taken in the iPhone app also arrive without them, so on its own this proves nothing. Look a little more closely.`,
    );
  }

  // ─── Identity ─────────────────────────────────────────
  const typedBirth = parseDate(typed.dateOfBirth);
  const idText = textOf('idFront') === undefined ? undefined : [textOf('idFront'), textOf('idBack')].filter(Boolean).join('\n');
  if (idText !== undefined) {
    if (unreadable(idText)) {
      add('Identity', 'id_read', 'fail', 'ID cannot be read', 'Almost no text was found in the photo. It may be blurry, too dark, or not an ID.', 'Your ID photo cannot be read. Please take a clear, well-lit photo of it.', true);
    } else {
      const want = ID_KINDS[typed.idType];
      const kinds = kindsIn(idText);
      if (want && kinds.includes(want)) add('Identity', 'id_type', 'pass', 'ID is the type the rider chose', `It reads as ${KIND_WORDS[want]}.`);
      else if (kinds.length) add('Identity', 'id_type', 'warn', 'ID is not the type the rider chose', `Rider chose ${typed.idType}, but the photo reads as ${list(kinds.map((k) => KIND_WORDS[k]))}.`);
      else add('Identity', 'id_type', 'warn', 'Could not tell what kind of ID this is', 'None of the usual wording was found on it. Look at the photo yourself.');

      checkName('Identity', 'id_name', 'ID', idText, 'Name does not match the ID', `The name you typed (${typed.fullName.trim()}) is not the name on your ID. Please type your name exactly as it appears on the ID.`);

      const dates = datesIn(idText);
      if (typedBirth) {
        const swapped = dates.some((d) => !d.short && d.y === typedBirth.y && d.d === typedBirth.m && d.m === typedBirth.d);
        if (dateIsPrinted(typedBirth, dates)) add('Identity', 'id_birth', 'pass', 'Date of birth is on the ID', `${formatDate(typedBirth)}.`);
        else if (!dates.length) add('Identity', 'id_birth', 'warn', 'No date could be read on the ID', `Rider typed ${formatDate(typedBirth)}. Compare it with the ID yourself.`);
        else if (swapped) add('Identity', 'id_birth', 'warn', 'Day and month of birth look swapped', `Rider typed ${formatDate(typedBirth)}. Dates on the ID: ${datesInWords(dates)}.`);
        else add('Identity', 'id_birth', 'fail', 'Date of birth is not on the ID', `Rider typed ${formatDate(typedBirth)}. Dates on the ID: ${datesInWords(dates)}.`, 'The date of birth you typed is not the one on your ID. Please enter it exactly as it appears on the ID.');
      }

      // Licences and passports print an expiry date, which is the latest date on them.
      const full = dates.filter((d) => !d.short);
      if ((want === 'drivers_licence' || want === 'passport') && full.length) {
        const latest = full.reduce((a, b) => (daysBetween(a, b) > 0 ? b : a));
        if (daysBetween(now, latest) < 0) add('Identity', 'id_expiry', 'warn', 'ID may have expired', `The latest date on it is ${formatDate(latest)}.`, 'Your ID looks expired. Please send an ID that is still valid.');
        else add('Identity', 'id_expiry', 'pass', 'ID is in date', `It shows a date in the future: ${formatDate(latest)}.`);
      }
    }
  }

  if (faces?.id?.count === 0) {
    add('Identity', 'id_face', 'warn', 'No face found on the ID', "The front of an ID shows the holder's photo, and none was found. It may be the wrong side, another kind of document, or too blurry.", 'Please send a clear photo of the front of your ID, with your photo on it visible.');
  }

  if (!typedBirth) {
    add('Identity', 'age', 'warn', 'Date of birth typed is not a real date', `Rider typed ${quote(typed.dateOfBirth)}.`, 'Please enter your date of birth as DD/MM/YYYY.');
  } else {
    const age = ageOn(typedBirth, now);
    if (age < 18) add('Identity', 'age', 'fail', 'Rider is under 18', `Born ${formatDate(typedBirth)}: ${age} years old.`, 'You must be 18 or older to deliver with Tunnel Express. If your date of birth was typed wrongly, please correct it.', true);
    else if (age > 80) add('Identity', 'age', 'warn', 'Date of birth looks wrong', `Born ${formatDate(typedBirth)}: ${age} years old.`);
    else add('Identity', 'age', 'pass', 'Rider is 18 or older', `${age} years old.`);
  }

  if (account.name.trim()) {
    const both = `Account is registered as ${quote(account.name)}, the name typed for the ID is ${quote(typed.fullName)}.`;
    if (compareNames(account.name, typed.fullName) === 'different') add('Identity', 'account_name', 'warn', 'Account is in a different name', both);
    else add('Identity', 'account_name', 'pass', 'Name matches the account', both);
  }
  if (account.bankAccountName) {
    const both = `Bank account is in the name ${quote(account.bankAccountName)}, the name typed for the ID is ${quote(typed.fullName)}.`;
    if (compareNames(account.bankAccountName, typed.fullName) === 'different') add('Identity', 'bank_name', 'warn', 'Payout bank account is in a different name', both);
    else add('Identity', 'bank_name', 'pass', 'Name matches the payout bank account', both);
  }

  // ─── Selfie ───────────────────────────────────────────
  // The checker's own count of faces is used when it looked at the selfie; otherwise the count from the rider's phone.
  const counted = faces?.selfie ? { faces: faces.selfie.count, by: 'The checker' } : reading && reading.selfieFaces !== null ? { faces: reading.selfieFaces, by: "The rider's phone" } : null;
  const selfieText = textOf('selfie');
  if (counted || selfieText !== undefined) {
    const retake = 'Your selfie must be a photo of your own face, taken now, with nothing covering it. Please take it again.';
    const text = selfieText ?? '';
    if (kindsIn(text).length || lettersAndDigits(text) >= 80) {
      // Plain only when it reads as an identity document: its wording, and enough text to be one. A lot of
      // other text may be a sign or a poster behind the rider, which a person should look at.
      const isDocument = kindsIn(text).length > 0 && lettersAndDigits(text) >= 40;
      add('Selfie', 'selfie', 'fail', 'Selfie looks like a document', `Printed text was found in it: ${quote(snippet(text, 80))}.`, retake, isDocument);
    } else if (counted?.faces === 0) {
      // Plain only when the checker itself looked and the rider's phone did not see a face either. A dark
      // or badly angled selfie can hide a face from one detector, so one voice alone is only a warning.
      const phoneSawOne = (reading?.selfieFaces ?? 0) > 0;
      const sure = faces?.selfie?.count === 0 && !phoneSawOne;
      const who = phoneSawOne ? "The checker found no face in it, though the rider's phone counted one" : `${counted.by} found no face in it`;
      add('Selfie', 'selfie', sure ? 'fail' : 'warn', 'No face found in the selfie', `${who}. It may not show a face, or the face is covered or too dark.`, retake, sure);
    } else if (counted && counted.faces > 1) {
      add('Selfie', 'selfie', 'warn', 'Selfie shows more than one face', `${counted.faces} faces were found. It is not clear which is the rider.`, 'Your selfie must show only you. Please take it again.');
    } else if (counted) {
      add('Selfie', 'selfie', 'pass', 'Selfie shows one face', selfieText === undefined ? 'One person.' : 'One person, and no document in the photo.');
    } else {
      add('Selfie', 'selfie', 'pass', 'Selfie is not a document', 'No printed text was found in it. Faces could not be counted, so look at the photo yourself.');
    }
  }

  // Is the selfie the person on the documents? The better of the ID and the permit counts: one of them may be old.
  let faceMatched = false;
  const selfieFile = sent('selfie')?.fingerprint;
  if (!faces) {
    add('Selfie', 'face', 'info', 'Compare the selfie with the ID photo yourself', 'The faces were not compared automatically this time. This step is still yours.');
  } else if (selfieFile && (selfieFile === sent('idFront')?.fingerprint || selfieFile === sent('permit')?.fingerprint)) {
    add('Selfie', 'face', 'info', 'Selfie was not compared with the ID photo', 'The selfie is the same file as one of the documents, so there is nothing to compare.');
  } else {
    const compared = [
      { doc: 'ID', score: faces.selfieVsId, width: faces.id?.width ?? null },
      { doc: 'permit', score: faces.selfieVsPermit, width: faces.permit?.width ?? null },
    ]
      .flatMap((c) => (c.score === null ? [] : [{ ...c, score: c.score }]))
      .sort((x, y) => y.score - x.score);
    const best = compared[0];
    if (!best) {
      const why = !faces.selfie ? 'The selfie could not be opened' : faces.selfie.count === 0 ? 'No face was found in the selfie' : 'No face was found on the ID or the permit';
      add('Selfie', 'face', 'info', 'Selfie could not be compared with the ID photo', `${why}. Compare them yourself.`);
    } else {
      const photos = compared.length > 1 ? 'ID or permit photo' : `${best.doc} photo`;
      const scale = `Likeness ${outOf100(best.score)} out of 100, where ${outOf100(SAME_PERSON)} or more is a match and under ${outOf100(DIFFERENT_PERSON)} is not.`;
      const other = compared[1] ? ` Against the ${compared[1].doc} photo it scored ${outOf100(compared[1].score)}.` : '';
      const small = best.width !== null && best.width < 40;
      const tiny = small ? ' The portrait on the document is very small in the photo, which makes the comparison less sure.' : '';
      const closer = small ? ' Please also take the photo of your ID from closer, so the ID fills the picture.' : '';
      if (best.score >= SAME_PERSON) {
        faceMatched = true;
        add('Selfie', 'face', 'pass', `Selfie matches the photo on the ${best.doc}`, `${scale}${other} Still glance at both photos before you approve.`);
      } else if (best.score >= DIFFERENT_PERSON) {
        add('Selfie', 'face', 'warn', `Not sure the selfie matches the ${photos}`, `${scale}${other} This one is too close to call. An old, small or faded document photo, or a changed look (beard, hair, weight, age), can cause it. Compare the photos yourself.${tiny}`);
      } else {
        add(
          'Selfie',
          'face',
          'warn',
          `Selfie does not look like the ${photos}`,
          `${scale}${other} A score this low usually means a different person, but a very old or poor document photo can cause it too. Compare the photos carefully before you decide.${tiny}`,
          `Your selfie could not be matched to the photo on your ID. Please take the selfie again in good light, facing the camera, without a cap or glasses. If the photo on your ID is very old, send a newer ID if you have one.${closer}`,
        );
      }
    }
  }

  // ─── Permit ───────────────────────────────────────────
  const typedExpiry = parseDate(typed.permitExpiry);
  if (!typedExpiry) add('Permit', 'permit_expiry_typed', 'warn', 'Permit expiry typed is not a real date', `Rider typed ${quote(typed.permitExpiry)}.`, 'Please enter your permit expiry date as DD/MM/YYYY.');

  const permitText = textOf('permit');
  if (permitText !== undefined) {
    if (unreadable(permitText)) {
      add('Permit', 'permit_read', 'fail', 'Permit cannot be read', 'Almost no text was found in the photo. It may be blurry, too dark, or not a permit.', 'Your permit photo cannot be read. Please take a clear, well-lit photo of it.', true);
    } else {
      const kinds = kindsIn(permitText);
      if (kinds.includes('drivers_licence')) add('Permit', 'permit_type', 'pass', "Permit reads as a driver's licence", 'The usual licence wording was found on it.');
      else if (/permit|rider|motor\s?cycle/i.test(permitText)) add('Permit', 'permit_type', 'pass', 'Permit reads as a rider permit', 'Permit wording was found on it.');
      else if (kinds.length) add('Permit', 'permit_type', 'fail', 'Permit photo is a different document', `It reads as ${list(kinds.map((k) => KIND_WORDS[k]))}, not a licence or permit.`, `The photo you sent as your permit is not a permit or licence. Please send a clear photo of your ${typed.permitType}.`);
      else add('Permit', 'permit_type', 'warn', 'Could not tell what kind of permit this is', 'No licence or permit wording was found on it. Look at the photo yourself.');

      const number = findCode(typed.permitNumber, permitText);
      if (number.match === 'same') add('Permit', 'permit_number', 'pass', 'Permit number is on the permit', `${quote(typed.permitNumber)} was found on it.`);
      else if (number.match === 'close') add('Permit', 'permit_number', 'warn', 'Permit number is one character off', number.seen ? `Rider typed ${quote(typed.permitNumber)}; the permit reads ${quote(number.seen)}.` : `${quote(typed.permitNumber)} matches the permit only if look-alike characters are swapped (O and 0, I and 1, S and 5, B and 8).`);
      else add('Permit', 'permit_number', 'fail', 'Permit number is not on the permit', `${quote(typed.permitNumber)} was not found in the photo.`, 'The permit number you typed is not the one on your permit. Please check it and type it exactly.');

      checkName('Permit', 'permit_name', 'permit', permitText, 'Permit is in another name', 'The permit you sent is in a different name from the one you typed. Please send your own permit.');

      const dates = datesIn(permitText);
      if (typedExpiry) {
        if (dateIsPrinted(typedExpiry, dates)) add('Permit', 'permit_expiry_read', 'pass', 'Expiry date is on the permit', `${formatDate(typedExpiry)}.`);
        else if (!dates.length) add('Permit', 'permit_expiry_read', 'warn', 'No date could be read on the permit', `Rider typed ${formatDate(typedExpiry)}. Compare it with the photo yourself.`);
        else add('Permit', 'permit_expiry_read', 'fail', 'Expiry date is not on the permit', `Rider typed ${formatDate(typedExpiry)}. Dates on the permit: ${datesInWords(dates)}.`, 'The expiry date you typed is not the one on your permit. Please check it.');
      }
    }
  }

  if (typedExpiry) {
    const days = daysBetween(now, typedExpiry);
    if (days < 0) add('Permit', 'permit_valid', 'fail', 'Permit has expired', `It expired on ${formatDate(typedExpiry)}.`, 'Your permit has expired. Please renew it and send the new one.', true);
    else if (days <= 30) add('Permit', 'permit_valid', 'warn', 'Permit expires soon', `It expires on ${formatDate(typedExpiry)}, in ${plural(days, 'day', 'days')}.`);
    else add('Permit', 'permit_valid', 'pass', 'Permit is in date', `Valid until ${formatDate(typedExpiry)}.`);
  }

  // ─── Vehicle ──────────────────────────────────────────
  const vehicleText = textOf('vehicle');
  if (!sent('vehicle')) {
    add('Vehicle', 'vehicle', 'info', 'No vehicle photo', 'The vehicle photo is optional, so the plate number was not checked against a photo.');
  } else if (vehicleText !== undefined) {
    const showPlate = 'Please send a photo of your vehicle with the number plate clearly visible.';
    const plate = findCode(typed.plateNumber, vehicleText);
    const seen = platesIn(vehicleText);
    if (plate.match === 'same') add('Vehicle', 'plate', 'pass', 'Plate number is in the photo', `${quote(typed.plateNumber)} was found in it.`);
    else if (plate.match === 'close') add('Vehicle', 'plate', 'warn', 'Plate number is one character off', plate.seen ? `Rider typed ${quote(typed.plateNumber)}; the photo reads ${quote(plate.seen)}.` : `${quote(typed.plateNumber)} matches the photo only if look-alike characters are swapped (O and 0, I and 1, S and 5, B and 8).`);
    else if (seen.length) add('Vehicle', 'plate', 'fail', 'Plate number does not match the photo', `Photo shows ${list(seen.map(quote))}, rider typed ${quote(typed.plateNumber)}.`, 'The plate number you typed is not the one in your vehicle photo. Please check it.');
    else add('Vehicle', 'plate', 'warn', 'No plate number could be read in the photo', `Rider typed ${quote(typed.plateNumber)}.`, showPlate);
  }

  // ─── Other riders ─────────────────────────────────────
  const plateKey = codeKey(typed.plateNumber);
  const permitKey = codeKey(typed.permitNumber);
  const idNumbers = idText ? idNumbersIn(idText) : [];
  const person = nameKey(typed.fullName);
  const mine = new Set(images.flatMap((i) => i.fingerprint ?? []));
  let seenElsewhere = 0;
  for (const other of others) {
    const found: string[] = [];
    if (plateKey.length >= 4 && codeKey(other.plateNumber) === plateKey) found.push('plate number');
    if (permitKey.length >= 4 && codeKey(other.permitNumber) === permitKey) found.push('permit number');
    if (other.idNumbers.some((n) => idNumbers.includes(n))) found.push('ID number');
    if (other.fingerprints.some((f) => mine.has(f))) found.push('photo file');
    if (found.length) {
      seenElsewhere++;
      add('Other riders', `duplicate_${seenElsewhere}`, 'fail', `Already used by another rider: ${other.riderName}`, `The same ${list(found)} ${found.length === 1 ? 'is' : 'are'} on ${other.riderName}'s account.`);
      continue;
    }
    const otherBirth = parseDate(other.dateOfBirth);
    if (person && nameKey(other.fullName) === person && typedBirth && otherBirth && sameDate(typedBirth, otherBirth)) {
      seenElsewhere++;
      add('Other riders', `duplicate_${seenElsewhere}`, 'warn', `Same name and date of birth as another rider: ${other.riderName}`, 'This may be one person with two accounts.');
    }
  }
  if (!seenElsewhere) add('Other riders', 'duplicates', 'pass', 'Not seen on any other rider', 'No other rider has the same plate, permit, ID number or photo files.');

  // ─── Verdict ──────────────────────────────────────────
  const fails = checks.filter((c) => c.result === 'fail').length;
  const warns = checks.filter((c) => c.result === 'warn').length;
  const documentsRead = Boolean(reading);
  const verdict: Verdict = fails ? 'PROBLEM' : warns || !documentsRead ? 'REVIEW' : 'CLEAR';
  let summary: string;
  if (fails) summary = `${plural(fails, 'problem', 'problems')} found${warns ? `, and ${plural(warns, 'more thing', 'more things')} to look at` : ''}.`;
  else if (warns) summary = `No clear problem, but ${plural(warns, 'thing needs', 'things need')} a look.`;
  else if (documentsRead) summary = faceMatched ? 'Everything typed was found on the documents, and the selfie matches the document photo.' : 'Everything typed was found on the documents. Compare the selfie with the ID photo, then decide.';
  else summary = 'The basic checks passed.';
  if (!documentsRead) summary += ' The photos themselves were not read, so compare them with the typed details yourself.';

  const messages = [...new Set(checks.filter((c) => c.result === 'fail' || c.result === 'warn').flatMap((c) => c.riderMessage ?? []))];
  const suggestedMessage = messages.length
    ? `We could not approve your documents yet. Please fix the following and send them again:\n${messages.map((m) => `• ${m}`).join('\n')}`
    : null;

  // What an automatic send-back says: only the plainly wrong things, so the rider is never told to fix
  // something the checker is unsure of.
  const plain = checks.filter((c) => c.clear);
  const plainMessages = [...new Set(plain.flatMap((c) => c.riderMessage ?? []))];
  const sendBack = plain.length
    ? { message: `We could not accept your documents. Please fix the following and send them again:\n${plainMessages.map((m) => `• ${m}`).join('\n')}`, checks: plain.map((c) => c.id) }
    : null;

  return {
    version: REPORT_VERSION,
    ranAt: input.now.toISOString(),
    verdict,
    summary,
    documentsRead,
    readerNote: documentsRead ? null : input.readerNote ?? null,
    checks,
    read: reading ? { id: idText ? snippet(idText, 700) : null, permit: permitText ? snippet(permitText, 700) : null, vehicle: vehicleText ? snippet(vehicleText, 300) : null } : null,
    faces,
    facesError: input.facesError ?? null,
    suggestedMessage,
    sendBack,
    fingerprints: Object.fromEntries(images.flatMap((i) => (i.fingerprint ? [[i.slot, i.fingerprint]] : []))),
    idNumbers,
  };
}
