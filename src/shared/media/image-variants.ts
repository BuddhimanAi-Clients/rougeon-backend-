import sharp from 'sharp';
import { logger } from '../../configs/logger.config.js';

/**
 * Every public photo gets smaller WebP copies stored beside it:
 *   products/x/uuid.png -> products/x/uuid.w160.webp, .w640.webp, .w1400.webp
 * The Website, Admin and POS derive these names from the original URL and fall
 * back to the original while a copy does not exist yet, so keep the widths and
 * the naming in step with their `image-variants` helpers.
 */
export const VARIANT_WIDTHS = [1400, 640, 160] as const;
const QUALITY: Record<number, number> = { 1400: 82, 640: 80, 160: 78 };

// Payment QR codes and payment proofs are deliberately not on this list.
const OPTIMISABLE = /^(?:products|categories|site)\/.+(?<!\.w\d+)\.(?:png|jpe?g|webp)$/i;

export function isOptimisable(objectKey: string) {
  return OPTIMISABLE.test(objectKey);
}

export function variantKey(objectKey: string, width: number) {
  return objectKey.replace(/\.(?:png|jpe?g|webp)$/i, `.w${width}.webp`);
}

export async function renderVariant(original: Buffer, width: number) {
  return sharp(original)
    .rotate()
    .resize({ width, withoutEnlargement: true })
    .webp({ quality: QUALITY[width] ?? 80 })
    .toBuffer();
}

// One photo at a time: resizing is CPU work and must not crowd out requests.
// Deletes go through the same queue, so removing a photo cannot race the job
// that is still making its copies.
let queue: Promise<void> = Promise.resolve();

export function enqueue(label: string, job: () => Promise<void>) {
  const run = queue.then(job).catch((error: unknown) => {
    logger.warn('Image copies job failed', { job: label, error: error instanceof Error ? error.message : String(error) });
  });
  queue = run;
  return run;
}
