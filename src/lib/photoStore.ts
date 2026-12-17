import fs from 'fs/promises';
import path from 'path';
import { v2 as cloudinary } from 'cloudinary';
import { config } from '../config';
import prisma from './prisma';

/**
 * Removing photos for good. Uploading is in routes/uploads.ts.
 *
 * The address of a photo comes from the person's own request, so one person could have saved
 * another's: a photo that anything else still uses is never removed, nor is one outside our folder.
 */
function idOf(url: string): { cloud: string } | { file: string } | null {
  const local = /^\/uploads\/([\w.-]+)$/.exec(url);
  if (local) return local[1].includes('..') ? null : { file: path.join(__dirname, '../../uploads', local[1]) };
  const { cloudName, folder } = config.cloudinary;
  const start = `https://res.cloudinary.com/${cloudName}/image/upload/`;
  if (!cloudName || !url.startsWith(start)) return null;
  const id = url.slice(start.length).replace(/^v\d+\//, '').replace(/\.\w+$/, '');
  return id.startsWith(`${folder}/`) && !id.includes('..') ? { cloud: id } : null;
}

async function stillUsed(url: string): Promise<boolean> {
  const counts = await Promise.all([
    prisma.user.count({ where: { avatarUrl: url } }),
    prisma.delivery.count({ where: { packageImageUrl: url } }),
    prisma.promoBanner.count({ where: { imageUrl: url } }),
    prisma.riderVerification.count({
      where: { OR: [{ idFrontUrl: url }, { idBackUrl: url }, { selfieUrl: url }, { permitUrl: url }, { vehiclePhotoUrl: url }] },
    }),
  ]);
  return counts.some((n) => n > 0);
}

/** Call after the records that pointed at the photos are gone. Returns how many could not be removed. */
export async function removePhotos(urls: Array<string | null | undefined>): Promise<number> {
  let failed = 0;
  for (const url of new Set(urls.filter((u): u is string => !!u))) {
    const at = idOf(url);
    if (!at) continue;
    let done = false;
    for (let attempt = 0; attempt < 3 && !done; attempt++) {
      try {
        if (await stillUsed(url)) { done = true; break; }
        if ('file' in at) await fs.rm(at.file, { force: true });
        else await cloudinary.uploader.destroy(at.cloud, { resource_type: 'image', invalidate: true });
        done = true;
      } catch {
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
    if (!done) failed++;
  }
  return failed;
}
