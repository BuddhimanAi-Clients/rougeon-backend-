import { prisma } from '../../configs/database.config.js';
import { AppError } from '../errors/app-error.js';
import { createObjectKey, deleteObject, inspectImage, inspectVideo, publicMediaUrl, uploadImage } from '../media/media.service.js';
import type { InspectedImage, InspectedVideo } from '../media/media.service.js';

/** Every place on the storefront whose photo an Admin can replace. */
export const SITE_IMAGE_SLOTS = [
  'home-hero-poster',
  'home-hero-backdrop',
  'home-film-poster',
  'home-lookbook-main',
  'home-lookbook-left',
  'home-lookbook-right',
  'home-story',
  'home-street-1',
  'home-street-2',
  'home-street-3',
  'home-street-4',
  'home-street-5',
  'home-street-6',
  'sale-classic',
  'sale-dashain',
  'sale-festive',
  'sale-midnight',
  'auth-photo',
  'share-preview',
] as const;

/** Every place on the storefront whose video an Admin can replace. Stored the same way as the photos. */
export const SITE_VIDEO_SLOTS = ['home-hero-video', 'home-film-preview-video', 'home-film-video'] as const;

export const MAX_SITE_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_SITE_VIDEO_BYTES = 50 * 1024 * 1024;

const isVideoSlot = (slot: string) => (SITE_VIDEO_SLOTS as readonly string[]).includes(slot);

function requireSlot(slot: unknown) {
  if (typeof slot !== 'string' || !([...SITE_IMAGE_SLOTS, ...SITE_VIDEO_SLOTS] as readonly string[]).includes(slot)) {
    throw new AppError(404, 'SITE_IMAGE_SLOT_NOT_FOUND', 'There is no photo or video with that name on the website');
  }
  return slot;
}

/** Replaced photos only, as `{ slot: url }`. */
export async function getSiteImages() {
  const rows = await prisma.siteImage.findMany();
  return Object.fromEntries(rows.map((row) => [row.slot, row.url]));
}

export async function setSiteImage(rawSlot: unknown, file: Express.Multer.File | undefined) {
  const slot = requireSlot(rawSlot);
  if (!file) throw new AppError(400, 'IMAGE_REQUIRED', 'Select a file');
  return publishSiteMedia(slot, isVideoSlot(slot) ? await inspectVideo(file, MAX_SITE_VIDEO_BYTES) : await inspectImage(file, MAX_SITE_IMAGE_BYTES));
}

/** Stores an already checked photo or video and makes it the one the Website shows. */
export async function publishSiteMedia(slot: string, image: InspectedImage | InspectedVideo) {
  const previous = await prisma.siteImage.findUnique({ where: { slot } });
  const objectKey = createObjectKey(`site/${slot}`, image.extension);
  await uploadImage(objectKey, image);
  const url = publicMediaUrl(objectKey);
  try {
    await prisma.siteImage.upsert({ where: { slot }, create: { slot, url, objectKey }, update: { url, objectKey } });
  } catch (error) {
    await deleteObject(objectKey).catch(() => undefined);
    throw error;
  }
  // The previous file is only removed once the new one is saved.
  if (previous) await deleteObject(previous.objectKey).catch(() => undefined);
  return { slot, url };
}

/** Goes back to the storefront's built-in photo. Safe to repeat. */
export async function resetSiteImage(rawSlot: unknown) {
  const slot = requireSlot(rawSlot);
  const previous = await prisma.siteImage.findUnique({ where: { slot } });
  await prisma.siteImage.deleteMany({ where: { slot } });
  if (previous) await deleteObject(previous.objectKey).catch(() => undefined);
}
