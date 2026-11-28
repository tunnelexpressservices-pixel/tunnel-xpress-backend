import type { Prisma } from '@prisma/client';
import prisma from './prisma';
import { emitNotification } from '../socket';

export const REFERRAL_BONUS = 1000;

/** Label shown on a rider's earnings line for a referral reward. */
export const REFERRAL_EARNING_LABEL = 'Referral bonus';

/**
 * Called right after a delivery becomes DELIVERED — once for the customer and
 * once for the rider who delivered it. If that person joined with a referral
 * code and this is their FIRST completed delivery, the referral completes and
 * BOTH people are rewarded (the app promises "you both earn ₦1,000"):
 *   - a customer gets delivery credit in their wallet ("Pay with Coupon earned");
 *   - a rider gets a "Referral bonus" line in their earnings, paid out together
 *     with their delivery earnings (riders cannot spend wallet credit).
 *
 * Never throws: a referral problem must not stop a delivery from completing.
 */
export async function maybeRewardReferral(userId: string, as: 'CUSTOMER' | 'RIDER'): Promise<void> {
  try {
    const referral = await prisma.referral.findFirst({
      where: { referredId: userId, status: { not: 'COMPLETED' } },
    });
    if (!referral) return;

    // Count includes the delivery that just completed — 1 means it's the first.
    const completed = as === 'RIDER'
      ? await prisma.delivery.count({ where: { rider: { userId }, status: 'DELIVERED' } })
      : await prisma.delivery.count({ where: { customerId: userId, status: 'DELIVERED' } });
    if (completed > 1) return;

    const paid = await prisma.$transaction(async (tx) => {
      // Claim the referral first. Only one caller can flip it to COMPLETED, so
      // two deliveries finishing at the same moment can never pay twice.
      const claimed = await tx.referral.updateMany({
        where: { id: referral.id, status: { not: 'COMPLETED' } },
        data: { status: 'COMPLETED', isPaid: true, bonusAmount: REFERRAL_BONUS, completedAt: new Date() },
      });
      if (claimed.count !== 1) return false;
      await credit(tx, referral.referrerId);
      await credit(tx, referral.referredId);
      return true;
    });
    if (!paid) return;

    const amount = `₦${REFERRAL_BONUS.toLocaleString()}`;
    emitNotification(referral.referrerId, {
      type: 'REFERRAL',
      title: 'Referral reward earned',
      body: `Your friend completed their first delivery — you've earned ${amount}.`,
    });
    emitNotification(referral.referredId, {
      type: 'REFERRAL',
      title: 'Welcome reward earned',
      body: `You completed your first delivery — you've earned ${amount} for joining with a referral code.`,
    });
  } catch (err) {
    console.error('[referral] reward failed for', userId, err);
  }
}

/** Pay one person their bonus in the form they can actually use. */
async function credit(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  const rider = await tx.riderProfile.findUnique({ where: { userId }, select: { id: true } });
  if (rider) {
    await tx.riderEarning.create({
      data: { riderProfileId: rider.id, amount: REFERRAL_BONUS, label: REFERRAL_EARNING_LABEL },
    });
    return;
  }
  await tx.wallet.upsert({
    where: { userId },
    create: { userId, balance: REFERRAL_BONUS },
    update: { balance: { increment: REFERRAL_BONUS } },
  });
}
