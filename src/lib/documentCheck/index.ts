import type { Prisma } from '@prisma/client';
import prisma from '../prisma';
import { loadImage, type Slot } from './images';
import { readDocuments, readerConnected } from './reader';
import { buildReport, type OtherRider, type Report } from './report';

/**
 * Rider document checker.
 *
 * When a rider sends their verification, the photos are opened, read, compared
 * with what the rider typed and with other riders' submissions, and a report
 * is saved for the admin. The checker only advises: approving or sending the
 * rider back stays a human decision.
 */

export type { Report } from './report';
export { readerConnected } from './reader';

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
      idNumber: earlier?.idNumber ?? null,
      fingerprints: Object.values(earlier?.fingerprints ?? {}),
    };
  });
}

async function check(riderProfileId: string): Promise<void> {
  const v = await prisma.riderVerification.findUnique({
    where: { riderProfileId },
    include: {
      riderProfile: {
        select: {
          vehicleType: true,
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
  const images = await Promise.all(sent.flatMap(([slot, url]) => (url ? [loadImage(slot, url)] : [])));
  const [read, others] = await Promise.all([readDocuments(images), otherRiders(riderProfileId)]);

  const report = buildReport({
    typed: v,
    account: {
      name: fullName(v.riderProfile.user),
      vehicleType: v.riderProfile.vehicleType,
      bankAccountName: v.riderProfile.payoutAccount?.accountName ?? null,
    },
    images,
    reading: read.reading,
    readerNote: read.note,
    others,
    now: new Date(),
  });
  if (read.model && read.usage) report.reader = { model: read.model, ...read.usage };

  // Saved only if the rider has not sent new documents meanwhile: a newer
  // submission queues its own check, and this result would describe the old one.
  await prisma.riderVerification.updateMany({
    where: { id: v.id, submittedAt: v.submittedAt },
    data: { checkReport: report as unknown as Prisma.InputJsonValue, checkVerdict: report.verdict, checkedAt: new Date() },
  });
}

// One check at a time, in the order they were asked for.
const waiting = new Set<string>();
let running: string | null = null;
let line: Promise<void> = Promise.resolve();

/** Queues a check for this rider and returns straight away. */
export function queueDocumentCheck(riderProfileId: string): void {
  if (waiting.has(riderProfileId)) return;
  waiting.add(riderProfileId);
  line = line
    .then(() => {
      // Released before the work starts, so documents sent during the check queue a fresh one.
      waiting.delete(riderProfileId);
      running = riderProfileId;
      return check(riderProfileId);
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
 * never checked, or were checked before the reader was connected.
 */
export async function checkWaitingRiders(): Promise<void> {
  try {
    const pending = await prisma.riderVerification.findMany({
      where: { status: 'PENDING' },
      select: { riderProfileId: true, checkedAt: true, checkReport: true },
      orderBy: { submittedAt: 'asc' },
    });
    const due = pending.filter((p) => !p.checkedAt || (readerConnected() && (p.checkReport as Partial<Report> | null)?.documentsRead === false));
    due.forEach((p) => queueDocumentCheck(p.riderProfileId));
    if (due.length) console.log(`[document-check] checking ${due.length} waiting rider(s)`);
  } catch (err) {
    console.error('[document-check] start-up sweep failed:', err instanceof Error ? err.message : err);
  }
}
