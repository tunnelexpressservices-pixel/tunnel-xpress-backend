import crypto from 'crypto';
import { config } from '../config';

/**
 * A customer's National Identity Number (NIN), kept so that it cannot be read from the database.
 *
 *  - `sealNin` / `openNin`: AES-256-GCM. Only the admin's "show number" opens one, for the person
 *    reviewing it.
 *  - `ninHash`: a keyed hash, the same for the same number, so a number already used by another
 *    account can be refused without opening anything.
 *
 * The key comes from NIN_KEY when it is set, otherwise from the sign-in secret. Changing whichever
 * is in use makes the stored numbers unreadable (the verdicts stay): customers would have to send
 * theirs again to be reviewed again.
 *
 * Nothing here checks a number against the national register. Only NIMC holds it, and companies
 * reach it through a licensed lookup service, paid per check. Until one is set up, staff decide.
 */

const key = () => crypto.createHash('sha256').update(`nin:${process.env.NIN_KEY || config.jwt.secret}`).digest();

/** Digits only: people type spaces and dashes. */
export const cleanNin = (value: unknown): string => String(value ?? '').replace(/\D/g, '');

/** Eleven digits, and not one digit repeated. That is all that can be told without the register. */
export const looksLikeNin = (nin: string): boolean => /^\d{11}$/.test(nin) && !/^(\d)\1{10}$/.test(nin);

export function sealNin(nin: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([cipher.update(nin, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((b) => b.toString('base64')).join('.');
}

/** The number, or null when it cannot be opened (the key was changed, or the value was altered). */
export function openNin(sealed: string): string | null {
  try {
    const [iv, tag, body] = sealed.split('.').map((part) => Buffer.from(part, 'base64'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', key(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export const ninHash = (nin: string): string => crypto.createHmac('sha256', key()).update(nin).digest('hex');

/** What the customer's own app is told: never the number. */
export function forCustomerApp(check: { status: string; idType: string; ninLast4: string; rejectionReason: string | null; submittedAt: Date; reviewedAt: Date | null } | null) {
  if (!check) return { status: 'NONE' as const, idType: null, ninLast4: null, rejectionReason: null, submittedAt: null, reviewedAt: null };
  return {
    status: check.status,
    idType: check.idType,
    ninLast4: check.ninLast4,
    rejectionReason: check.status === 'REJECTED' ? check.rejectionReason : null,
    submittedAt: check.submittedAt,
    reviewedAt: check.reviewedAt,
  };
}

export const DEFAULT_REJECTION = 'The details on your account do not match this NIN. Please check the number and send it again.';
