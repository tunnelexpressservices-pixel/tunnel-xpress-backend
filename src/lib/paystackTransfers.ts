import { config } from '../config';

/**
 * The few Paystack calls needed to send a rider's earnings to their bank.
 *
 * Every function here answers one of three ways, because for money the difference matters:
 *   - Paystack said yes,
 *   - Paystack said no (nothing happened, safe to try again), or
 *   - we do not know (no answer, a timeout, a server error): the transfer may or may not exist.
 * Callers must never treat "do not know" as "no".
 */

const TIMEOUT_MS = 25_000;

/** True when a real Paystack secret key is set (not empty, not a placeholder). */
export function paystackReady(): boolean {
  const key = (config.paystack.secretKey || '').trim();
  return key.length >= 20 && !key.includes('xxx');
}

interface Reply {
  /** HTTP status, or 0 when there was no answer at all. */
  http: number;
  body: any;
  error?: string;
}

async function call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Reply> {
  try {
    const res = await fetch(`${config.paystack.apiUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${config.paystack.secretKey}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    let parsed: any = null;
    try {
      parsed = await res.json();
    } catch {
      /* an answer that is not JSON is handled as "do not know" below */
    }
    return { http: res.status, body: parsed };
  } catch (e: any) {
    return { http: 0, body: null, error: String(e?.message || e) };
  }
}

/** Paystack accepted the request. */
const saidYes = (r: Reply) => r.http >= 200 && r.http < 300 && r.body?.status === true;
/** Paystack turned the request down and did nothing (a 4xx with its own "status: false"). */
const saidNo = (r: Reply) => r.http >= 400 && r.http < 500 && r.body?.status === false;
const messageOf = (r: Reply) => String(r.body?.message || r.error || `Paystack answered ${r.http}`).slice(0, 300);

/** How a transfer stands, from Paystack's status word. Anything not known to be final counts as still going. */
export type TransferState = 'success' | 'failed' | 'in_progress';
export function transferState(status: unknown): TransferState {
  const s = String(status || '').toLowerCase();
  if (s === 'success') return 'success';
  // failed / reversed: the money is back in the Paystack balance. blocked / rejected / abandoned: it never left.
  if (s === 'failed' || s === 'reversed' || s === 'blocked' || s === 'rejected' || s === 'abandoned') return 'failed';
  return 'in_progress'; // pending, otp, received, queued, processing, or a word we have not seen
}

export type NameLookup = { ok: true; accountName: string } | { ok: false; message: string; unknown: boolean };

/** Ask the bank whose account this is. */
export async function resolveAccountName(accountNumber: string, bankCode: string): Promise<NameLookup> {
  const r = await call('GET', `/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`);
  if (saidYes(r) && r.body.data?.account_name) return { ok: true, accountName: String(r.body.data.account_name) };
  return { ok: false, message: messageOf(r), unknown: !saidNo(r) };
}

export type RecipientResult = { ok: true; recipientCode: string } | { ok: false; message: string; unknown: boolean };

/** Register a bank account with Paystack as somewhere transfers can go. Moves no money. */
export async function createRecipient(input: { name: string; accountNumber: string; bankCode: string }): Promise<RecipientResult> {
  const r = await call('POST', '/transferrecipient', {
    type: 'nuban',
    name: input.name,
    account_number: input.accountNumber,
    bank_code: input.bankCode,
    currency: 'NGN',
  });
  const code = r.body?.data?.recipient_code;
  if (saidYes(r) && typeof code === 'string' && code) return { ok: true, recipientCode: code };
  return { ok: false, message: messageOf(r), unknown: !saidNo(r) };
}

export type SendResult =
  | { result: 'accepted'; status: string; transferCode: string | null }
  | { result: 'refused'; message: string }
  | { result: 'unknown'; message: string };

/**
 * Ask Paystack to send money from the Paystack balance to a recipient.
 * `reference` is ours and unique per withdrawal: 16 to 50 characters of a-z, 0-9, dash and underscore.
 * Call this once per reference. If the answer is "unknown", look the reference up later; do not send again.
 */
export async function sendTransfer(input: { amountKobo: number; recipientCode: string; reference: string; reason: string }): Promise<SendResult> {
  const r = await call('POST', '/transfer', {
    source: 'balance',
    amount: input.amountKobo,
    recipient: input.recipientCode,
    reason: input.reason,
    reference: input.reference,
    currency: 'NGN',
  });
  if (saidYes(r) && r.body.data) {
    return { result: 'accepted', status: String(r.body.data.status || 'pending'), transferCode: r.body.data.transfer_code ? String(r.body.data.transfer_code) : null };
  }
  if (saidNo(r)) return { result: 'refused', message: messageOf(r) };
  return { result: 'unknown', message: messageOf(r) };
}

export type LookupResult =
  | { result: 'found'; status: string; transferCode: string | null; note: string | null }
  | { result: 'missing' }
  | { result: 'unknown'; message: string };

/** What Paystack knows about one of our references. "missing" only when Paystack says plainly that there is no such transfer. */
export async function lookUpTransfer(reference: string): Promise<LookupResult> {
  const r = await call('GET', `/transfer/verify/${encodeURIComponent(reference)}`);
  if (saidYes(r) && r.body.data?.status) {
    const d = r.body.data;
    const detail = d.gateway_response || (d.failures ? JSON.stringify(d.failures) : '');
    return { result: 'found', status: String(d.status), transferCode: d.transfer_code ? String(d.transfer_code) : null, note: detail ? String(detail).slice(0, 200) : null };
  }
  // Paystack's answer for a reference it has never seen: 404, code "not_found" ("Transfer not found").
  if (r.http === 404 && r.body?.status === false && (r.body?.code === 'not_found' || /not found/i.test(String(r.body?.message || '')))) {
    return { result: 'missing' };
  }
  return { result: 'unknown', message: messageOf(r) };
}

/** Money in the Paystack balance that transfers are paid from, in naira; null when it could not be read. */
export async function paystackBalance(): Promise<number | null> {
  const r = await call('GET', '/balance');
  if (!saidYes(r) || !Array.isArray(r.body.data)) return null;
  const ngn = r.body.data.find((b: any) => b?.currency === 'NGN');
  return ngn && Number.isFinite(Number(ngn.balance)) ? Number(ngn.balance) / 100 : null;
}
