import { AppError } from './errors';
import { estimateDeliveryTime, priceOf, tooHeavy, type Price, type Vehicle } from './pricing';
import { roadTrip, type Point } from './roadDistance';
import { getSettings } from './settings';

/**
 * The price of one customer's trip, and the promise that the price they were shown is the price
 * they pay: an order made within 15 minutes of the quote is charged that quote, even if rush hour
 * has started or the prices were changed in between.
 *
 * The quotes are kept in this server's memory. After a restart an order is priced afresh, and the
 * app's `quotedFee` (routes/deliveries.ts) is what stops a customer being charged more than they saw.
 */

export type Quote = Price & { distanceKm: number; distanceFrom: 'road' | 'estimate'; estimatedMinutes: number };
/** `weightKg` is missing when the customer's app is one that does not ask for it. */
type Ask = { customerId: string; pickup: Point; dropoff: Point; vehicle: Vehicle; weightKg?: number };

const HOLD_MS = 15 * 60 * 1000;
const shown = new Map<string, { at: number; quote: Quote }>();
const keyOf = ({ customerId, pickup, dropoff, vehicle, weightKg }: Ask) =>
  [customerId, vehicle, weightKg ?? '', pickup.lat, pickup.lng, dropoff.lat, dropoff.lng].join('|');

/** Price a trip now and remember it as the price this customer was shown. Refuses a package the vehicle cannot carry. */
export async function makeQuote(ask: Ask): Promise<Quote> {
  const { pricing } = await getSettings();
  const heavy = tooHeavy(pricing, ask.vehicle, ask.weightKg);
  if (heavy) throw new AppError(heavy, 400);
  const trip = await roadTrip(ask.pickup, ask.dropoff);
  // Priced on the distance as it is shown, so the sum can be checked by hand.
  const distanceKm = Math.round(trip.km * 10) / 10;
  const quote: Quote = {
    ...priceOf(pricing, ask.vehicle, distanceKm, new Date(), ask.weightKg),
    distanceKm,
    distanceFrom: trip.from,
    estimatedMinutes: estimateDeliveryTime(distanceKm, trip.driveMinutes),
  };
  const key = keyOf(ask);
  shown.delete(key); // so that a renewed quote counts as the newest
  shown.set(key, { at: Date.now(), quote });
  if (shown.size > 5000) shown.delete(shown.keys().next().value as string);
  return quote;
}

/** The price for an order being made: the one shown to this customer if that is recent, otherwise a new one. */
export async function quoteForOrder(ask: Ask): Promise<Quote> {
  const hit = shown.get(keyOf(ask));
  return hit && Date.now() - hit.at < HOLD_MS ? hit.quote : makeQuote(ask);
}
