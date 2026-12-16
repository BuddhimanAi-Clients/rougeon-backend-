import { prisma } from '../../configs/database.config.js';
import { envVariables } from '../../configs/env.config.js';
import { logger } from '../../configs/logger.config.js';
import { isOptimisable } from './image-variants.js';
import { ensureVariants } from './media.service.js';

async function storedPhotoKeys() {
  const [products, categories, site] = await Promise.all([
    prisma.productImage.findMany({ where: { objectKey: { not: null } }, select: { objectKey: true }, orderBy: { createdAt: 'desc' } }),
    prisma.category.findMany({ where: { imageObjectKey: { not: null } }, select: { imageObjectKey: true } }),
    prisma.siteImage.findMany({ select: { objectKey: true } }),
  ]);
  return [
    ...site.map((row) => row.objectKey),
    ...categories.map((row) => row.imageObjectKey!),
    ...products.map((row) => row.objectKey!),
  ].filter(isOptimisable);
}

/**
 * Shortly after the server starts, makes the smaller copies of any photo that
 * does not have them yet (photos uploaded before this existed, or a job cut
 * short by a restart). Safe to run on every start: finished photos cost one
 * HEAD request.
 */
export function startVariantBackfill() {
  if (envVariables.NODE_ENV === 'test' || !envVariables.R2_BUCKET || !envVariables.R2_ENDPOINT) return () => undefined;
  let stopped = false;
  const timer = setTimeout(async () => {
    try {
      const keys = await storedPhotoKeys();
      let made = 0;
      for (const key of keys) {
        if (stopped) return;
        if (await ensureVariants(key)) made += 1;
      }
      logger.info('Image copies are up to date', { photos: keys.length, created: made });
    } catch (error) {
      logger.warn('Image copies backfill could not run', { error: error instanceof Error ? error.message : String(error) });
    }
  }, 5_000);
  timer.unref();
  return () => { stopped = true; clearTimeout(timer); };
}
