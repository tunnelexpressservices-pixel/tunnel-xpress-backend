/**
 * The customer wallet: money a customer pays in and spends on deliveries.
 *
 * Two balances, never mixed:
 *  - the wallet balance (this file, table `funded_wallets`): money the customer paid in;
 *  - the coupon balance (table `wallets`): referral rewards and coupon refunds, earned not paid in.
 *
 * What the wallet does:
 *  - Top-up: the customer pays through Paystack: by card, or by a transfer (from their bank app, their
 *    Opay app, or their bank's USSD code) to an account number that Paystack makes for that one
 *    payment. Because the number belongs to one payment, we know whose money arrived, and the wallet
 *    is credited by itself. The credit happens once Paystack says the money is in: asked by the app
 *    (`confirmTopUp`) or told by Paystack's webhook (`creditTopUp`). Whichever comes first credits;
 *    the other finds it done.
 *  - Pay before delivery with the wallet: the fee is taken at once (`payDeliveryFromWallet`), and
 *    comes back to the wallet if the order is cancelled (`refundToWallet`).
 *
 * "Pay after delivery" is NOT a matter for the customer's wallet (the designer, 10 Dec 2026): the
 * customer pays the rider directly, by cash or transfer, and the company's commission is taken from
 * the RIDER's wallet (lib/riderWallet.ts, which keeps its money in the same two tables and uses the
 * top-up and history code here). Nothing here holds or charges customer money for it.
 *
 * Every movement has one row in `wallet_entries`. A delivery's rows have fixed references
 * (WPAY_<id>, WREF_<id>), so the database itself refuses to charge or refund one delivery twice.
 */
import crypto from 'crypto';
import { Prisma } from '@prisma/client';
import prisma from './prisma';
import { AppError } from './errors';
import { config } from '../config';
import { FAKE_PAYMENTS, chargeBankTransfer, initializePaystackTransaction, verifyPaystackTransaction } from './paystackCharges';
import { emitNotification } from '../socket';

export const AFTER_DELIVERY = 'AFTER_DELIVERY';
export const BEFORE_DELIVERY = 'BEFORE_DELIVERY';
/**
 * "Pay after delivery" is open only when config.payRider is on. While it is not, the app is told so
 * (it shows the choice as "Coming soon") and such an order is refused with this.
 */
export const PAY_RIDER_CLOSED_MESSAGE = 'Paying the rider directly is not open yet. Please choose Pay Before Delivery for now.';
/** `Payment.metadata.source` of a payment made with wallet money (the method is WALLET, as for coupons). */
export const FUNDED = 'FUNDED';

/** Every wallet top-up reference starts with this, so a payment message can be told apart at a glance. */
const TOP_UP_PREFIX = 'WTP_';
export const isTopUpRef = (reference: string) => reference.startsWith(TOP_UP_PREFIX);

export const TOP_UP_METHODS = ['CARD', 'BANK_TRANSFER', 'OPAY', 'USSD'] as const;
export type TopUpMethod = (typeof TOP_UP_METHODS)[number];
export const DEFAULT_METHODS = ['WALLET_BALANCE', 'CARD', 'BANK_TRANSFER', 'OPAY', 'COUPON'] as const;
export type DefaultMethod = (typeof DEFAULT_METHODS)[number];
export const QUICK_AMOUNTS = [1000, 2000, 5000, 10000, 20000];

type Tx = Prisma.TransactionClient;
type PaymentMeta = { metadata?: Prisma.JsonValue | null } | null | undefined;

export const naira = (amount: number) => `₦${Math.round(amount).toLocaleString('en-NG')}`;
export const payRef = (deliveryId: string) => `WPAY_${deliveryId}`;
export const refundRef = (deliveryId: string) => `WREF_${deliveryId}`;

/** Refuses when the wallet is switched off (see config.customerWallet). */
export function requireWallet(): void {
  if (!config.customerWallet.enabled) throw new AppError('The wallet is not open yet. Please pay another way for now.', 503);
}

function metaOf(payment: PaymentMeta): Record<string, unknown> {
  const m = payment?.metadata;
  return m && typeof m === 'object' && !Array.isArray(m) ? (m as Record<string, unknown>) : {};
}
/** A payment made (or to be made) with wallet money, not coupon balance. */
export const isFunded = (payment: PaymentMeta): boolean => metaOf(payment).source === FUNDED;
/** The same metadata with the wallet mark added; what was there (the timing) is kept. */
export const fundedMeta = (payment: PaymentMeta, extra: Record<string, string> = {}): Prisma.InputJsonObject => ({
  ...(metaOf(payment) as Prisma.InputJsonObject),
  ...extra,
  source: FUNDED,
});

export function ensureWallet(userId: string, db: Tx | typeof prisma = prisma) {
  return db.fundedWallet.upsert({ where: { userId }, update: {}, create: { userId } });
}

/** "Wallet Balance" when the saved choice spends the wallet, otherwise "Pay as you go". */
function defaultLabel(timing: string | null, method: string | null): string {
  return timing !== AFTER_DELIVERY && method === 'WALLET_BALANCE' ? 'Wallet Balance' : 'Pay as you go';
}

/** What the app shows on My Wallet. */
export async function walletSummary(userId: string) {
  const [wallet, coupon] = await Promise.all([
    ensureWallet(userId),
    prisma.wallet.findUnique({ where: { userId }, select: { balance: true } }),
  ]);
  return {
    balance: wallet.balance,
    couponBalance: coupon?.balance ?? 0,
    currency: 'NGN',
    defaultPayment: {
      saved: !!wallet.defaultTiming,
      timing: wallet.defaultTiming ?? BEFORE_DELIVERY,
      method: wallet.defaultMethod,
      label: defaultLabel(wallet.defaultTiming, wallet.defaultMethod),
    },
    topUp: { min: config.customerWallet.minTopUp, max: config.customerWallet.maxTopUp, quickAmounts: QUICK_AMOUNTS },
    payAfterDelivery: { open: config.payRider.enabled },
  };
}

export async function saveDefaultPayment(userId: string, timing: string, method?: string | null) {
  // Paying after delivery is paying the rider directly: there is no method to choose in the app.
  if (timing === AFTER_DELIVERY && !config.payRider.enabled) throw new AppError(PAY_RIDER_CLOSED_MESSAGE, 400);
  const chosen = timing === AFTER_DELIVERY ? null : method;
  if (timing !== AFTER_DELIVERY && !chosen) throw new AppError('Choose how you would like to pay.', 400);
  await prisma.fundedWallet.upsert({
    where: { userId },
    update: { defaultTiming: timing, defaultMethod: chosen },
    create: { userId, defaultTiming: timing, defaultMethod: chosen },
  });
  return walletSummary(userId);
}

// ─── Top-ups ────────────────────────────────────────────

/**
 * Start a top-up. Card opens Paystack's page (`authorizationUrl`). A transfer (from a bank app, from
 * Opay, or by the bank's USSD code) gets an account number made for this one payment (`transfer`).
 * Nothing is credited here.
 */
export async function startTopUp(userId: string, amount: number, method: TopUpMethod) {
  const { minTopUp, maxTopUp } = config.customerWallet;
  if (!Number.isInteger(amount) || amount < minTopUp) throw new AppError(`The least you can add is ${naira(minTopUp)}.`, 400);
  if (amount > maxTopUp) throw new AppError(`The most you can add at once is ${naira(maxTopUp)}.`, 400);

  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (!user?.email) throw new AppError('Please add an email address to your profile before adding money.', 400);

  await ensureWallet(userId);
  const reference = `${TOP_UP_PREFIX}${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  await prisma.walletEntry.create({ data: { userId, kind: 'DEPOSIT', status: 'PENDING', amount, method, reference } });
  const metadata = { purpose: 'WALLET_TOPUP', userId };
  const isTransfer = method !== 'CARD';

  // No Paystack key (a test server): transfers still show an account and are confirmed by the
  // app's check, so that screen can be tested; a card payment succeeds at once.
  if (FAKE_PAYMENTS) {
    if (isTransfer) {
      return {
        reference, status: 'PENDING' as const, amount, fake: true,
        transfer: { bankName: 'Test Bank', accountNumber: '0000000000', accountName: 'Tunnel Express (test)', amount, expiresAt: new Date(Date.now() + 30 * 60_000).toISOString() },
      };
    }
    await creditTopUp(reference);
    return { reference, status: 'SUCCESS' as const, amount, fake: true };
  }

  try {
    if (isTransfer) {
      const charge = await chargeBankTransfer(user.email, amount * 100, reference, metadata);
      return {
        reference, status: 'PENDING' as const, amount,
        transfer: {
          bankName: charge.bank?.name as string | undefined,
          accountNumber: charge.account_number as string,
          accountName: charge.account_name as string | undefined,
          amount,
          expiresAt: charge.account_expires_at as string | undefined,
        },
      };
    }
    const init = await initializePaystackTransaction(user.email, amount * 100, reference, metadata, ['card']);
    return { reference, status: 'PENDING' as const, amount, authorizationUrl: init.authorization_url as string, accessCode: init.access_code as string };
  } catch (err) {
    // Paystack never took this one on: nothing can arrive for it.
    await prisma.walletEntry.updateMany({ where: { reference, status: 'PENDING' }, data: { status: 'FAILED' } });
    throw err;
  }
}

/**
 * The money for a top-up is in: credit the wallet. Only the first call for a reference credits;
 * later ones (the webhook after the app's check, or a repeat of the webhook) find it done.
 * `paidNaira` is what Paystack says it received, which is what gets credited.
 */
export async function creditTopUp(reference: string, paidNaira?: number): Promise<'credited' | 'already' | 'unknown'> {
  const entry = await prisma.walletEntry.findUnique({ where: { reference } });
  if (!entry || entry.kind !== 'DEPOSIT') return 'unknown';
  if (entry.status === 'SUCCESS') return 'already';
  const amount = paidNaira && paidNaira > 0 ? Math.floor(paidNaira) : entry.amount;

  const credited = await prisma.$transaction(async (tx) => {
    const claimed = await tx.walletEntry.updateMany({
      where: { id: entry.id, status: { in: ['PENDING', 'FAILED'] } },
      data: { status: 'SUCCESS', amount },
    });
    if (!claimed.count) return false;
    await tx.fundedWallet.upsert({
      where: { userId: entry.userId },
      update: { balance: { increment: amount } },
      create: { userId: entry.userId, balance: amount },
    });
    return true;
  });
  if (!credited) return 'already';

  // A rider's wallet page is a different screen from a customer's.
  const owner = await prisma.user.findUnique({ where: { id: entry.userId }, select: { role: true } }).catch(() => null);
  emitNotification(entry.userId, {
    type: 'PAYMENT',
    title: 'Wallet credited',
    body: `Your deposit of ${naira(amount)} has been credited in your wallet.`,
    data: { action: { label: 'Open wallet', variant: 'purple', route: owner?.role === 'RIDER' ? '/rider/wallet' : '/(tabs)/wallet' } },
  }).catch(() => {});
  return 'credited';
}

/** The app asks how a top-up went. Asks Paystack when we do not know yet. */
export async function confirmTopUp(reference: string, userId: string): Promise<{ status: 'SUCCESS' | 'PENDING' | 'FAILED'; amount: number }> {
  const entry = await prisma.walletEntry.findUnique({ where: { reference } });
  if (!entry || entry.kind !== 'DEPOSIT') throw new AppError('Top-up not found', 404);
  if (entry.userId !== userId) throw new AppError('Not authorized', 403);
  if (entry.status === 'SUCCESS') return { status: 'SUCCESS', amount: entry.amount };

  if (FAKE_PAYMENTS) {
    await creditTopUp(reference);
    return { status: 'SUCCESS', amount: entry.amount };
  }

  let result: any;
  try {
    result = await verifyPaystackTransaction(reference);
  } catch {
    // Paystack could not be reached, or does not know the payment yet: still waiting.
    return { status: 'PENDING', amount: entry.amount };
  }
  if (result?.status === 'success') {
    const paid = typeof result.amount === 'number' ? result.amount / 100 : undefined;
    await creditTopUp(reference, paid);
    const done = await prisma.walletEntry.findUnique({ where: { reference }, select: { amount: true } });
    return { status: 'SUCCESS', amount: done?.amount ?? entry.amount };
  }
  if (result?.status === 'failed' || result?.status === 'reversed') {
    await prisma.walletEntry.updateMany({ where: { id: entry.id, status: 'PENDING' }, data: { status: 'FAILED' } });
    return { status: 'FAILED', amount: entry.amount };
  }
  return { status: 'PENDING', amount: entry.amount };
}

// ─── Paying for a delivery ──────────────────────────────

/**
 * Pay before delivery with wallet money: the fee is taken now. Returns the payment, or null when the
 * balance is not enough. A delivery that already has a wallet charge is refused by the database
 * (the entry's reference is unique), which undoes the debit of the second attempt.
 */
export async function payDeliveryFromWallet(
  delivery: { id: string; orderTag: string; totalFee: number; customerId: string; payment?: PaymentMeta },
  reference: string,
  // What to take from the wallet. Less than the fee when part of it is paid with coupon balance.
  due: number = delivery.totalFee,
) {
  const amount = due;
  try {
    return await prisma.$transaction(async (tx) => {
      const debit = await tx.fundedWallet.updateMany({
        where: { userId: delivery.customerId, balance: { gte: amount } },
        data: { balance: { decrement: amount } },
      });
      if (!debit.count) return null;
      await tx.walletEntry.create({
        data: { userId: delivery.customerId, kind: 'PAYMENT', status: 'SUCCESS', amount, reference: payRef(delivery.id), deliveryId: delivery.id, orderTag: delivery.orderTag },
      });
      // Read here, not taken from the caller: a coupon hold may have been written on it a moment ago.
      const current = await tx.payment.findUnique({ where: { deliveryId: delivery.id }, select: { metadata: true } });
      const metadata = fundedMeta(current ?? delivery.payment);
      return tx.payment.upsert({
        where: { deliveryId: delivery.id },
        update: { amount, method: 'WALLET', status: 'SUCCESS', paystackRef: reference, metadata },
        create: { deliveryId: delivery.id, userId: delivery.customerId, amount, method: 'WALLET', status: 'SUCCESS', paystackRef: reference, metadata },
      });
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new AppError('This delivery has already been paid for from your wallet.', 400);
    }
    throw err;
  }
}

/** A delivery that was paid for with wallet money is refunded: the money goes back to the wallet. */
export async function refundToWallet(payment: { id: string; deliveryId: string; userId: string; amount: number }): Promise<boolean> {
  const d = await prisma.delivery.findUnique({ where: { id: payment.deliveryId }, select: { orderTag: true } });
  return prisma.$transaction(async (tx) => {
    const claimed = await tx.payment.updateMany({ where: { id: payment.id, status: 'SUCCESS' }, data: { status: 'REFUNDED' } });
    if (!claimed.count) return false;
    await tx.fundedWallet.upsert({
      where: { userId: payment.userId },
      update: { balance: { increment: payment.amount } },
      create: { userId: payment.userId, balance: payment.amount },
    });
    await tx.walletEntry.create({
      data: { userId: payment.userId, kind: 'REFUND', status: 'SUCCESS', amount: payment.amount, reference: refundRef(payment.deliveryId), deliveryId: payment.deliveryId, orderTag: d?.orderTag },
    });
    return true;
  });
}

// ─── History ────────────────────────────────────────────

function describe(e: { kind: string; status: string; amount: number; orderTag: string | null }) {
  const order = e.orderTag ? ` ${e.orderTag}` : '';
  if (e.kind === 'FEE') return { title: 'Fee Deducted', description: `A commission of ${naira(e.amount)} for trip${order} has been deducted from your wallet` };
  if (e.kind === 'CHARGE') return { title: 'Delivery fee charged', description: `${naira(e.amount)} for delivery${order} was taken from your wallet because the recipient did not pay the rider` };
  if (e.kind === 'REFUND') return { title: 'Refund', description: `${naira(e.amount)} for delivery${order} has been returned to your wallet` };
  if (e.status === 'FAILED') return { title: 'Deposit failed', description: `Your deposit of ${naira(e.amount)} did not go through. Nothing was added to your wallet` };
  return { title: 'Deposit', description: `Your deposit of ${naira(e.amount)} has been credited in your wallet` };
}

/**
 * Newest first: deposits (also the ones that failed) and refunds. A customer's payments for
 * deliveries are left out on purpose (the designer, 10 Dec 2026): they are on the Deliveries page
 * already. A rider's history also has the commissions taken ("Fee Deducted"), as their design shows.
 */
export async function walletHistory(userId: string, page = 1, limit = 30, role: 'CUSTOMER' | 'RIDER' = 'CUSTOMER') {
  const where: Prisma.WalletEntryWhereInput = {
    userId,
    OR: [
      { kind: 'DEPOSIT', status: { in: ['SUCCESS', 'FAILED'] } },
      { kind: 'REFUND', status: 'SUCCESS' },
      // A sender charged because the recipient did not pay (lib/whoPays.ts): not an ordinary payment
      // for a delivery, and the customer must be able to see where the money went.
      { kind: 'CHARGE', status: 'SUCCESS' },
      ...(role === 'RIDER' ? [{ kind: 'FEE', status: 'SUCCESS' }] : []),
    ],
  };
  const [rows, total] = await Promise.all([
    prisma.walletEntry.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
    prisma.walletEntry.count({ where }),
  ]);
  return {
    entries: rows.map((e) => ({
      id: e.id, kind: e.kind, status: e.status, amount: e.amount, method: e.method, orderTag: e.orderTag,
      createdAt: e.createdAt.toISOString(),
      ...describe(e),
    })),
    meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
}
