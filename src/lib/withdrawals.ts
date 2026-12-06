import crypto from 'crypto';
import { Prisma, RiderPayoutAccount } from '@prisma/client';
import prisma from './prisma';
import { config } from '../config';
import { AppError } from './errors';
import { emitNotification, notifyAdmins } from '../socket';
import { createRecipient, lookUpTransfer, paystackReady, sendTransfer, transferState } from './paystackTransfers';

/**
 * Rider withdrawals: a rider sends the earnings that are ready to their own bank account,
 * through Paystack Transfers, whenever they like.
 *
 * The rule that keeps the money right: an earning is only ever handed back to the rider
 * (to be withdrawn again) when Paystack has said plainly that the transfer did not happen.
 * No answer, a timeout or an unfamiliar status all leave the withdrawal PROCESSING, and
 * `checkWithdrawals` keeps asking Paystack until there is a clear answer.
 *
 * Steps of one withdrawal:
 *   1. In one database transaction: check the rules, create the Payout (PROCESSING) and tie the
 *      chosen earnings to it. From here those earnings cannot be withdrawn or paid by hand again.
 *   2. Ask Paystack to send the money (once, under the payout's own reference).
 *   3. Paystack's answer, its webhook or the checker settles it: PAID, or FAILED with the earnings handed back.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** One withdrawal is set up at a time across the whole system, so the daily limits are exact. */
const LOCK = 727_001;
/** A transfer Paystack has never heard of is given this long to appear before the earnings are handed back. */
const NEVER_STARTED_AFTER = 15 * 60_000;
/** Admins are told once when a withdrawal has had no final answer for this long. */
const STUCK_AFTER = 6 * HOUR;
const STUCK_NOTE = 'Still waiting on Paystack';

export const PAID_WEEKLY = 'Payouts are sent to your bank account every week. You do not need to request one.';

type Db = Prisma.TransactionClient;

const naira = (n: number) => `₦${Math.round(n).toLocaleString('en-NG')}`;
const sum = (rows: { amount: number }[]) => Math.round(rows.reduce((total, r) => total + r.amount, 0));
/** A time the rider can read, in Nigerian time: "Mon, 7 Dec, 3:45 pm". */
const when = (d: Date) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).format(d);
const hours = (n: number) => (n === 1 ? '1 hour' : `${n} hours`);

export interface WithdrawalStatus {
  /** False while withdrawals are switched off: riders are paid by hand and the app shows no button. */
  enabled: boolean;
  canWithdraw: boolean;
  /** What a withdrawal would send right now, in naira. */
  available: number;
  /** Earned too recently to withdraw yet. */
  onHold: number;
  holdHours: number;
  /** When the next held earning becomes ready. */
  nextReleaseAt: Date | null;
  /** A withdrawal that is already on its way. */
  processing: { amount: number; startedAt: Date } | null;
  minAmount: number;
  /** In plain words, why a withdrawal cannot go ahead. Null when it can. */
  reason: string | null;
}

interface Plan {
  status: WithdrawalStatus;
  /** The earnings a withdrawal would take, oldest first. */
  earningIds: string[];
  account: RiderPayoutAccount | null;
  userId: string | null;
}

/** Works out what this rider could withdraw right now, and if not, why not. */
async function plan(db: Db, riderProfileId: string, now = new Date()): Promise<Plan> {
  const w = config.withdrawals;
  const dayAgo = new Date(now.getTime() - DAY);

  const rider = await db.riderProfile.findUnique({ where: { id: riderProfileId }, select: { isApproved: true, userId: true, user: { select: { isActive: true } } } });
  const account = await db.riderPayoutAccount.findUnique({ where: { riderProfileId } });
  const earnings = await db.riderEarning.findMany({
    where: { riderProfileId, status: 'PENDING' },
    select: { id: true, amount: true, createdAt: true, payoutId: true },
    orderBy: { createdAt: 'asc' },
  });
  const inFlight = await db.payout.findFirst({ where: { riderProfileId, auto: true, status: { in: ['PENDING', 'PROCESSING'] } }, orderBy: { createdAt: 'asc' } });
  // Withdrawals of the last 24 hours that were sent or are being sent. Failed ones took no money, so they do not count.
  const mine = await db.payout.findMany({ where: { riderProfileId, auto: true, status: { not: 'FAILED' }, createdAt: { gte: dayAgo } }, select: { amount: true } });
  const everyone = await db.payout.aggregate({ where: { auto: true, status: { not: 'FAILED' }, createdAt: { gte: dayAgo } }, _sum: { amount: true } });

  const free = earnings.filter((e) => !e.payoutId);
  const readyBefore = now.getTime() - w.holdHours * HOUR;
  const ready = free.filter((e) => e.createdAt.getTime() <= readyBefore);
  const held = free.filter((e) => e.createdAt.getTime() > readyBefore);
  const nextReleaseAt = held.length ? new Date(held[0].createdAt.getTime() + w.holdHours * HOUR) : null;

  // As many of the ready earnings as fit under today's limits, oldest first.
  const myRoom = w.riderDailyLimit - sum(mine);
  const sharedRoom = w.totalDailyLimit - Math.round(everyone._sum.amount ?? 0);
  const room = Math.min(myRoom, sharedRoom);
  const chosen: typeof ready = [];
  let available = 0;
  for (const e of ready) {
    if (available + e.amount > room) break;
    chosen.push(e);
    available += e.amount;
  }
  available = Math.round(available);

  const accountHeldUntil = account?.detailsChangedAt ? new Date(account.detailsChangedAt.getTime() + w.accountChangeHoldHours * HOUR) : null;

  let reason: string | null = null;
  if (!w.enabled) reason = PAID_WEEKLY;
  else if (!rider || !rider.isApproved || !rider.user.isActive) reason = 'Your account cannot withdraw at the moment. Please contact support.';
  else if (inFlight) reason = `Your withdrawal of ${naira(inFlight.amount)} is on its way to your bank. You can withdraw again once it lands.`;
  else if (!account || account.status !== 'VERIFIED') reason = 'Add your bank account to withdraw your earnings.';
  else if (accountHeldUntil && accountHeldUntil > now) reason = `Your bank account was changed recently. To keep your money safe, you can withdraw from ${when(accountHeldUntil)}.`;
  else if (mine.length >= w.perDay) reason = `You have made ${w.perDay} withdrawals in the last 24 hours. Please try again later.`;
  else if (!ready.length && nextReleaseAt) reason = `Earnings can be withdrawn ${hours(w.holdHours)} after each delivery. Your next earnings are ready from ${when(nextReleaseAt)}.`;
  else if (!ready.length) reason = 'You have no earnings to withdraw yet.';
  else if (chosen.length < ready.length && available < w.minAmount) {
    reason = sharedRoom < myRoom ? 'Withdrawals have reached the limit for today. Please try again tomorrow.' : 'You have reached your withdrawal limit for today. Please try again tomorrow.';
  } else if (available < w.minAmount) reason = `You need at least ${naira(w.minAmount)} ready to withdraw. You have ${naira(available)} so far.`;

  return {
    status: {
      enabled: w.enabled,
      canWithdraw: reason === null,
      available,
      onHold: sum(held),
      holdHours: w.holdHours,
      nextReleaseAt,
      processing: inFlight ? { amount: inFlight.amount, startedAt: inFlight.createdAt } : null,
      minAmount: w.minAmount,
      reason,
    },
    earningIds: chosen.map((e) => e.id),
    account,
    userId: rider?.userId ?? null,
  };
}

/** What the rider's earnings screen shows about withdrawing. */
export async function withdrawalStatus(riderProfileId: string): Promise<WithdrawalStatus> {
  const w = config.withdrawals;
  // Switched off: nothing to work out, so nothing is read from the database.
  if (!w.enabled) {
    return { enabled: false, canWithdraw: false, available: 0, onHold: 0, holdHours: w.holdHours, nextReleaseAt: null, processing: null, minAmount: w.minAmount, reason: PAID_WEEKLY };
  }
  return (await plan(prisma, riderProfileId)).status;
}

export interface WithdrawalReceipt {
  reference: string;
  amount: number;
  /** PAID when Paystack confirmed at once; PROCESSING while the bank transfer is still on its way. */
  status: 'PAID' | 'PROCESSING';
  message: string;
}

/** The rider asked to withdraw everything that is ready. Throws an AppError with words for the rider when it cannot go ahead. */
export async function requestWithdrawal(riderProfileId: string): Promise<WithdrawalReceipt> {
  if (!config.withdrawals.enabled) throw new AppError(PAID_WEEKLY, 400);
  if (!paystackReady()) throw new AppError('Withdrawals are not available right now. Please try again later.', 503);

  // Paystack's rule for a transfer reference: 16 to 50 characters of a-z, 0-9, dash and underscore.
  const reference = `wd-${crypto.randomBytes(12).toString('hex')}`;
  mayBeWaiting = true;

  const { payout, account } = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK}::bigint)`;
      const p = await plan(tx, riderProfileId);
      if (!p.status.canWithdraw || !p.account || !p.userId) throw new AppError(p.status.reason || 'You have no earnings to withdraw yet.', 400);

      const created = await tx.payout.create({
        data: {
          riderProfileId,
          reference,
          amount: p.status.available,
          status: 'PROCESSING',
          auto: true,
          payoutAccountId: p.account.id,
          periodMonth: new Date().toISOString().slice(0, 7),
        },
      });
      // Tie the earnings to this withdrawal. The conditions make this safe against an admin recording
      // a manual payout for the same earnings at the same moment: whoever is second changes nothing.
      const tied = await tx.riderEarning.updateMany({ where: { id: { in: p.earningIds }, status: 'PENDING', payoutId: null }, data: { payoutId: created.id } });
      if (tied.count !== p.earningIds.length) throw new AppError('Your earnings changed just now. Please try again.', 409);
      return { payout: created, account: p.account };
    },
    { maxWait: 10_000, timeout: 20_000 }
  );

  const status = await send(payout, account);
  return {
    reference: payout.reference,
    amount: payout.amount,
    status,
    message:
      status === 'PAID'
        ? `${naira(payout.amount)} has been sent to your ${account.bankName} account (${account.last4}).`
        : `${naira(payout.amount)} is on its way to your ${account.bankName} account (${account.last4}). We will tell you when it lands.`,
  };
}

type PayoutRow = { id: string; reference: string; amount: number };

/** Step 2: hand the withdrawal to Paystack. Returns how it stands; throws (after handing the earnings back) when Paystack said no. */
async function send(payout: PayoutRow, account: RiderPayoutAccount): Promise<'PAID' | 'PROCESSING'> {
  const tryLater = new AppError('Withdrawals are not available right now. Your earnings are safe. Please try again later.', 503);

  // Paystack's handle for the bank account. Creating one moves no money, so any failure here is safe to undo.
  let recipientCode = account.recipientCode;
  if (!recipientCode) {
    const made = await createRecipient({ name: account.accountName, accountNumber: account.accountNumber, bankCode: account.bankCode });
    if (!made.ok) {
      await markFailed(payout.id, `Could not register the bank account with Paystack: ${made.message}`, { tellAdmins: true });
      if (made.unknown) throw tryLater;
      throw new AppError('The bank could not confirm your account. Please check your payout details and try again.', 400);
    }
    recipientCode = made.recipientCode;
    // Kept for next time, unless the rider changed the account in the meantime.
    await prisma.riderPayoutAccount.updateMany({ where: { id: account.id, accountNumber: account.accountNumber, bankCode: account.bankCode }, data: { recipientCode } });
  }

  const sent = await sendTransfer({ amountKobo: Math.round(payout.amount * 100), recipientCode, reference: payout.reference, reason: 'Tunnel Express rider earnings' });

  if (sent.result === 'accepted') {
    if (sent.transferCode) await prisma.payout.updateMany({ where: { id: payout.id }, data: { transferCode: sent.transferCode } });
    return settleFromSend(payout, sent.status, tryLater);
  }

  if (sent.result === 'refused') {
    // Paystack said no. Before handing the earnings back, make sure nothing exists under this reference.
    const seen = await lookUpTransfer(payout.reference);
    if (seen.result === 'missing') {
      // A stored handle Paystack no longer accepts is dropped, so the next try makes a fresh one.
      if (/recipient/i.test(sent.message)) await prisma.riderPayoutAccount.updateMany({ where: { id: account.id }, data: { recipientCode: null } });
      await markFailed(payout.id, `Paystack refused the transfer: ${sent.message}`, { tellAdmins: true });
      throw tryLater;
    }
    if (seen.result === 'found') return settleFromSend(payout, seen.status, tryLater);
  }

  // No clear answer: the transfer may have started. It is never sent a second time; the checker finds out.
  const detail = sent.message;
  await prisma.payout.updateMany({ where: { id: payout.id, status: 'PROCESSING' }, data: { failureReason: `No clear answer from Paystack when sending: ${detail}`.slice(0, 300) } });
  console.warn('[withdrawals] no clear answer for', payout.reference, '-', detail);
  return 'PROCESSING';
}

/** Acts on the status Paystack gave straight after sending. */
async function settleFromSend(payout: PayoutRow, status: string, tryLater: AppError): Promise<'PAID' | 'PROCESSING'> {
  const state = transferState(status);
  if (state === 'success') {
    // The reply to the rider's request carries the news, so no separate notification is needed.
    await markPaid(payout.id, { tellRider: false });
    return 'PAID';
  }
  if (state === 'failed') {
    await markFailed(payout.id, `Paystack ended the transfer straight away as "${status}"`, { tellAdmins: true });
    throw tryLater;
  }
  if (status.toLowerCase() === 'otp') {
    // Paystack is holding the transfer until someone types a code. It goes through once approved there.
    await notifyAdmins({
      type: 'PAYMENT',
      title: 'A rider withdrawal is waiting for your approval in Paystack',
      body: `Paystack is asking for a code before it sends ${naira(payout.amount)} (${payout.reference}). Approve it in Paystack under Transfers. To let withdrawals go through on their own, switch off "Confirm transfers before sending" in Paystack.`,
      data: { payoutId: payout.id },
    });
  }
  return 'PROCESSING';
}

/** The transfer landed: the withdrawal and its earnings become PAID. Returns false when there was nothing to change. */
async function markPaid(payoutId: string, opts: { tellRider?: boolean } = {}): Promise<boolean> {
  const done = await prisma.$transaction(async (tx) => {
    const changed = await tx.payout.updateMany({ where: { id: payoutId, auto: true, status: { in: ['PENDING', 'PROCESSING'] } }, data: { status: 'PAID', paidAt: new Date(), failureReason: null } });
    if (changed.count !== 1) return false;
    await tx.riderEarning.updateMany({ where: { payoutId }, data: { status: 'PAID', paidAt: new Date() } });
    return true;
  });
  if (done && opts.tellRider !== false) {
    const payout = await prisma.payout.findUnique({ where: { id: payoutId }, include: { rider: { select: { userId: true, payoutAccount: { select: { bankName: true, last4: true } } } } } });
    if (payout) {
      const bank = payout.rider.payoutAccount;
      await emitNotification(payout.rider.userId, {
        type: 'PAYMENT',
        title: 'Withdrawal sent',
        body: bank ? `${naira(payout.amount)} has been sent to your ${bank.bankName} account (${bank.last4}).` : `${naira(payout.amount)} has been sent to your bank account.`,
        data: { payoutId },
      });
    }
  }
  return done;
}

/**
 * The transfer did not happen (or was sent back): the withdrawal becomes FAILED and its earnings are
 * handed back to the rider. `reversal` also undoes a withdrawal already marked PAID, for the rare
 * case where the bank returns the money after Paystack reported success.
 */
async function markFailed(payoutId: string, why: string, opts: { reversal?: boolean; tellRider?: boolean; tellAdmins?: boolean } = {}): Promise<boolean> {
  const from: ('PENDING' | 'PROCESSING' | 'PAID')[] = opts.reversal ? ['PENDING', 'PROCESSING', 'PAID'] : ['PENDING', 'PROCESSING'];
  const done = await prisma.$transaction(async (tx) => {
    const changed = await tx.payout.updateMany({ where: { id: payoutId, auto: true, status: { in: from } }, data: { status: 'FAILED', failureReason: why.slice(0, 300), paidAt: null } });
    if (changed.count !== 1) return false;
    await tx.riderEarning.updateMany({ where: { payoutId }, data: { payoutId: null, status: 'PENDING', paidAt: null } });
    return true;
  });
  if (!done) return false;

  console.warn('[withdrawals] failed', payoutId, '-', why);
  const payout = await prisma.payout.findUnique({ where: { id: payoutId }, include: { rider: { select: { userId: true, user: { select: { firstName: true, lastName: true } } } } } });
  if (!payout) return true;
  if (opts.tellRider) {
    await emitNotification(payout.rider.userId, {
      type: 'PAYMENT',
      title: 'Withdrawal not completed',
      body: `Your withdrawal of ${naira(payout.amount)} did not go through. The money is back in your earnings and you can try again.`,
      data: { payoutId },
    });
  }
  if (opts.tellAdmins) {
    const name = [payout.rider.user.firstName, payout.rider.user.lastName].filter(Boolean).join(' ') || 'A rider';
    const hint = /balance/i.test(why) ? ' Top up the Paystack balance so withdrawals can go through.' : '';
    await notifyAdmins({ type: 'PAYMENT', title: 'A rider withdrawal failed', body: `${name}: ${naira(payout.amount)} (${payout.reference}). ${why}.${hint} The earnings are back with the rider.`, data: { payoutId } });
  }
  return true;
}

/** Paystack told us (by webhook or when asked) how one of our transfers stands. Safe to call any number of times. */
export async function applyTransferStatus(reference: string, status: string, note?: string | null): Promise<void> {
  const payout = await prisma.payout.findUnique({ where: { reference } });
  if (!payout || !payout.auto) return;

  const state = transferState(status);
  if (state === 'success') {
    if (payout.status === 'FAILED') {
      // Should never happen: the earnings were handed back, yet the money went out. A person has to look.
      console.error('[withdrawals] Paystack reports success for a withdrawal marked FAILED:', reference);
      await notifyAdmins({
        type: 'PAYMENT',
        title: 'Check this withdrawal: paid by Paystack after it was marked failed',
        body: `${naira(payout.amount)} (${reference}) was sent by Paystack, but the withdrawal had already been marked failed and the earnings handed back to the rider. The rider may be paid twice for them. Please check before their next payout.`,
        data: { payoutId: payout.id },
      });
      return;
    }
    await markPaid(payout.id);
  } else if (state === 'failed') {
    await markFailed(payout.id, `Paystack: ${status}${note ? ` (${note})` : ''}`, { reversal: status.toLowerCase() === 'reversed', tellRider: true, tellAdmins: true });
  }
}

let checking = false;
/**
 * Whether any withdrawal may still be waiting for a final answer. The checker only reads the database
 * while this is true, so a quiet server is not kept busy (and the database is left to sleep).
 * True at start-up, to pick up withdrawals that were in flight before a restart.
 */
let mayBeWaiting = true;

/**
 * Asks Paystack about every withdrawal that has no final answer yet. This is what finishes a withdrawal
 * when the webhook is missed, the server restarted mid-request, or the first request got no answer.
 */
export async function checkWithdrawals(): Promise<void> {
  if (checking || !mayBeWaiting || !paystackReady()) return;
  checking = true;
  try {
    const waiting = await prisma.payout.findMany({
      where: { auto: true, status: { in: ['PENDING', 'PROCESSING'] } },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });
    mayBeWaiting = waiting.length > 0;
    for (const payout of waiting) {
      const age = Date.now() - payout.createdAt.getTime();
      // A withdrawal that has only just been sent gets its answer from the request itself or the webhook.
      if (age < 90_000) continue;
      const seen = await lookUpTransfer(payout.reference);
      if (seen.result === 'found') {
        await applyTransferStatus(payout.reference, seen.status, seen.note);
      } else if (seen.result === 'missing' && age > NEVER_STARTED_AFTER) {
        // Paystack has no transfer under this reference and enough time has passed for one to show up: it never started.
        await markFailed(payout.id, 'The transfer never reached Paystack', { tellRider: true, tellAdmins: true });
        continue;
      }
      if (age > STUCK_AFTER && !(payout.failureReason || '').startsWith(STUCK_NOTE)) {
        const still = await prisma.payout.updateMany({
          where: { id: payout.id, status: { in: ['PENDING', 'PROCESSING'] } },
          data: { failureReason: `${STUCK_NOTE} (last seen: ${seen.result === 'found' ? seen.status : seen.result})` },
        });
        if (still.count === 1) {
          await notifyAdmins({
            type: 'PAYMENT',
            title: 'A rider withdrawal is taking unusually long',
            body: `${naira(payout.amount)} (${payout.reference}) has had no final answer from Paystack for over ${Math.round(STUCK_AFTER / HOUR)} hours. Look it up in Paystack under Transfers.`,
            data: { payoutId: payout.id },
          });
        }
      }
    }
  } catch (e) {
    console.error('[withdrawals] check failed:', (e as Error).message);
  } finally {
    checking = false;
  }
}

/** Runs the checker every few minutes for as long as the server is up. */
export function startWithdrawalChecks(): void {
  setInterval(checkWithdrawals, 3 * 60_000).unref();
  setTimeout(checkWithdrawals, 20_000).unref();
}
