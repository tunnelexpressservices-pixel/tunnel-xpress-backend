import { ageOn, codeKey, compareNames, dateIsPrinted, datesIn, daysBetween, findCode, findName, formatDate, idNumbersIn, nameKey, parseDate, platesIn, sameDate, today, type PrintedDate } from './compare';
import { SLOT_NAMES, type LoadedImage, type Slot } from './images';
import type { Reading, VehicleKind } from './reader';

/**
 * Turns what was typed, what the photos show and what other riders submitted
 * into a list of checks the reviewer can read at a glance. No I/O here: the
 * decisions are plain code, so the same inputs always give the same report.
 *
 * The photos are read as text, so the question for each typed detail is
 * whether it can be found on the document.
 */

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
  account: { name: string; vehicleType: string; bankAccountName: string | null };
  /** One entry per photo the rider sent. */
  images: LoadedImage[];
  reading: Reading | null;
  readerNote?: string;
  others: OtherRider[];
  now: Date;
}

export interface Report {
  version: 2;
  ranAt: string;
  verdict: Verdict;
  summary: string;
  /** False when only the basic checks ran (photo reading off, or it failed). */
  documentsRead: boolean;
  readerNote: string | null;
  checks: Check[];
  /** The text read from each photo, so the reviewer can see what the checks were based on. */
  read: { id: string | null; permit: string | null; vehicle: string | null } | null;
  /** A ready-to-send message for the rider, built from the problems they can fix. */
  suggestedMessage: string | null;
  /** Kept so later submissions can be compared with this one. */
  fingerprints: Partial<Record<Slot, string>>;
  idNumbers: string[];
  /** Google Vision units this check used (the first 1,000 a month are free). */
  units?: number;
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
const VEHICLES: Record<string, { kinds: VehicleKind[]; words: string }> = {
  BIKE: { kinds: ['motorcycle'], words: 'a bike rider' },
  CAR: { kinds: ['car'], words: 'a car driver' },
  VAN: { kinds: ['van', 'truck'], words: 'a van driver' },
};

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
const datesInWords = (dates: PrintedDate[]) => list(dates.slice(0, 5).map((d) => (d.short ? `${formatDate(d).slice(0, -4)}’${String(d.y).slice(2)}` : formatDate(d))));

export function buildReport(input: ReportInput): Report {
  const { typed, account, images, reading, others } = input;
  const now = today(input.now);
  const checks: Check[] = [];
  const add = (group: Group, id: string, result: Result, title: string, detail: string, riderMessage?: string) =>
    checks.push({ id, group, title, result, detail, ...(riderMessage ? { riderMessage } : {}) });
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
      add('Photos', `file_${image.slot}`, 'fail', `${name} cannot be opened`, 'The file is missing or broken, so it could not be checked.', `Your ${inSentence(name)} did not upload properly. Please send it again.`);
    } else if (image.problem === 'not_ours') {
      broken++;
      add('Photos', `file_${image.slot}`, 'fail', `${name} was not uploaded through the app`, 'Its address points outside our storage, so it was not opened. This does not happen in normal use.');
    } else if (image.problem === 'not_an_image') {
      broken++;
      add('Photos', `file_${image.slot}`, 'fail', `${name} is not a photo`, 'The file is not a JPEG, PNG or WebP image.', `Your ${inSentence(name)} is not a photo. Please send a photo.`);
    }
  }
  if (!broken) add('Photos', 'files', 'pass', 'All photos open', `${plural(images.length, 'photo', 'photos')} received.`);
  for (const slot of reading?.failed ?? []) add('Photos', `read_${slot}`, 'warn', `${SLOT_NAMES[slot]} could not be read`, 'Google Vision could not process this photo. Check again, and look at it yourself.');

  const bySame = new Map<string, Slot[]>();
  for (const image of images) if (image.fingerprint) bySame.set(image.fingerprint, [...(bySame.get(image.fingerprint) ?? []), image.slot]);
  for (const slots of bySame.values()) {
    if (slots.length < 2) continue;
    const names = list(slots.map((s) => inSentence(SLOT_NAMES[s])));
    const licenceAsBoth = slots.length === 2 && slots.includes('idFront') && slots.includes('permit') && ID_KINDS[typed.idType] === 'drivers_licence';
    if (licenceAsBoth) add('Photos', 'same_photo', 'info', 'Same photo used for the ID and the permit', "That is fine here: the rider's driver's licence is both.");
    else add('Photos', 'same_photo', 'fail', 'Same photo used twice', `The ${names} are the exact same file.`, `You sent the same photo for your ${names}. Please send a separate photo for each.`);
  }

  // ─── Identity ─────────────────────────────────────────
  const typedBirth = parseDate(typed.dateOfBirth);
  const idText = textOf('idFront') === undefined ? undefined : [textOf('idFront'), textOf('idBack')].filter(Boolean).join('\n');
  if (idText !== undefined) {
    if (unreadable(idText)) {
      add('Identity', 'id_read', 'fail', 'ID cannot be read', 'Almost no text was found in the photo. It may be blurry, too dark, or not an ID.', 'Your ID photo cannot be read. Please take a clear, well-lit photo of it.');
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

  if (!typedBirth) {
    add('Identity', 'age', 'warn', 'Date of birth typed is not a real date', `Rider typed ${quote(typed.dateOfBirth)}.`, 'Please enter your date of birth as DD/MM/YYYY.');
  } else {
    const age = ageOn(typedBirth, now);
    if (age < 18) add('Identity', 'age', 'fail', 'Rider is under 18', `Born ${formatDate(typedBirth)}: ${age} years old.`);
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
  if (reading?.selfie) {
    const retake = 'Your selfie must be a photo of your own face, taken now, with nothing covering it. Please take it again.';
    const selfieText = textOf('selfie') ?? '';
    const { faces, blurred, dark } = reading.selfie;
    if (kindsIn(selfieText).length || lettersAndDigits(selfieText) >= 80) {
      add('Selfie', 'selfie', 'fail', 'Selfie looks like a document', `Printed text was found in it: ${quote(snippet(selfieText, 80))}.`, retake);
    } else if (!faces) {
      add('Selfie', 'selfie', 'fail', 'No face found in the selfie', 'The photo does not show a face, or the face is covered.', retake);
    } else if (faces > 1) {
      add('Selfie', 'selfie', 'warn', 'Selfie shows more than one face', `${faces} faces were found. It is not clear which is the rider.`, 'Your selfie must show only you. Please take it again.');
    } else {
      add('Selfie', 'selfie', 'pass', 'Selfie shows one face', 'One person, and no document in the photo.');
    }
    const poor = [...(blurred ? ['blurry'] : []), ...(dark ? ['too dark'] : [])];
    if (faces && poor.length) add('Selfie', 'selfie_quality', 'warn', 'Selfie is hard to see', `It is ${list(poor)}.`, `Your selfie is ${list(poor)}. Please take it again in good light.`);
  }
  add('Selfie', 'face', 'info', 'Compare the selfie with the ID photo yourself', 'The checker does not match faces. This step is still yours.');

  // ─── Permit ───────────────────────────────────────────
  const typedExpiry = parseDate(typed.permitExpiry);
  if (!typedExpiry) add('Permit', 'permit_expiry_typed', 'warn', 'Permit expiry typed is not a real date', `Rider typed ${quote(typed.permitExpiry)}.`, 'Please enter your permit expiry date as DD/MM/YYYY.');

  const permitText = textOf('permit');
  if (permitText !== undefined) {
    if (unreadable(permitText)) {
      add('Permit', 'permit_read', 'fail', 'Permit cannot be read', 'Almost no text was found in the photo. It may be blurry, too dark, or not a permit.', 'Your permit photo cannot be read. Please take a clear, well-lit photo of it.');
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
    if (days < 0) add('Permit', 'permit_valid', 'fail', 'Permit has expired', `It expired on ${formatDate(typedExpiry)}.`, 'Your permit has expired. Please renew it and send the new one.');
    else if (days <= 30) add('Permit', 'permit_valid', 'warn', 'Permit expires soon', `It expires on ${formatDate(typedExpiry)}, in ${plural(days, 'day', 'days')}.`);
    else add('Permit', 'permit_valid', 'pass', 'Permit is in date', `Valid until ${formatDate(typedExpiry)}.`);
  }

  // ─── Vehicle ──────────────────────────────────────────
  const vehicleText = textOf('vehicle');
  if (!sent('vehicle')) {
    add('Vehicle', 'vehicle', 'info', 'No vehicle photo', 'The vehicle photo is optional, so the plate number was not checked against a photo.');
  } else if (vehicleText !== undefined && reading?.vehicle) {
    const { kinds, anyVehicle } = reading.vehicle;
    const expected = VEHICLES[account.vehicleType];
    const showPlate = 'Please send a photo of your vehicle with the number plate clearly visible.';
    if (!anyVehicle) add('Vehicle', 'vehicle', 'warn', 'No vehicle could be made out in the photo', 'Look at the photo yourself.', showPlate);
    else if (expected && kinds.length && !kinds.some((k) => expected.kinds.includes(k))) add('Vehicle', 'vehicle', 'warn', 'Vehicle is not what the rider registered', `Registered as ${expected.words}, but the photo looks like a ${list(kinds)}.`);
    else add('Vehicle', 'vehicle', 'pass', 'Vehicle photo shows a vehicle', kinds.length ? `It looks like a ${kinds[0]}.` : 'A vehicle was found in the photo.');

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
  else if (documentsRead) summary = 'Everything typed was found on the documents. Compare the selfie with the ID photo, then decide.';
  else summary = 'The basic checks passed.';
  if (!documentsRead) summary += ' The photos themselves were not read, so compare them with the typed details yourself.';

  const messages = [...new Set(checks.filter((c) => c.result === 'fail' || c.result === 'warn').flatMap((c) => c.riderMessage ?? []))];
  const suggestedMessage = messages.length
    ? `We could not approve your documents yet. Please fix the following and send them again:\n${messages.map((m) => `• ${m}`).join('\n')}`
    : null;

  return {
    version: 2,
    ranAt: input.now.toISOString(),
    verdict,
    summary,
    documentsRead,
    readerNote: documentsRead ? null : input.readerNote ?? null,
    checks,
    read: reading ? { id: idText ? snippet(idText, 700) : null, permit: permitText ? snippet(permitText, 700) : null, vehicle: vehicleText ? snippet(vehicleText, 300) : null } : null,
    suggestedMessage,
    fingerprints: Object.fromEntries(images.flatMap((i) => (i.fingerprint ? [[i.slot, i.fingerprint]] : []))),
    idNumbers,
  };
}
