import { Router, Request, Response } from 'express';
import { AppError } from '../lib/errors';
import { asyncHandler } from '../lib/asyncHandler';
import { authenticate } from '../middleware/auth';
import { describePoint, searchPlaces } from '../lib/placeSearch';

/**
 * Address search + "what is at this pin?" for the delivery flow. The work is in lib/placeSearch.ts;
 * it is behind our own address so the map services can be changed without an app release.
 */
const router = Router();
router.use(authenticate);

// ─── SEARCH ─────────────────────────────────────────────
// Each result carries `match`: 'full' (has everything typed), 'part', or 'area' (only the area the
// text names was found). App versions before 1.1.16 ignore it.
router.get(
  '/search',
  asyncHandler(async (req: Request, res: Response) => {
    const q = String(req.query.q || '').trim().slice(0, 120);
    if (q.length < 3) return res.json({ success: true, data: [] });
    const { places } = await searchPlaces(q);
    res.json({ success: true, data: places });
  })
);

// ─── REVERSE (what is at this pin?) ─────────────────────
router.get(
  '/reverse',
  asyncHandler(async (req: Request, res: Response) => {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      throw new AppError('lat and lng are required', 400);
    }
    const { data } = await describePoint(lat, lng);
    res.json({ success: true, data });
  })
);

export default router;
