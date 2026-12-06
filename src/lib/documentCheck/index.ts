import type { Prisma } from '@prisma/client';
import { config } from '../../config';
import prisma from '../prisma';
import { emitNotification, notifyAdmins } from '../../socket';
import { findFaces, type FaceFindings, type FaceJob } from './faceCheck';
import { loadImage, type Slot } from './images';
import { NO_READING_NOTE, readingFromApp } from './reader';
import { buildReport, REPORT_VERSION, type OtherRider, type Report } from './report';

/**
 * Rider document checker.
 *
 * When a rider sends their verification, what their phone read from the photos
 * is compared with what they typed and with other riders' submissions, the
 * selfie is compared with the portrait on the documents, and a report is saved
 * for the admin.
 *
 * The checker advises: approving a rider is always a person's decision, and so
 * is sending back anything that needs judgement (a face that may not match, a
 * name read differently). The one thing it does alone is send back documents
 * that are plainly wrong (report.ts marks those checks `clear`), straight after
 * the rider submits them, so they never sit in the review list. It does that at
 * most twice in a row for a rider; the next submission goes to a person.
 */

export type { Report } from './report';

const fullName = (u: { firstName: string | null; lastName: string | null }) => [u.firstName, u.lastName].filter(Boolean).join(' ');

async function otherRiders(riderProfileId: string): Promise<OtherRider[]> {
  const rows = await prisma.riderVerification.findMany({
    where: { riderProfileId: { not: riderProfileId } },
    select: {
      fullName: true,
      dateOfBirth: true,
      plateNumber: true,
      permitNumber: true,
      checkReport: true,
      riderProfile: { select: { user: { select: { firstName: true, lastName: true } } } },
    },
  });
  return rows.map((r) => {
    const earlier = r.checkReport as Partial<Report> | null;
    return {
      riderName: fullName(r.riderProfile.user) || r.fullName,
      fullName: r.fullName,
      dateOfBirth: r.dateOfBirth,
      plateNumber: r.plateNumber,
      permitNumber: r.permitNumber,
      idNumbers: earlier?.idNumbers ?? [],
      fingerprints: Object.values(earlier?.fingerprints ?? {}),
    };
  });
}

/** The photos that show a face: the files are kept long enough to compare them. */
const FACE_PHOTOS: Slot[] = ['selfie', 'idFront', 'permit'];

/**
 * Sends plainly wrong documents back to the rider. Only for documents the rider has just sent
 * (`fresh`): a check that is run again later, by a reviewer or after an update, never changes a
 * rider's status.
 */
async function sendBackIfPlain(v: { id: string; riderProfileId: string; submittedAt: Date; status: string; autoSentBack: number }, report: Report, rider: { userId: string; name: string }): Promise<boolean> {
  const { autoSendBack, autoSendBackLimit } = config.documentCheck;
  if (!autoSendBack || !report.sendBack || v.status !== 'PENDING' || v.autoSentBack >= autoSendBackLimit) return false;

  const now = new Date();
  // Only if nothing changed meanwhile: a reviewer's decision, or newer documents, win.
  const moved = await prisma.riderVerification.updateMany({
    where: { id: v.id, submittedAt: v.submittedAt, status: 'PENDING' },
    data: { status: 'REJECTED', rejectionReason: report.sendBack.message, reviewedAt: now, autoSentBack: { increment: 1 }, autoSentBackAt: now },
  });
  if (moved.count !== 1) return false;
  await prisma.riderProfile.updateMany({
    where: { id: v.riderProfileId, verification: { is: { id: v.id, submittedAt: v.submittedAt, status: 'REJECTED' } } },
    data: { verificationStatus: 'REJECTED', isApproved: false, availability: 'OFFLINE' },
  });

  const time = v.autoSentBack + 1;
  const problems = report.checks.filter((c) => c.clear).map((c) => c.title);
  await emitNotification(rider.userId, { type: 'RIDER', title: 'Please fix your documents', body: report.sendBack.message });
  await notifyAdmins({
    type: 'RIDER',
    title: 'Documents sent back automatically',
    body: `${rider.name}'s documents were sent back without review (${time} of ${autoSendBackLimit}): ${problems.join('; ')}. ${time >= autoSendBackLimit ? 'Their next submission will come to you whatever it looks like.' : 'After one more, their next submission will come to you.'}`,
    data: { riderProfileId: v.riderProfileId },
  });
  return true;
}

async function check(riderProfileId: string, fresh: boolean): Promise<void> {
  const v = await prisma.riderVerification.findUnique({
    where: { riderProfileId },
    include: {
      riderProfile: {
        select: {
          userId: true,
          user: { select: { firstName: true, lastName: true } },
          payoutAccount: { select: { accountName: true } },
        },
      },
    },
  });
  if (!v) return;

  const sent: [Slot, string | null][] = [
    ['idFront', v.idFrontUrl],
    ['idBack', v.idBackUrl],
    ['selfie', v.selfieUrl],
    ['permit', v.permitUrl],
    ['vehicle', v.vehiclePhotoUrl],
  ];
  const images = await Promise.all(sent.flatMap(([slot, url]) => (url ? [loadImage(slot, url, FACE_PHOTOS.includes(slot))] : [])));
  const others = await otherRiders(riderProfileId);
  const reading = readingFromApp(v.photoReadings);

  const photo = (slot: Slot) => images.find((i) => i.slot === slot);
  // A licence sent as both the ID and the permit is one file, so it is looked at once.
  const permitIsTheId = Boolean(photo('permit')?.fingerprint) && photo('permit')?.fingerprint === photo('idFront')?.fingerprint;
  const job: FaceJob = { selfie: photo('selfie')?.bytes, idFront: photo('idFront')?.bytes, permit: permitIsTheId ? undefined : photo('permit')?.bytes };
  for (const image of images) delete image.bytes;

  const build = (faces: FaceFindings | null, facesError: string | null) =>
    buildReport({
      typed: v,
      account: {
        name: fullName(v.riderProfile.user),
        bankAccountName: v.riderProfile.payoutAccount?.accountName ?? null,
      },
      images,
      reading,
      readerNote: reading ? undefined : NO_READING_NOTE,
      faces,
      facesError,
      others,
      sentAt: v.submittedAt,
      now: new Date(),
    });
  // Saved only if the rider has not sent new documents meanwhile: a newer
  // submission queues its own check, and this result would describe the old one.
  const save = (report: Report) =>
    prisma.riderVerification.updateMany({
      where: { id: v.id, submittedAt: v.submittedAt },
      data: { checkReport: report as unknown as Prisma.InputJsonValue, checkVerdict: report.verdict, checkedAt: new Date() },
    });

  // The face comparison is the one heavy step. The report is saved without it first, so that if the
  // step ever brought the server down, this rider would not be checked again on every restart.
  if (job.selfie || job.idFront) await save(build(null, 'the comparison did not finish'));
  const { findings, error } = await findFaces(job);
  const report = build(findings, error);
  await save(report);
  if (fresh) await sendBackIfPlain(v, report, { userId: v.riderProfile.userId, name: fullName(v.riderProfile.user) || v.fullName });
}

// One check at a time, in the order they were asked for.
const waiting = new Set<string>();
// Riders whose waiting check is for documents they have just sent.
const justSent = new Set<string>();
let running: string | null = null;
let line: Promise<void> = Promise.resolve();

/**
 * Queues a check for this rider and returns straight away. `fresh` says the rider has just sent
 * these documents; only then may plainly wrong ones be sent back automatically.
 */
export function queueDocumentCheck(riderProfileId: string, { fresh = false }: { fresh?: boolean } = {}): void {
  if (fresh) justSent.add(riderProfileId);
  if (waiting.has(riderProfileId)) return;
  waiting.add(riderProfileId);
  line = line
    .then(() => {
      // Released before the work starts, so documents sent during the check queue a fresh one.
      waiting.delete(riderProfileId);
      running = riderProfileId;
      return check(riderProfileId, justSent.delete(riderProfileId));
    })
    .catch((err) => console.error('[document-check] failed:', err instanceof Error ? err.message : err))
    .finally(() => {
      running = null;
    });
}

export const isChecking = (riderProfileId: string) => waiting.has(riderProfileId) || running === riderProfileId;

/** Riders with documents that were never checked. */
export const uncheckedWhere: Prisma.RiderVerificationWhereInput = { checkedAt: null };

/** Queues every rider whose documents were never checked. Returns how many. */
export async function queueUnchecked(where: Prisma.RiderVerificationWhereInput = {}): Promise<number> {
  const rows = await prisma.riderVerification.findMany({ where: { ...uncheckedWhere, ...where }, select: { riderProfileId: true }, orderBy: { submittedAt: 'asc' } });
  rows.forEach((r) => queueDocumentCheck(r.riderProfileId));
  return rows.length;
}

/**
 * On start-up: check riders still waiting for a decision whose documents were
 * never checked, or were checked by an earlier version of the checker.
 */
export async function checkWaitingRiders(): Promise<void> {
  try {
    const pending = await prisma.riderVerification.findMany({
      where: { status: 'PENDING' },
      select: { riderProfileId: true, checkedAt: true, checkReport: true },
      orderBy: { submittedAt: 'asc' },
    });
    const due = pending.filter((p) => !p.checkedAt || (p.checkReport as Partial<Report> | null)?.version !== REPORT_VERSION);
    due.forEach((p) => queueDocumentCheck(p.riderProfileId));
    if (due.length) console.log(`[document-check] checking ${due.length} waiting rider(s)`);
  } catch (err) {
    console.error('[document-check] start-up sweep failed:', err instanceof Error ? err.message : err);
  }
}
