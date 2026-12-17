/**
 * The rider's wallet ("Your Commission Wallet Balance"): money a rider pays in, from which the
 * company takes its commission on orders where the customer paid the rider directly.
 *
 * How it fits together (the group's decision of 8 Dec 2026, the designer's notes of 10 Dec 2026):
 *  - A customer may choose "Pay after delivery". Nothing is paid in the app: they pay the rider,
 *    by cash or transfer, when the package arrives. Such an order is marked (lib/payMarks.ts).
 *  - A rider chooses how they are paid:
 *      "Get Paid As You Go": takes those orders. The customer pays them; our commission comes out
 *        of this wallet when the order is delivered. They must have funded the wallet first.
 *      "Daily Payment": takes only orders paid for in the app. Their part of each fee is kept for
 *        them and paid to their bank account (the earnings and payouts that already existed).
 *    A rider who has chosen nothing yet is treated as before the wallet existed: app-paid orders only.
 *    Orders paid for in the app go to every rider, whatever they chose: nothing changes for those.
 *  - To accept a pay-the-rider order, the wallet must cover that order's commission on top of the
 *    commission of any such orders the rider already has on the road.
 *  - The commission is taken when the order is DELIVERED, once: the entry's reference is fixed per
 *    delivery (WFEE_<id>), so the database refuses a second one. It is taken even if that leaves
 *    the wallet below zero (two orders accepted in the same moment can do that): the delivery has
 *    happened and the commission is owed. A wallet below what an order needs accepts nothing more.
 *
 * Same two tables as the customer wallet (`funded_wallets`, `wallet_entries`); the rider's choice
 * is kept in `defaultTiming`. Off unless PAY_RIDER=on (config.payRider).
 */
import { Prisma } from '@prisma/client';
import prisma from './prisma';
import { AppError } from './errors';
import { config } from '../config';
import { riderShareOf } from './commission';
import { commissionWaivedAt } from './promotions';
import { isReviewUser } from './reviewAccounts';
import { QUICK_AMOUNTS, ensureWallet, naira } from './customerWallet';
import { DAILY_PAYMENT, IS_PAY_RIDER, PAY_AS_YOU_GO, PAY_RIDER, metaOf } from './payMarks';
import { emitNotification } from '../socket';

export { PAY_RIDER, PAY_AS_YOU_GO, DAILY_PAYMENT, IS_PAY_RIDER, isPayRider } from './payMarks';

export const RIDER_OPTIONS = [PAY_AS_YOU_GO, DAILY_PAYMENT] as const;
export type RiderOption = (typeof RIDER_OPTIONS)[number];
/** No card for riders (the design): transfers only. */
export const RIDER_TOP_UP_METHODS = ['BANK_TRANSFER', 'OPAY', 'USSD'] as const;

/** Orders one customer may have looking for a rider at a time without having paid anything. */
export const MAX_OPEN_PAY_RIDER = 3;

const ON_THE_ROAD = ['RIDER_ASSIGNED', 'PICKED_UP', 'IN_TRANSIT'] as const;
export const feeRef = (deliveryId: string) => `WFEE_${deliveryId}`;

/** Refuses when riders have no wallet yet (see config.payRider). */
export function requireRiderWallet(): void {
  if (!config.payRider.enabled) throw new AppError('The rider wallet is not open yet.', 503);
}

/** The company's part of a delivery fee at today's commission, in whole naira. */
export const commissionOf = (totalFee: number | null | undefined): number =>
  Math.max(0, Math.round(totalFee ?? 0) - riderShareOf(totalFee));

const optionOf = (saved: string | null | undefined): RiderOption | null =>
  saved === PAY_AS_YOU_GO || saved === DAILY_PAYMENT ? saved : null;

/** Commission still to come out for the pay-the-rider orders this rider has on the road. */
async function committed(riderProfileId: string): Promise<number> {
  const open = await prisma.delivery.findMany({
    where: { riderId: riderProfileId, status: { in: [...ON_THE_ROAD] }, ...IS_PAY_RIDER },
    select: { totalFee: true },
  });
  return open.reduce((total, d) => total + commissionOf(d.totalFee), 0);
}

/** Where a rider stands: what they chose, and what their wallet can still cover. */
export async function riderStanding(userId: string, riderProfileId: string | null) {
  const [wallet, held] = await Promise.all([
    prisma.fundedWallet.findUnique({ where: { userId }, select: { balance: true, defaultTiming: true } }),
    riderProfileId ? committed(riderProfileId) : Promise.resolve(0),
  ]);
  const balance = wallet?.balance ?? 0;
  return { option: optionOf(wallet?.defaultTiming), balance, committed: held, available: balance - held };
}

/** What the rider's app shows on My Wallet, and uses for its banners. */
export async function riderWalletSummary(userId: string) {
  await ensureWallet(userId);
  const profile = await prisma.riderProfile.findUnique({ where: { userId }, select: { id: true } });
  const [standing, lastFee, lastDeposit] = await Promise.all([
    riderStanding(userId, profile?.id ?? null),
    prisma.walletEntry.findFirst({ where: { userId, kind: 'FEE', status: 'SUCCESS' }, orderBy: { createdAt: 'desc' }, select: { amount: true } }),
    prisma.walletEntry.findFirst({ where: { userId, kind: 'DEPOSIT', status: 'SUCCESS' }, orderBy: { createdAt: 'desc' }, select: { amount: true } }),
  ]);
  const { option } = standing;
  return {
    role: 'RIDER' as const,
    balance: standing.balance,
    currency: 'NGN',
    /** Commission of pay-the-rider orders already on the road, and what is left after it. */
    committed: standing.committed,
    available: standing.available,
    // Only a rider who is paid by customers needs money here.
    low: option === PAY_AS_YOU_GO && standing.available < config.payRider.lowBalance,
    lowBalance: config.payRider.lowBalance,
    lastTripCommission: lastFee?.amount ?? null,
    lastDeposit: lastDeposit?.amount ?? null,
    commissionPercent: config.commissionPercent,
    defaultPayment: {
      saved: !!option,
      option,
      label: option === DAILY_PAYMENT ? 'Daily payment' : option === PAY_AS_YOU_GO ? 'Pay as you go' : 'Not set',
    },
    topUp: { min: config.customerWallet.minTopUp, max: config.customerWallet.maxTopUp, quickAmounts: QUICK_AMOUNTS, methods: RIDER_TOP_UP_METHODS },
    // Whether earnings are sent to the bank by themselves every night. Not yet: that is the
    // withdrawals work, which is switched off. Until then payouts go out as they did before.
    dailyPayment: { automatic: false },
  };
}

export async function saveRiderOption(userId: string, option: RiderOption) {
  await prisma.fundedWallet.upsert({
    where: { userId },
    update: { defaultTiming: option, defaultMethod: null },
    create: { userId, defaultTiming: option },
  });
  return riderWalletSummary(userId);
}

/** Whether this rider is shown pay-the-rider orders at all. */
export const takesPayRider = (standing: { option: RiderOption | null }): boolean =>
  config.payRider.enabled && standing.option === PAY_AS_YOU_GO;

/**
 * May this rider take this pay-the-rider order? Throws, with words for whoever is asking (the rider
 * accepting, or an admin assigning), when not. 402 = the wallet is short; never 409, which the
 * rider's app reads as "another rider took it".
 */
export async function assertCanTake(rider: { id: string; userId: string }, order: { totalFee: number }, by: 'rider' | 'admin'): Promise<void> {
  if (!config.payRider.enabled) {
    throw new AppError(by === 'rider' ? 'This order is no longer available.' : 'Orders paid to the rider directly are switched off.', 400);
  }
  if (await isReviewUser(rider.userId)) return; // a store reviewer's test: no wallet needed
  const standing = await riderStanding(rider.userId, rider.id);
  if (standing.option !== PAY_AS_YOU_GO) {
    throw new AppError(
      by === 'rider'
        ? 'On this order the customer pays the rider directly. Choose "Get Paid As You Go" in My Wallet to take orders like it.'
        : 'This rider has not chosen to be paid by customers directly, so cannot take this order.',
      403,
    );
  }
  // On a no-commission day (lib/promotions.ts) nothing will be taken for this order.
  const fee = (await commissionWaivedAt(new Date()).catch(() => false)) ? 0 : commissionOf(order.totalFee);
  if (standing.available < fee) {
    const short = fee - Math.max(0, standing.available);
    throw new AppError(
      by === 'rider'
        ? `Your wallet balance is too low for this order. Add at least ${naira(short)} to your wallet to accept it.`
        : `This rider's wallet cannot cover the ${naira(fee)} commission on this order.`,
      402,
    );
  }
}

/**
 * A pay-the-rider order has been delivered: the customer has paid the rider, so the company's
 * commission comes out of the rider's wallet and the order counts as paid. Once only, however often
 * it is called. Returns the commission taken, or null when it had been taken before.
 */
export async function chargeCommission(delivery: { id: string; orderTag: string; totalFee: number; deliveredAt?: Date | null }, riderUserId: string): Promise<number | null> {
  const now = new Date();
  // "Zero Commission Weekend" (lib/promotions.ts): a trip completed on such a day is recorded as
  // settled with nothing taken. Judged by when it was delivered, so the safety net below agrees.
  const review = await isReviewUser(riderUserId).catch(() => false);
  const waived = review || (await commissionWaivedAt(delivery.deliveredAt ?? now).catch(() => false));
  const fee = waived ? 0 : commissionOf(delivery.totalFee);
  let balance = 0;
  try {
    balance = await prisma.$transaction(async (tx) => {
      await tx.walletEntry.create({
        data: { userId: riderUserId, kind: 'FEE', status: 'SUCCESS', amount: fee, reference: feeRef(delivery.id), deliveryId: delivery.id, orderTag: delivery.orderTag },
      });
      const wallet = await tx.fundedWallet.upsert({
        where: { userId: riderUserId },
        update: { balance: { decrement: fee } },
        create: { userId: riderUserId, balance: -fee },
      });
      const payment = await tx.payment.findUnique({ where: { deliveryId: delivery.id }, select: { id: true, metadata: true } });
      if (payment) {
        await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: 'SUCCESS',
            metadata: { ...(metaOf(payment) as Prisma.InputJsonObject), collectedBy: 'RIDER', commission: fee, riderUserId },
          },
        });
      }
      await tx.delivery.updateMany({ where: { id: delivery.id, paidAt: null }, data: { paidAt: now } });
      return wallet.balance;
    });
  } catch (err) {
    // The commission for this delivery is already on record: nothing more to take.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return null;
    throw err;
  }

  if (review) return 0;
  if (waived) {
    emitNotification(riderUserId, {
      type: 'PAYMENT',
      title: 'Zero Commission Weekend',
      body: `No commission was taken for trip ${delivery.orderTag}: you keep everything the customer paid you.`,
      data: { deliveryId: delivery.id },
    }).catch(() => {});
    return 0;
  }
  emitNotification(riderUserId, {
    type: 'PAYMENT',
    title: 'Fee deducted',
    body: `A commission of ${naira(fee)} for trip ${delivery.orderTag} has been deducted from your wallet.`,
    data: { deliveryId: delivery.id, action: { label: 'Open wallet', variant: 'purple', route: '/rider/wallet' } },
  }).catch(() => {});
  if (balance < config.payRider.lowBalance) {
    emitNotification(riderUserId, {
      type: 'PAYMENT',
      title: 'Wallet balance is low',
      body: `Your wallet has ${naira(balance)} left. Fund it to keep accepting orders where the customer pays you directly.`,
      data: { action: { label: 'Fund your wallet', variant: 'purple', route: '/rider/wallet/fund' } },
    }).catch(() => {});
  }
  return fee;
}

/**
 * Safety net, run by the timer in lib/orderPayment.ts: a pay-the-rider order that is delivered but
 * whose commission is not on record (the server stopped between the two steps, say) is charged here.
 */
export async function chargeMissedCommissions(): Promise<number> {
  const missed = await prisma.delivery.findMany({
    where: { status: 'DELIVERED', riderId: { not: null }, payment: { is: { status: 'PENDING', metadata: { path: ['timing'], equals: PAY_RIDER } } } },
    select: { id: true, orderTag: true, totalFee: true, deliveredAt: true, rider: { select: { userId: true } } },
    take: 20,
  });
  let charged = 0;
  for (const d of missed) {
    if (!d.rider?.userId) continue;
    if ((await chargeCommission(d, d.rider.userId)) !== null) charged++;
  }
  return charged;
}

/**
 * What goes on the rider's earning for an order: for a pay-the-rider order the rider already has
 * the money, so it is recorded as paid and never enters what the company owes them.
 */
export const earningMark = (direct: boolean) => (direct ? { status: 'PAID' as const, paidAt: new Date() } : {});
