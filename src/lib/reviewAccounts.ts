import prisma from './prisma';

/**
 * The two sign-ins given to Google's and Apple's reviewers, one customer and one rider.
 *
 * They work on the live service, so they are kept apart from everyone else on it:
 *  - an order made by the review customer is shown to the review rider only, and rings nobody else;
 *  - the review rider is shown no real customer's order (they carry addresses and phone numbers);
 *  - staff are not told about a review order, and cannot give it to a real rider by mistake;
 *  - the review rider needs no wallet money, so the whole delivery can be tried with no payment.
 *
 * REVIEW_ACCOUNTS on the server is a comma-separated list of emails; "off" treats them like anyone.
 */
const EMAILS = (process.env.REVIEW_ACCOUNTS ?? 'customer@test.com,rider@test.com')
  .split(',')
  .map((e) => e.trim().toLowerCase())
  .filter((e) => e.includes('@'));

const KEEP_FOR = 5 * 60_000;
let known: { ids: string[]; until: number } | null = null;

export async function reviewIds(): Promise<string[]> {
  if (!EMAILS.length) return [];
  if (known && known.until > Date.now()) return known.ids;
  const rows = await prisma.user.findMany({ where: { email: { in: EMAILS } }, select: { id: true } });
  known = { ids: rows.map((r) => r.id), until: Date.now() + KEEP_FOR };
  return known.ids;
}

export async function isReviewUser(userId: string | null | undefined): Promise<boolean> {
  return !!userId && (await reviewIds()).includes(userId);
}
