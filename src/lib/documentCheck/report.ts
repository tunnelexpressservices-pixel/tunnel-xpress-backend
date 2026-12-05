import { ageOn, codeKey, compareCodes, compareNames, daysBetween, formatDate, nameKey, parseDate, sameDate, today, type Ymd } from './compare';
import { SLOT_NAMES, type LoadedImage, type Slot } from './images';
import type { Reading } from './reader';

/**
 * Turns what was typed, what the photos show and what other riders submitted
 * into a list of checks the reviewer can read at a glance. No I/O here: the
 * decisions are plain code, so the same inputs always give the same report.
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
  idNumber: string | null;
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
  version: 1;
  ranAt: string;
  verdict: Verdict;
  summary: string;
  /** False when only the basic checks ran (no reader, or the reader failed). */
  documentsRead: boolean;
  readerNote: string | null;
  checks: Check[];
  /** What the photos say, for showing next to what the rider typed. */
  read: {
    id: { kind: string; name: string | null; dateOfBirth: string | null; number: string | null; expiry: string | null };
    permit: { kind: string; name: string | null; number: string | null; expiry: string | null; classes: string | null };
    vehicle: { kind: string; plate: string | null; colour: string | null } | null;
  } | null;
  /** A ready-to-send message for the rider, built from the problems they can fix. */
  suggestedMessage: string | null;
  /** Kept so later submissions can be compared with this one. */
  fingerprints: Partial<Record<Slot, string>>;
  idNumber: string | null;
  reader?: { model: string; inputTokens: number; outputTokens: number };
}

// What each choice in the app accepts.
const ID_KINDS: Record<string, Reading['id']['kind'][]> = {
  'National ID (NIN)': ['national_id_card', 'nin_slip'],
  'Voters ID': ['voters_card'],
  "Driver's License": ['drivers_licence'],
  'International Passport': ['international_passport'],
};
const PERMIT_KINDS: Record<string, Reading['permit']['kind'][]> = {
  "Driver's License": ['drivers_licence'],
  'Rider Permit': ['riders_permit'],
  'Motorcycle License': ['drivers_licence', 'riders_permit'],
};
const VEHICLES: Record<string, { kinds: NonNullable<Reading['vehicle']>['kind'][]; words: string }> = {
  BIKE: { kinds: ['motorcycle', 'scooter'], words: 'a bike rider' },
  CAR: { kinds: ['car'], words: 'a car driver' },
  VAN: { kinds: ['van', 'truck'], words: 'a van driver' },
};

type Problem = Reading['id']['problems'][number];
const FAKE: Partial<Record<Problem, string>> = { looks_edited: 'looks edited', sample_or_specimen: 'is marked as a sample' };
const COPY: Partial<Record<Problem, string>> = {
  photo_of_a_screen: 'a photo of a screen, not the real thing',
  photocopy_or_printout: 'a photocopy or printout, not the real thing',
};
const POOR: Partial<Record<Problem, string>> = {
  blurry: 'blurry',
  too_dark: 'too dark',
  glare: 'covered by glare',
  cut_off: 'cut off at the edge',
  partly_covered: 'partly covered',
};

const list = (items: string[]) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const quote = (s: string) => `“${s.trim()}”`;
/** For the middle of a sentence: "Selfie" → "selfie", but "ID (front)" stays as it is. */
const inSentence = (name: string) => (name.startsWith('ID') ? name : name[0].toLowerCase() + name.slice(1));
const isoToWords = (iso: string | null) => {
  const d = parseDate(iso);
  return d ? formatDate(d) : iso;
};

export function buildReport(input: ReportInput): Report {
  const { typed, account, images, reading, others } = input;
  const now = today(input.now);
  const checks: Check[] = [];
  const add = (group: Group, id: string, result: Result, title: string, detail: string, riderMessage?: string) =>
    checks.push({ id, group, title, result, detail, ...(riderMessage ? { riderMessage } : {}) });
  const sent = (slot: Slot) => images.find((i) => i.slot === slot);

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

  const bySame = new Map<string, Slot[]>();
  for (const image of images) if (image.fingerprint) bySame.set(image.fingerprint, [...(bySame.get(image.fingerprint) ?? []), image.slot]);
  for (const slots of bySame.values()) {
    if (slots.length < 2) continue;
    const names = list(slots.map((s) => inSentence(SLOT_NAMES[s])));
    const licenceAsBoth = slots.length === 2 && slots.includes('idFront') && slots.includes('permit') && ID_KINDS[typed.idType]?.includes('drivers_licence');
    if (licenceAsBoth) add('Photos', 'same_photo', 'info', 'Same photo used for the ID and the permit', "That is fine here: the rider's driver's licence is both.");
    else add('Photos', 'same_photo', 'fail', 'Same photo used twice', `The ${names} are the exact same file.`, `You sent the same photo for your ${names}. Please send a separate photo for each.`);
  }

  if (reading) {
    const photos: { name: string; problems: Problem[]; notes: string }[] = [
      { name: 'ID', ...reading.id },
      { name: 'Selfie', ...reading.selfie },
      { name: 'Permit', ...reading.permit },
      ...(reading.vehicle ? [{ name: 'Vehicle photo', ...reading.vehicle }] : []),
    ];
    let flagged = 0;
    for (const photo of photos) {
      const note = photo.notes ? ` ${photo.notes}` : '';
      const key = photo.name.toLowerCase().replace(/\W+/g, '_');
      const lower = inSentence(photo.name);
      const direct = photo.name === 'Selfie' ? 'Your selfie must be taken directly with your camera, not a photo of a screen or of another photo. Please take it again.' : `Your ${lower} must be a direct photo of the real thing, not a screen or a photocopy. Please take it again.`;
      const fake = photo.problems.flatMap((p) => FAKE[p] ?? []);
      const copy = photo.problems.flatMap((p) => COPY[p] ?? []);
      const poor = photo.problems.flatMap((p) => POOR[p] ?? []);
      if (fake.length) add('Photos', `genuine_${key}`, 'fail', `${photo.name} may not be genuine`, `It ${list(fake)}.${note}`);
      if (copy.length) add('Photos', `direct_${key}`, 'warn', `${photo.name} is not a direct photo`, `It is ${list(copy)}.${fake.length ? '' : note}`, direct);
      if (poor.length) add('Photos', `quality_${key}`, 'warn', `${photo.name} is hard to see`, `It is ${list(poor)}.${fake.length || copy.length ? '' : note}`, `Your ${lower} is ${list(poor)}. Please take a clear, well-lit photo with everything in view.`);
      flagged += fake.length + copy.length + poor.length;
    }
    if (!flagged) add('Photos', 'quality', 'pass', 'Photos are clear and direct', 'No sign of screens, photocopies or editing.');
  }

  // ─── Identity ─────────────────────────────────────────
  const typedBirth = parseDate(typed.dateOfBirth);
  if (reading) {
    const id = reading.id;
    const accepted = ID_KINDS[typed.idType];
    const realId = id.kind !== 'not_an_id' && id.kind !== 'unreadable';
    if (id.kind === 'not_an_id') {
      add('Identity', 'id_type', 'fail', 'ID photo is not an ID', `It shows ${id.kind_in_words}.`, `The photo you sent as your ID is not an ID. Please send a clear photo of your ${typed.idType}.`);
    } else if (id.kind === 'unreadable') {
      add('Identity', 'id_type', 'fail', 'ID cannot be read', id.notes || 'Nothing on it is legible.', 'Your ID photo cannot be read. Please take a clear, well-lit photo of it.');
    } else if (accepted && !accepted.includes(id.kind)) {
      add('Identity', 'id_type', 'warn', 'ID is not the type the rider chose', `Rider chose ${typed.idType}, but the photo shows ${id.kind_in_words}.`);
    } else {
      add('Identity', 'id_type', 'pass', 'ID is the type the rider chose', `The photo shows ${id.kind_in_words}.`);
    }

    if (realId) {
      if (!id.full_name) {
        add('Identity', 'id_name', 'warn', 'Name on the ID could not be read', `Rider typed ${quote(typed.fullName)}. Compare it with the ID yourself.`);
      } else {
        const match = compareNames(id.full_name, typed.fullName);
        const both = `ID says ${quote(id.full_name)}, rider typed ${quote(typed.fullName)}.`;
        if (match === 'same') add('Identity', 'id_name', 'pass', 'Name matches the ID', both);
        else if (match === 'close') add('Identity', 'id_name', 'warn', 'Name is slightly different from the ID', both);
        else add('Identity', 'id_name', 'fail', 'Name does not match the ID', both, `The name you typed (${typed.fullName.trim()}) is not the name on your ID. Please type your name exactly as it appears on the ID.`);
      }

      const readBirth = parseDate(id.date_of_birth);
      if (!readBirth) {
        add('Identity', 'id_birth', 'warn', 'Date of birth on the ID could not be read', `Rider typed ${quote(typed.dateOfBirth)}. Compare it with the ID yourself.`);
      } else if (typedBirth) {
        const both = `ID says ${formatDate(readBirth)}, rider typed ${formatDate(typedBirth)}.`;
        const swapped = readBirth.y === typedBirth.y && readBirth.d === typedBirth.m && readBirth.m === typedBirth.d;
        if (sameDate(readBirth, typedBirth)) add('Identity', 'id_birth', 'pass', 'Date of birth matches the ID', `${formatDate(readBirth)}.`);
        else if (swapped) add('Identity', 'id_birth', 'warn', 'Day and month of birth look swapped', both);
        else add('Identity', 'id_birth', 'fail', 'Date of birth does not match the ID', both, 'The date of birth you typed is not the one on your ID. Please enter it exactly as it appears on the ID.');
      }

      const expiry = parseDate(id.expiry_date);
      if (expiry && daysBetween(now, expiry) < 0) add('Identity', 'id_expiry', 'fail', 'ID has expired', `It expired on ${formatDate(expiry)}.`, 'Your ID has expired. Please send an ID that is still valid.');
      else if (expiry) add('Identity', 'id_expiry', 'pass', 'ID is in date', `Valid until ${formatDate(expiry)}.`);

      if (sent('idBack')) {
        if (id.back === 'same_document') add('Identity', 'id_back', 'pass', 'Back of the ID matches the front', 'Both photos are of the same document.');
        else if (id.back === 'different_document') add('Identity', 'id_back', 'fail', 'Back photo is not the back of this ID', 'The front and back photos show different documents.', 'The back photo you sent is not the back of your ID. Please send the back of the same ID.');
        else add('Identity', 'id_back', 'info', 'Back of the ID', 'Could not tell whether it belongs to the same document. Look at it yourself.');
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
  if (reading) {
    const retake = 'Your selfie must be a photo of your own face, taken now, with nothing covering it. Please take it again.';
    const note = reading.selfie.notes;
    switch (reading.selfie.kind) {
      case 'one_person_live':
        add('Selfie', 'selfie', 'pass', 'Selfie shows one person', 'A direct photo with the face visible.');
        break;
      case 'a_document':
        add('Selfie', 'selfie', 'fail', 'Selfie is a photo of a document', note || 'The rider sent a document instead of a photo of themselves.', retake);
        break;
      case 'a_photo_or_screen':
        add('Selfie', 'selfie', 'fail', 'Selfie is a photo of another photo or a screen', note || 'It is not a direct photo of a person.', retake);
        break;
      case 'face_hidden':
        add('Selfie', 'selfie', 'fail', 'Face is hidden in the selfie', note || 'The face cannot be seen.', retake);
        break;
      case 'no_person':
        add('Selfie', 'selfie', 'fail', 'Selfie does not show a person', note || 'There is no person in the photo.', retake);
        break;
      case 'several_people':
        add('Selfie', 'selfie', 'warn', 'Selfie shows more than one person', note || 'It is not clear which person is the rider.', 'Your selfie must show only you. Please take it again.');
        break;
      default:
        add('Selfie', 'selfie', 'warn', 'Selfie is unclear', note || 'Could not tell what the photo shows.', retake);
    }
  }
  const noPortrait = reading && reading.id.kind !== 'not_an_id' && reading.id.kind !== 'unreadable' && !reading.id.shows_holder_photo;
  if (noPortrait) add('Selfie', 'face', 'warn', 'The ID has no photo of its holder', 'There is nothing to compare the selfie with. Ask for an ID that carries a photo.');
  else add('Selfie', 'face', 'info', 'Compare the selfie with the ID photo yourself', 'The checker does not match faces. This step is still yours.');

  // ─── Permit ───────────────────────────────────────────
  const typedExpiry = parseDate(typed.permitExpiry);
  let readExpiry: Ymd | null = null;
  if (!typedExpiry) add('Permit', 'permit_expiry_typed', 'warn', 'Permit expiry typed is not a real date', `Rider typed ${quote(typed.permitExpiry)}.`, 'Please enter your permit expiry date as DD/MM/YYYY.');

  if (reading) {
    const permit = reading.permit;
    const accepted = PERMIT_KINDS[typed.permitType];
    const realPermit = permit.kind !== 'not_a_permit' && permit.kind !== 'unreadable';
    if (permit.kind === 'not_a_permit') {
      add('Permit', 'permit_type', 'fail', 'Permit photo is not a permit', `It shows ${permit.kind_in_words}.`, `The photo you sent as your permit is not a permit or licence. Please send a clear photo of your ${typed.permitType}.`);
    } else if (permit.kind === 'unreadable') {
      add('Permit', 'permit_type', 'fail', 'Permit cannot be read', permit.notes || 'Nothing on it is legible.', 'Your permit photo cannot be read. Please take a clear, well-lit photo of it.');
    } else if (permit.kind === 'learners_permit') {
      add('Permit', 'permit_type', 'warn', "This is a learner's permit", `The photo shows ${permit.kind_in_words}.`);
    } else if (accepted && !accepted.includes(permit.kind)) {
      add('Permit', 'permit_type', 'warn', 'Permit is not the type the rider chose', `Rider chose ${typed.permitType}, but the photo shows ${permit.kind_in_words}.`);
    } else {
      add('Permit', 'permit_type', 'pass', 'Permit is the type the rider chose', `The photo shows ${permit.kind_in_words}.`);
    }

    if (realPermit) {
      if (!permit.number) {
        add('Permit', 'permit_number', 'warn', 'Permit number could not be read', `Rider typed ${quote(typed.permitNumber)}. Compare it with the photo yourself.`);
      } else {
        const match = compareCodes(permit.number, typed.permitNumber);
        const both = `Permit shows ${quote(permit.number)}, rider typed ${quote(typed.permitNumber)}.`;
        if (match === 'same') add('Permit', 'permit_number', 'pass', 'Permit number matches', both);
        else if (match === 'close') add('Permit', 'permit_number', 'warn', 'Permit number is one character off', both);
        else add('Permit', 'permit_number', 'fail', 'Permit number does not match', both, 'The permit number you typed is not the one on your permit. Please check it and type it exactly.');
      }

      if (!permit.full_name) {
        add('Permit', 'permit_name', 'warn', 'Name on the permit could not be read', `It should be ${quote(typed.fullName)}. Compare it with the photo yourself.`);
      } else {
        // Against the name on the ID when it was read: the question is whether both documents belong to one person.
        const idName = reading.id.full_name;
        const match = compareNames(permit.full_name, idName ?? typed.fullName);
        const both = idName ? `Permit says ${quote(permit.full_name)}, ID says ${quote(idName)}.` : `Permit says ${quote(permit.full_name)}, rider typed ${quote(typed.fullName)}.`;
        if (match === 'same') add('Permit', 'permit_name', 'pass', "Permit is in the rider's name", both);
        else if (match === 'close') add('Permit', 'permit_name', 'warn', 'Name on the permit is slightly different', both);
        else add('Permit', 'permit_name', 'fail', 'Permit is in another name', both, 'The permit you sent is in a different name from your ID. Please send your own permit.');
      }

      readExpiry = parseDate(permit.expiry_date);
      if (!readExpiry) {
        add('Permit', 'permit_expiry_read', 'warn', 'Expiry date on the permit could not be read', `Rider typed ${quote(typed.permitExpiry)}. Compare it with the photo yourself.`);
      } else if (typedExpiry && !sameDate(readExpiry, typedExpiry)) {
        add('Permit', 'permit_expiry_read', 'fail', 'Permit expiry date does not match', `Permit shows ${formatDate(readExpiry)}, rider typed ${formatDate(typedExpiry)}.`, 'The expiry date you typed is not the one on your permit. Please check it.');
      }
    }
  }

  const expiry = readExpiry ?? typedExpiry;
  if (expiry) {
    const days = daysBetween(now, expiry);
    if (days < 0) add('Permit', 'permit_valid', 'fail', 'Permit has expired', `It expired on ${formatDate(expiry)}.`, 'Your permit has expired. Please renew it and send the new one.');
    else if (days <= 30) add('Permit', 'permit_valid', 'warn', 'Permit expires soon', `It expires on ${formatDate(expiry)}, in ${plural(days, 'day', 'days')}.`);
    else add('Permit', 'permit_valid', 'pass', 'Permit is in date', `Valid until ${formatDate(expiry)}.`);
  }

  // ─── Vehicle ──────────────────────────────────────────
  if (!sent('vehicle')) {
    add('Vehicle', 'vehicle', 'info', 'No vehicle photo', 'The vehicle photo is optional, so the plate number was not checked against a photo.');
  } else if (reading?.vehicle) {
    const vehicle = reading.vehicle;
    const expected = VEHICLES[account.vehicleType];
    const shown = `a ${vehicle.kind}`;
    if (vehicle.kind === 'no_vehicle') {
      add('Vehicle', 'vehicle', 'fail', 'Vehicle photo does not show a vehicle', vehicle.notes || 'There is no vehicle in the photo.', 'The vehicle photo you sent does not show your vehicle. Please send a photo of it with the number plate visible.');
    } else if (vehicle.kind === 'unclear') {
      add('Vehicle', 'vehicle', 'warn', 'Vehicle in the photo is unclear', vehicle.notes || 'Could not tell what kind of vehicle it is.');
    } else if (expected && !expected.kinds.includes(vehicle.kind)) {
      add('Vehicle', 'vehicle', 'warn', 'Vehicle is not what the rider registered', `Registered as ${expected.words}, but the photo shows ${shown}.`);
    } else {
      add('Vehicle', 'vehicle', 'pass', 'Vehicle matches the registration', `The photo shows ${shown}${vehicle.colour ? ` (${vehicle.colour.toLowerCase()})` : ''}.`);
    }

    if (vehicle.kind !== 'no_vehicle') {
      if (!vehicle.plate_number) {
        add('Vehicle', 'plate', 'warn', 'Plate number cannot be seen in the photo', `Rider typed ${quote(typed.plateNumber)}.`, 'The number plate is not visible in your vehicle photo. Please send a photo that shows it clearly.');
      } else {
        const match = compareCodes(vehicle.plate_number, typed.plateNumber);
        const both = `Photo shows ${quote(vehicle.plate_number)}, rider typed ${quote(typed.plateNumber)}.`;
        if (match === 'same') add('Vehicle', 'plate', 'pass', 'Plate number matches the photo', both);
        else if (match === 'close') add('Vehicle', 'plate', 'warn', 'Plate number is one character off', both);
        else add('Vehicle', 'plate', 'fail', 'Plate number does not match the photo', both, 'The plate number you typed is not the one in your vehicle photo. Please check it.');
      }
    }
  }

  // ─── Other riders ─────────────────────────────────────
  const plate = codeKey(typed.plateNumber);
  const permitNo = codeKey(typed.permitNumber);
  const idNo = reading?.id.id_number ? codeKey(reading.id.id_number) : '';
  const person = nameKey(typed.fullName);
  const mine = new Set(images.flatMap((i) => i.fingerprint ?? []));
  let seen = 0;
  for (const other of others) {
    const found: string[] = [];
    if (plate.length >= 4 && codeKey(other.plateNumber) === plate) found.push('plate number');
    if (permitNo.length >= 4 && codeKey(other.permitNumber) === permitNo) found.push('permit number');
    if (idNo.length >= 6 && other.idNumber && codeKey(other.idNumber) === idNo) found.push('ID number');
    if (other.fingerprints.some((f) => mine.has(f))) found.push('photo file');
    if (found.length) {
      seen++;
      add('Other riders', `duplicate_${seen}`, 'fail', `Already used by another rider: ${other.riderName}`, `The same ${list(found)} ${found.length === 1 ? 'is' : 'are'} on ${other.riderName}'s account.`);
      continue;
    }
    const otherBirth = parseDate(other.dateOfBirth);
    if (person && nameKey(other.fullName) === person && typedBirth && otherBirth && sameDate(typedBirth, otherBirth)) {
      seen++;
      add('Other riders', `duplicate_${seen}`, 'warn', `Same name and date of birth as another rider: ${other.riderName}`, 'This may be one person with two accounts.');
    }
  }
  if (!seen) add('Other riders', 'duplicates', 'pass', 'Not seen on any other rider', 'No other rider has the same plate, permit, ID number or photo files.');

  // ─── Verdict ──────────────────────────────────────────
  const fails = checks.filter((c) => c.result === 'fail').length;
  const warns = checks.filter((c) => c.result === 'warn').length;
  const documentsRead = Boolean(reading);
  const verdict: Verdict = fails ? 'PROBLEM' : warns || !documentsRead ? 'REVIEW' : 'CLEAR';
  let summary: string;
  if (fails) summary = `${plural(fails, 'problem', 'problems')} found${warns ? `, and ${plural(warns, 'more thing', 'more things')} to look at` : ''}.`;
  else if (warns) summary = `No clear problem, but ${plural(warns, 'thing needs', 'things need')} a look.`;
  else if (documentsRead) summary = 'Everything matches. Compare the selfie with the ID photo, then decide.';
  else summary = 'The basic checks passed.';
  if (!documentsRead) summary += ' The documents themselves were not read, so compare them with the typed details yourself.';

  const messages = [...new Set(checks.filter((c) => c.result === 'fail' || c.result === 'warn').flatMap((c) => c.riderMessage ?? []))];
  const suggestedMessage = messages.length
    ? `We could not approve your documents yet. Please fix the following and send them again:\n${messages.map((m) => `• ${m}`).join('\n')}`
    : null;

  return {
    version: 1,
    ranAt: input.now.toISOString(),
    verdict,
    summary,
    documentsRead,
    readerNote: documentsRead ? null : input.readerNote ?? null,
    checks,
    read: reading
      ? {
          id: { kind: reading.id.kind_in_words, name: reading.id.full_name, dateOfBirth: isoToWords(reading.id.date_of_birth), number: reading.id.id_number, expiry: isoToWords(reading.id.expiry_date) },
          permit: { kind: reading.permit.kind_in_words, name: reading.permit.full_name, number: reading.permit.number, expiry: isoToWords(reading.permit.expiry_date), classes: reading.permit.vehicle_classes },
          vehicle: reading.vehicle ? { kind: reading.vehicle.kind, plate: reading.vehicle.plate_number, colour: reading.vehicle.colour } : null,
        }
      : null,
    suggestedMessage,
    fingerprints: Object.fromEntries(images.flatMap((i) => (i.fingerprint ? [[i.slot, i.fingerprint]] : []))),
    idNumber: reading?.id.id_number ?? null,
  };
}
