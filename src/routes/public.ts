import { Router, Request, Response } from 'express';
import prisma from '../lib/prisma';
import { asyncHandler } from '../lib/asyncHandler';
import { earningsReportPdf, riderOfReportToken } from '../lib/earningsReport';
import { getSettings } from '../lib/settings';
import { REFERRAL_BONUS } from '../lib/referralReward';

/**
 * Pages and files opened in a browser, with no sign-in: the rider's earnings report (its link
 * carries its own short-lived permission) and the page a referral link opens.
 */

const PACKAGE = 'com.tunnelexpress.customer';

/** This server's own address, as the outside world reaches it. */
export function serverBase(req: Request): string {
  if (process.env.RENDER_EXTERNAL_URL) return process.env.RENDER_EXTERNAL_URL.replace(/\/+$/, '');
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol).split(',')[0].trim();
  return `${proto}://${req.get('host')}`;
}

/** Where a referral link points: the address set in the admin console, else this server. */
export async function referralLinkFor(req: Request, code: string): Promise<string> {
  const base = (await getSettings()).links.base || serverBase(req);
  return `${base}/r/${encodeURIComponent(code)}`;
}

/** Referral codes are letters and digits (and, for the oldest accounts, dashes). Anything else is not one. */
const cleanCode = (raw: unknown): string => String(raw ?? '').trim().replace(/[^A-Za-z0-9-]/g, '').slice(0, 40);

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

export const reports = Router();

reports.get(
  '/earnings.pdf',
  asyncHandler(async (req: Request, res: Response) => {
    const riderId = riderOfReportToken(String(req.query.token || ''));
    const report = riderId ? await earningsReportPdf(riderId) : null;
    if (!report) {
      return res.status(410).type('text/plain').send('This download link has run out. Open the Tunnel Express app and tap "Download report" again.');
    }
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${report.name}"`,
      'Content-Length': String(report.file.length),
      'Cache-Control': 'no-store',
    });
    res.send(report.file);
  })
);

export const referralPage = Router();

// The page a referral link opens. On a phone with the app, "Open the app" hands it the code; on
// one without, the Play Store listing is opened with the code attached, and the app reads it on
// its first start. The code is also shown, to type by hand if all else fails.
// iPhone: the App Store cannot pass a code to a fresh install, so there the app is opened by its
// own link when it is installed, and otherwise the code is typed in at sign-up. The store button
// appears once APP_STORE_URL is set (the address exists only after Apple lists the app).
referralPage.get(
  '/:code',
  asyncHandler(async (req: Request, res: Response) => {
    const code = cleanCode(req.params.code);
    const inviter = code
      ? await prisma.user.findFirst({ where: { referralCode: { equals: code, mode: 'insensitive' } }, select: { firstName: true, referralCode: true } })
      : null;
    const shown = inviter?.referralCode || code.toUpperCase();
    const who = inviter?.firstName ? `${esc(inviter.firstName)} invited you to` : 'You are invited to';
    const referrer = encodeURIComponent(`utm_source=referral&utm_content=${shown}`);
    const play = `https://play.google.com/store/apps/details?id=${PACKAGE}&referrer=${referrer}`;
    // Android: opens the app when it is installed, the Play Store when it is not.
    const open = `intent://r/${encodeURIComponent(shown)}#Intent;scheme=tunnel-express;package=${PACKAGE};S.browser_fallback_url=${encodeURIComponent(play)};end`;
    const bonus = `₦${REFERRAL_BONUS.toLocaleString()}`;

    const iphone = /iPhone|iPad|iPod/i.test(String(req.headers['user-agent'] || ''));
    const appStore = (process.env.APP_STORE_URL || '').trim();
    const hint = !iphone
      ? 'The code is filled in for you when you open the app from this page. If it is not, type it in when you sign up.'
      : appStore
        ? 'If you already have the app, "Open Tunnel Express" fills the code in for you. If you are installing it now, type the code in when you sign up.'
        : 'Tunnel Express for iPhone is coming to the App Store. Keep this code and type it in when you sign up.';
    const buttons = !iphone
      ? `<a class="btn main" href="${esc(open)}">Open Tunnel Express</a>
  <a class="btn other" href="${esc(play)}">Get the app on Google Play</a>`
      : appStore
        ? `<a class="btn main" href="tunnel-express://r/${encodeURIComponent(shown)}">Open Tunnel Express</a>
  <a class="btn other" href="${esc(appStore)}">Get the app on the App Store</a>`
        : '';

    res.set('Cache-Control', 'no-store');
    res.set('Vary', 'User-Agent');
    res.type('html').send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Join Tunnel Express</title>
<meta property="og:title" content="Join Tunnel Express">
<meta property="og:description" content="Fast deliveries across Lagos. Sign up with code ${esc(shown)}: we both earn ${bonus} after your first delivery.">
<style>
  body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: #17121f; color: #f3f1f6; }
  main { max-width: 420px; margin: 0 auto; padding: 48px 24px; text-align: center; }
  h1 { font-size: 26px; line-height: 1.25; margin: 0 0 12px; }
  p { color: #c9c3d4; font-size: 16px; line-height: 1.5; margin: 0 0 24px; }
  .code { font-size: 28px; font-weight: 700; letter-spacing: 3px; background: #241b33; border: 1px solid #4b2e83; border-radius: 16px; padding: 18px 12px; margin: 0 0 8px; user-select: all; }
  .hint { font-size: 13px; margin-bottom: 28px; }
  a.btn { display: block; text-decoration: none; font-weight: 600; font-size: 16px; border-radius: 200px; padding: 15px 20px; margin: 0 0 12px; }
  a.main { background: #4b2e83; color: #f3f1f6; }
  a.other { border: 1px solid #c9c3d4; color: #f3f1f6; }
</style>
</head>
<body>
<main>
  <h1>${who} Tunnel Express</h1>
  <p>Fast, reliable deliveries across Lagos. Join with this code: when you complete your first delivery, you both earn ${bonus}.</p>
  <div class="code">${esc(shown)}</div>
  <p class="hint">${hint}</p>
  ${buttons}
</main>
</body>
</html>`);
  })
);
