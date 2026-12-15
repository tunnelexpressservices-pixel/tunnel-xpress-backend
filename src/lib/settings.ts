import { Prisma } from '@prisma/client';
import prisma from './prisma';
import { checkPricing, defaultPricing, readPricing, type Pricing } from './pricing';

/**
 * Settings the team changes from the admin console, with no deploy and no app release: the support
 * phone line, who must have a verified NIN, what a delivery costs, and which promotions are running.
 *
 * One row per setting in `app_settings`. A setting that has never been saved reads as its default
 * below, so a fresh database (and a moment when the table is not there yet) behaves sensibly.
 *
 * Read through `getSettings()`: the rows are kept in memory for a short while, so the price of a
 * setting on a busy request is nothing. A save clears that memory on this server at once.
 */

/** 'off': nobody is held back. 'new': only people on an app version that can send a NIN. 'all': everybody. */
export type Gate = 'off' | 'new' | 'all';
const GATES: Gate[] = ['off', 'new', 'all'];

export type Settings = {
  support: {
    /** The number the apps dial for "Call Now". Null: the apps offer chat in place of a call. */
    phone: string | null;
    /** When the line is answered, in words ("24/7", "8am to 8pm"). Said only if it is set. */
    hours: string | null;
  };
  nin: {
    /** Riders: a verified NIN before going online or taking an order. */
    riderGate: Gate;
    /** Customers: a verified NIN before making an order. */
    customerGate: Gate;
  };
  /** Per promotion (lib/promotions.ts): on or off, and any numbers the team has changed. */
  promotions: Record<string, { enabled?: boolean } & Record<string, unknown>>;
  /** What each vehicle costs, and the dearer hours (lib/pricing.ts). */
  pricing: Pricing;
  /** Where links we hand out point (the referral link). Empty: this server's own address. */
  links: { base: string | null };
};

export function defaults(): Settings {
  return {
    support: {
      // The owner's own line, until the company has one (their word, 12 December 2026).
      phone: process.env.SUPPORT_PHONE || '+2347068181760',
      hours: process.env.SUPPORT_HOURS || null,
    },
    nin: { riderGate: 'new', customerGate: 'off' },
    promotions: {},
    pricing: defaultPricing(),
    links: { base: process.env.PUBLIC_LINK_BASE || null },
  };
}

const FRESH_FOR = 20_000;
let cached: { at: number; value: Settings } | null = null;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The saved rows laid over the defaults, one level deep (a saved `support` only replaces the keys it has). */
function merge(base: Settings, rows: { key: string; value: Prisma.JsonValue }[]): Settings {
  const out = base as unknown as Record<string, unknown>;
  for (const row of rows) {
    if (!(row.key in out) || !isObject(row.value)) continue;
    out[row.key] = { ...(out[row.key] as Record<string, unknown>), ...row.value };
  }
  const s = out as unknown as Settings;
  if (!GATES.includes(s.nin.riderGate)) s.nin.riderGate = 'new';
  if (!GATES.includes(s.nin.customerGate)) s.nin.customerGate = 'off';
  s.pricing = readPricing(s.pricing);
  return s;
}

export async function getSettings(): Promise<Settings> {
  if (cached && Date.now() - cached.at < FRESH_FOR) return cached.value;
  try {
    const rows = await prisma.appSetting.findMany();
    cached = { at: Date.now(), value: merge(defaults(), rows) };
  } catch (err) {
    // The table is not there yet (first moments after a deploy), or the database blinked: the
    // defaults are safe, and are not remembered, so the next request asks again.
    console.error('[settings] could not be read, using the defaults:', (err as Error).message);
    return cached?.value ?? defaults();
  }
  return cached.value;
}

const text = (v: unknown, max: number): string | null => {
  const s = typeof v === 'string' ? v.trim().slice(0, max) : '';
  return s || null;
};

/** A phone number as people type it, kept as digits with an optional leading plus. Null when it is not one. */
export function cleanPhone(v: unknown): string | null {
  const raw = typeof v === 'string' ? v.trim() : '';
  if (!raw) return null;
  const digits = raw.replace(/[^\d]/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return (raw.startsWith('+') ? '+' : '') + digits;
}

/**
 * Save part of the settings. Only the groups present in `patch` are touched, and inside a group only
 * the keys present. Unknown groups and badly formed values are refused with a message for the admin.
 */
export async function saveSettings(patch: unknown): Promise<Settings> {
  if (!isObject(patch)) throw new Error('Nothing to save.');
  const writes: { key: string; value: Prisma.InputJsonObject }[] = [];

  if (isObject(patch.support)) {
    const value: Record<string, string | null> = {};
    if ('phone' in patch.support) {
      const given = patch.support.phone;
      const phone = cleanPhone(given);
      if (given && !phone) throw new Error('That does not look like a phone number.');
      value.phone = phone;
    }
    if ('hours' in patch.support) value.hours = text(patch.support.hours, 60);
    writes.push({ key: 'support', value });
  }

  if (isObject(patch.nin)) {
    const value: Record<string, string> = {};
    for (const k of ['riderGate', 'customerGate'] as const) {
      if (!(k in patch.nin)) continue;
      if (!GATES.includes(patch.nin[k] as Gate)) throw new Error('A NIN rule must be off, new or all.');
      value[k] = patch.nin[k] as Gate;
    }
    writes.push({ key: 'nin', value });
  }

  if (isObject(patch.promotions)) {
    const value: Record<string, Prisma.InputJsonObject> = {};
    for (const [id, v] of Object.entries(patch.promotions)) {
      if (!/^[A-Z][0-9]$/.test(id) || !isObject(v)) throw new Error(`Unknown promotion: ${id}`);
      const clean: Record<string, string | number | boolean> = {};
      for (const [k, val] of Object.entries(v)) {
        if (typeof val === 'boolean' || typeof val === 'string') clean[k] = val;
        else if (typeof val === 'number' && Number.isFinite(val) && val >= 0) clean[k] = val;
        else throw new Error(`"${k}" of promotion ${id} is not a usable value.`);
      }
      value[id] = clean;
    }
    writes.push({ key: 'promotions', value });
  }

  if (isObject(patch.pricing)) {
    // Saved whole, so an order is never priced on a mix of old and half-saved numbers.
    cached = null;
    const value = checkPricing(patch.pricing, (await getSettings()).pricing);
    writes.push({ key: 'pricing', value });
  }

  if (isObject(patch.links)) {
    const base = text(patch.links.base, 200);
    if (base && !/^https:\/\/[^\s/]+(\/[^\s]*)?$/.test(base)) throw new Error('The link address must start with https://');
    writes.push({ key: 'links', value: { base: base ? base.replace(/\/+$/, '') : null } });
  }

  if (!writes.length) throw new Error('Nothing to save.');

  for (const w of writes) {
    const before = await prisma.appSetting.findUnique({ where: { key: w.key } });
    const old = isObject(before?.value) ? (before!.value as Record<string, unknown>) : {};
    // Promotions are kept per promotion: saving one leaves the numbers of the others as they were.
    const merged =
      w.key === 'promotions'
        ? Object.fromEntries(
            [...new Set([...Object.keys(old), ...Object.keys(w.value)])].map((id) => [
              id,
              { ...(isObject(old[id]) ? (old[id] as object) : {}), ...((w.value[id] as object) ?? {}) },
            ]),
          )
        : { ...old, ...w.value };
    await prisma.appSetting.upsert({
      where: { key: w.key },
      create: { key: w.key, value: merged as Prisma.InputJsonObject },
      update: { value: merged as Prisma.InputJsonObject },
    });
  }
  cached = null;
  return getSettings();
}

/** For tests and after a direct change to the table. */
export function forgetSettings(): void {
  cached = null;
}
