import jwt from 'jsonwebtoken';
import prisma from './prisma';
import { config } from '../config';
import { SimplePdf } from './simplePdf';

/**
 * A rider's earnings report as a PDF file ("Download report" on the Paid Earnings tab).
 *
 * The app asks for a link (signed, good for ten minutes, for that rider only) and opens it in the
 * phone's browser, which saves the file. So the app needs no file library, and the link is no use
 * to anyone else once it has run out.
 */

const USE = 'earnings-report';
export const REPORT_LINK_MINUTES = 10;
// Its own key, made from the sign-in secret: a report link can never pass as a sign-in.
const key = () => `${config.jwt.secret}:${USE}`;

export const reportToken = (riderProfileId: string): string =>
  jwt.sign({ sub: riderProfileId, use: USE }, key(), { expiresIn: `${REPORT_LINK_MINUTES}m` });

/** The rider the link was made for, or null when it is not ours or has run out. */
export function riderOfReportToken(token: string): string | null {
  try {
    const claims = jwt.verify(token, key()) as { sub?: string; use?: string };
    return claims.use === USE && typeof claims.sub === 'string' ? claims.sub : null;
  } catch {
    return null;
  }
}

export type PaidMonth = { month: string; total: number; distanceKm: number; payouts: { id: string; date: Date; reference: string | null; amount: number; status: string }[] };

/** Money that has reached the rider, grouped by month ("2026-12"), newest first. */
export async function paidHistory(riderProfileId: string): Promise<{ totalPaid: number; history: PaidMonth[] }> {
  // Only money that has landed. A withdrawal that failed, or is still on its way, is not "paid".
  const payouts = await prisma.payout.findMany({ where: { riderProfileId, status: 'PAID' }, orderBy: { createdAt: 'desc' }, take: 100 });
  const totalPaid = payouts.reduce((s, p) => s + p.amount, 0);
  const groups: Record<string, PaidMonth> = {};
  const monthOf: Record<string, string> = {};
  for (const p of payouts) {
    const key = p.periodMonth || p.createdAt.toISOString().slice(0, 7);
    monthOf[p.id] = key;
    if (!groups[key]) groups[key] = { month: key, total: 0, distanceKm: 0, payouts: [] };
    groups[key].total += p.amount;
    groups[key].payouts.push({ id: p.id, date: p.createdAt, reference: p.reference, amount: p.amount, status: p.status });
  }
  // The distance ridden for the money in each payout, for the "Total Distance" column.
  if (payouts.length) {
    const km = await prisma.riderEarning.groupBy({
      by: ['payoutId'],
      where: { riderProfileId, payoutId: { in: payouts.map((p) => p.id) } },
      _sum: { distanceKm: true },
    });
    for (const row of km) {
      const key = row.payoutId ? monthOf[row.payoutId] : undefined;
      if (key) groups[key].distanceKm += row._sum.distanceKm ?? 0;
    }
    for (const g of Object.values(groups)) g.distanceKm = Math.round(g.distanceKm * 10) / 10;
  }
  return { totalPaid, history: Object.values(groups) };
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const money = (n: number) => `NGN ${Math.round(n).toLocaleString('en-NG')}`;

export async function earningsReportPdf(riderProfileId: string): Promise<{ file: Buffer; name: string } | null> {
  const profile = await prisma.riderProfile.findUnique({
    where: { id: riderProfileId },
    select: { user: { select: { firstName: true, lastName: true } } },
  });
  if (!profile) return null;
  const [{ totalPaid, history }, pending] = await Promise.all([
    paidHistory(riderProfileId),
    prisma.riderEarning.aggregate({ where: { riderProfileId, status: 'PENDING' }, _sum: { amount: true }, _count: { _all: true } }),
  ]);

  // Lagos time (an hour ahead of the server's clock), read with the UTC getters.
  const now = new Date(Date.now() + 60 * 60 * 1000);
  const year = now.getUTCFullYear();
  const byMonth = new Map(history.map((h) => [h.month, h]));
  // This year, January to December (a dash where nothing was paid), then any earlier months.
  const rows: { label: string; km: string; paid: string }[] = MONTHS.map((name, i) => {
    const hit = byMonth.get(`${year}-${String(i + 1).padStart(2, '0')}`);
    return { label: `${name} ${year}`, km: hit ? `${hit.distanceKm} km` : '-', paid: hit ? money(hit.total) : '-' };
  });
  for (const h of history) {
    const [y, m] = h.month.split('-').map(Number);
    if (y && y < year) rows.push({ label: `${MONTHS[(m || 1) - 1] ?? h.month} ${y}`, km: `${h.distanceKm} km`, paid: money(h.total) });
  }

  const pdf = new SimplePdf();
  const name = [profile.user.firstName, profile.user.lastName].filter(Boolean).join(' ').trim();
  pdf.text('Tunnel Express', pdf.left, { size: 20, font: 'bold' });
  pdf.down(22);
  pdf.text('Earnings report', pdf.left, { size: 13 });
  pdf.down(24);
  if (name) {
    pdf.text(`Rider: ${name}`, pdf.left);
    pdf.down(14);
  }
  pdf.text(`Made on ${now.getUTCDate()} ${MONTHS[now.getUTCMonth()]} ${year}`, pdf.left, { grey: true });
  pdf.down(28);

  pdf.text('Paid earnings', pdf.left, { size: 12, font: 'bold' });
  pdf.down(18);
  const col = { sn: pdf.left, month: pdf.left + 44, km: pdf.left + 330, paid: pdf.right };
  const head = () => {
    pdf.text('S/N', col.sn, { font: 'bold', size: 9, grey: true });
    pdf.text('Month', col.month, { font: 'bold', size: 9, grey: true });
    pdf.text('Total distance', col.km, { font: 'bold', size: 9, grey: true, align: 'right' });
    pdf.text('Earnings', col.paid, { font: 'bold', size: 9, grey: true, align: 'right' });
    pdf.down(8);
    pdf.rule();
    pdf.down(16);
  };
  head();
  rows.forEach((r, i) => {
    const before = pdf.y;
    pdf.room(24);
    if (pdf.y < before) head();
    pdf.text(String(i + 1), col.sn);
    pdf.text(r.label, col.month);
    pdf.text(r.km, col.km, { align: 'right' });
    pdf.text(r.paid, col.paid, { align: 'right' });
    pdf.down(18);
  });
  pdf.down(-8);
  pdf.rule(1);
  pdf.down(18);
  pdf.text('Total paid', col.month, { font: 'bold' });
  pdf.text(money(totalPaid), col.paid, { font: 'bold', align: 'right' });
  pdf.down(34);

  pdf.room(70);
  pdf.text('Not yet paid', pdf.left, { size: 12, font: 'bold' });
  pdf.down(18);
  const waiting = pending._count._all;
  pdf.text(`Earnings waiting to be paid: ${money(pending._sum.amount ?? 0)}, from ${waiting} ${waiting === 1 ? 'trip or bonus' : 'trips and bonuses'}`, pdf.left);
  pdf.down(30);
  pdf.text('This report lists the payouts Tunnel Express has recorded for this rider account.', pdf.left, { size: 8, grey: true });

  return { file: pdf.toBuffer(), name: `tunnel-express-earnings-${year}.pdf` };
}
