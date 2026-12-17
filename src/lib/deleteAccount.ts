import prisma from './prisma';
import { AppError } from './errors';
import { naira } from './customerWallet';
import { removePhotos } from './photoStore';
import { isReviewUser } from './reviewAccounts';
import { notifyAdmins, signOutEverywhere } from '../socket';

/**
 * Deleting an account, from the app (Settings, Privacy, Delete My Account).
 *
 * Removed for good: who the person is (name, email, phone, photo, password), saved addresses and
 * cards, the NIN check, and for a rider the ID, selfie, permit and vehicle photos with everything
 * typed beside them, the bank account and the last known position. The photo files go too.
 * Kept, with no name on them: deliveries, their messages, payments, earnings and support
 * conversations, which are our books and the record for a dispute (said in the privacy policy).
 */
const UNDER_WAY = ['PAID', 'FINDING_RIDER', 'RIDER_ASSIGNED', 'PICKED_UP', 'IN_TRANSIT'] as const;

export type DeleteResult = { deleted: true } | { deleted: false; code: 'MONEY_LEFT'; message: string };

export async function deleteAccount(userId: string, giveUpMoney: boolean): Promise<DeleteResult> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      email: true, phone: true, avatarUrl: true,
      fundedWallet: { select: { balance: true } },
      riderProfile: {
        select: {
          id: true,
          verification: { select: { idFrontUrl: true, idBackUrl: true, selfieUrl: true, permitUrl: true, vehiclePhotoUrl: true } },
        },
      },
    },
  });
  if (!user) throw new AppError('Account not found', 404);
  const rider = user.riderProfile;

  // Somebody is waiting for a package: that has to end first.
  const open = await prisma.delivery.findFirst({
    where: { status: { in: [...UNDER_WAY] }, OR: [{ customerId: userId }, ...(rider ? [{ riderId: rider.id }] : [])] },
    select: { orderTag: true, customerId: true, status: true },
  });
  if (open) {
    const canCancel = open.customerId === userId && (open.status === 'FINDING_RIDER' || open.status === 'PAID');
    throw new AppError(
      canCancel
        ? `Your order ${open.orderTag} is still open. Cancel it first, then delete your account.`
        : `Your delivery ${open.orderTag} is still under way. You can delete your account as soon as it is finished.`,
      409,
    );
  }

  // The stores' reviewers share these two sign-ins: emptied, but left working for the next one.
  if (await isReviewUser(userId)) {
    await prisma.$transaction([
      prisma.savedLocation.deleteMany({ where: { userId } }),
      prisma.savedCard.deleteMany({ where: { userId } }),
      prisma.notification.deleteMany({ where: { userId } }),
      prisma.userBlock.deleteMany({ where: { OR: [{ blockerId: userId }, { blockedId: userId }] } }),
    ]);
    signOutEverywhere(userId);
    return { deleted: true };
  }

  if (!giveUpMoney) {
    const owed = rider
      ? await prisma.riderEarning.aggregate({ where: { riderProfileId: rider.id, status: { not: 'PAID' } }, _sum: { amount: true } })
      : null;
    const inWallet = Math.max(0, Math.round(user.fundedWallet?.balance ?? 0));
    const earnings = Math.max(0, Math.round(owed?._sum.amount ?? 0));
    if (inWallet + earnings > 0) {
      const what = [inWallet ? `${naira(inWallet)} in your wallet` : '', earnings ? `${naira(earnings)} in earnings we have not paid out yet` : ''].filter(Boolean).join(' and ');
      return {
        deleted: false,
        code: 'MONEY_LEFT',
        message: `You still have ${what}. Once your account is deleted we can no longer tell that it was yours. To get it back, contact Support before you delete.`,
      };
    }
  }

  const contacts = [user.email, user.phone].filter((c): c is string => !!c);
  await prisma.$transaction([
    prisma.delivery.updateMany({ where: { customerId: userId, status: { in: ['DRAFT', 'PENDING_PAYMENT'] } }, data: { status: 'CANCELLED', cancelledAt: new Date() } }),
    prisma.savedLocation.deleteMany({ where: { userId } }),
    prisma.savedCard.deleteMany({ where: { userId } }),
    prisma.notification.deleteMany({ where: { userId } }),
    prisma.userSettings.deleteMany({ where: { userId } }),
    prisma.customerVerification.deleteMany({ where: { userId } }),
    prisma.userBlock.deleteMany({ where: { OR: [{ blockerId: userId }, { blockedId: userId }] } }),
    prisma.oTP.deleteMany({ where: { identifier: { in: contacts } } }),
    ...(rider
      ? [
          prisma.riderVerification.deleteMany({ where: { riderProfileId: rider.id } }),
          prisma.riderPayoutAccount.deleteMany({ where: { riderProfileId: rider.id } }),
          prisma.riderProfile.update({
            where: { id: rider.id },
            data: {
              plateNumber: null, vehicleColor: null, licenseNumber: null, currentLat: null, currentLng: null, lastLocationAt: null,
              availability: 'OFFLINE', isApproved: false, verificationStatus: 'NONE',
            },
          }),
        ]
      : []),
    prisma.user.update({
      where: { id: userId },
      data: {
        email: null, phone: null, firstName: 'Deleted', lastName: 'User', avatarUrl: null, passwordHash: null,
        isEmailVerified: false, isPhoneVerified: false, isActive: false,
      },
    }),
  ]);
  signOutEverywhere(userId);

  // The files themselves, in the background: the person need not wait for it.
  const v = rider?.verification;
  void removePhotos([user.avatarUrl, v?.idFrontUrl, v?.idBackUrl, v?.selfieUrl, v?.permitUrl, v?.vehiclePhotoUrl])
    .then((failed) => {
      if (!failed) return;
      console.error(`[deleteAccount] ${failed} photo(s) of deleted account ${userId} could not be removed from storage`);
      return notifyAdmins({
        type: 'SYSTEM',
        title: 'Photos of a deleted account are still stored',
        body: `${failed} photo(s) could not be removed from the photo storage. Account number: ${userId}.`,
      });
    })
    .catch((err) => console.error('[deleteAccount] removing photos failed:', err instanceof Error ? err.message : err));

  return { deleted: true };
}
