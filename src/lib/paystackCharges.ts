/**
 * The calls to Paystack that take a customer's money for a delivery (card checkout, one-time bank
 * transfer account, saved card) and ask how a payment went. Sending money OUT to riders is in
 * paystackTransfers.ts.
 */
import { AppError } from './errors';
import { config } from '../config';

// Fake mode: when no Paystack secret key is configured (or the value looks like a placeholder),
// payments succeed at once so the rest of the flow can be tested without keys.
const KEY = (config.paystack.secretKey || '').trim();
export const FAKE_PAYMENTS = !KEY || KEY.includes('xxx') || KEY.toLowerCase() === 'sk_test_' || KEY.length < 20;
if (FAKE_PAYMENTS) {
  // eslint-disable-next-line no-console
  console.warn('[payments] PAYSTACK_SECRET_KEY missing or placeholder — running in FAKE payment mode (all payments auto-succeed).');
}

const url = (path: string) => `${config.paystack.apiUrl}${path}`;
const headers = () => ({ Authorization: `Bearer ${config.paystack.secretKey}`, 'Content-Type': 'application/json' });

export async function initializePaystackTransaction(
  email: string,
  amountKobo: number,
  reference: string,
  metadata: Record<string, string>,
  channels?: string[],
) {
  const response = await fetch(url('/transaction/initialize'), {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      email,
      amount: amountKobo,
      reference,
      metadata,
      currency: 'NGN',
      ...(channels ? { channels } : {}),
      // After paying, Paystack sends the user here — a small app page that
      // closes the checkout tab; the original tab's polling completes the flow.
      callback_url: process.env.PAYSTACK_CALLBACK_URL || 'https://tunnel-express.vercel.app/checkout-complete',
    }),
  });

  const data: any = await response.json();
  if (!data.status) throw new AppError('Failed to initialize payment', 502);
  return data.data;
}

export async function chargeBankTransfer(
  email: string,
  amountKobo: number,
  reference: string,
  metadata: Record<string, string>,
) {
  const response = await fetch(url('/charge'), {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      email,
      amount: amountKobo,
      reference,
      metadata,
      bank_transfer: { account_expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString() },
    }),
  });
  const data: any = await response.json();
  if (!data.status || !data.data?.account_number) {
    console.error('[payments] bank transfer charge failed:', response.status, data?.message);
    throw new AppError('Could not set up the bank transfer. Please try again or pay by card.', 502);
  }
  return data.data;
}

export async function verifyPaystackTransaction(reference: string) {
  const response = await fetch(url(`/transaction/verify/${encodeURIComponent(reference)}`), { headers: headers() });
  const data: any = await response.json();
  if (!data.status) throw new AppError('Payment verification failed', 502);
  return data.data;
}

export async function chargeAuthorization(
  authCode: string,
  email: string,
  amountKobo: number,
  reference: string
) {
  const response = await fetch(url('/transaction/charge_authorization'), {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      authorization_code: authCode,
      email,
      amount: amountKobo,
      reference,
      currency: 'NGN',
    }),
  });

  const data: any = await response.json();
  return { success: data.data?.status === 'success', data: data.data };
}
