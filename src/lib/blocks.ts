import prisma from './prisma';

/**
 * One person has blocked another from the delivery chat. It works both ways: neither can write to
 * the other, and the two are never put together on a new order. A delivery already under way goes on.
 */
export async function blockBetween(a: string | null | undefined, b: string | null | undefined) {
  if (!a || !b) return { blocked: false, byA: false };
  const rows = await prisma.userBlock.findMany({
    where: { OR: [{ blockerId: a, blockedId: b }, { blockerId: b, blockedId: a }] },
    select: { blockerId: true },
  });
  return { blocked: rows.length > 0, byA: rows.some((r) => r.blockerId === a) };
}

/** Everyone this person has blocked or been blocked by. */
export async function blockedWith(userId: string): Promise<string[]> {
  const rows = await prisma.userBlock.findMany({
    where: { OR: [{ blockerId: userId }, { blockedId: userId }] },
    select: { blockerId: true, blockedId: true },
  });
  return [...new Set(rows.map((r) => (r.blockerId === userId ? r.blockedId : r.blockerId)))];
}
