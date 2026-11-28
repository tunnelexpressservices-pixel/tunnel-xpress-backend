import prisma from './prisma';

/**
 * One-off clean-ups of live data, run at start-up. Each fix must be safe to
 * run any number of times and must not delete anything.
 */

// Promo banners created by the development seed script (four times over).
// They advertised things the app does not do: a coupon code with nowhere to
// enter it, a referral reward of ₦200 (it is ₦1,000), and a 30-minute promise.
const SEED_PROMOS: Array<{ title: string; subtitle: string }> = [
  { title: '50% Off First Delivery!', subtitle: 'Use code FIRST50 on your first order' },
  { title: 'Refer & Earn ₦200', subtitle: 'Share your code and earn on every signup' },
  { title: 'Express Delivery Available', subtitle: 'Get your packages delivered in under 30 minutes' },
];

/** Switch the seed promos off (kept in the table, just inactive — reversible). */
async function retireSeedPromos(): Promise<void> {
  const res = await prisma.promoBanner.updateMany({
    where: { isActive: true, OR: SEED_PROMOS },
    data: { isActive: false },
  });
  if (res.count > 0) console.log(`✓ Data fix: switched off ${res.count} seed promo banner(s)`);
}

export async function runDataFixes(): Promise<void> {
  for (const fix of [retireSeedPromos]) {
    try {
      await fix();
    } catch (err) {
      // Never block start-up over a clean-up.
      console.error(`Data fix ${fix.name} failed:`, err);
    }
  }
}
