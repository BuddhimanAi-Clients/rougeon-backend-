import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { logger } from '../../configs/logger.config.js';
import { AppError } from '../errors/app-error.js';
import { convertToWebMp4 } from '../media/video-convert.js';
import { SITE_VIDEO_SLOTS, publishSiteMedia } from './site-image.service.js';

// Sent in pieces so that no single request runs long enough for the proxy in
// front of the API to cut it off on a slow connection.
export const CHUNK_BYTES = 4 * 1024 * 1024;
export const MAX_SOURCE_VIDEO_BYTES = 500 * 1024 * 1024;
const EXPIRE_MS = 2 * 60 * 60_000;
const MAX_OPEN_UPLOADS = 5;

type Upload = {
  slot: string;
  dir: string;
  size: number;
  received: number;
  nextChunk: number;
  writing: boolean;
  status: 'uploading' | 'processing' | 'done' | 'failed';
  error?: string;
  url?: string;
  timer: NodeJS.Timeout;
};

// In memory: the API runs as one instance. A restart drops unfinished uploads
// and the Admin is asked to try again.
const uploads = new Map<string, Upload>();
let conversions: Promise<void> = Promise.resolve();

function discard(id: string) {
  const upload = uploads.get(id);
  if (!upload) return;
  clearTimeout(upload.timer);
  uploads.delete(id);
  void rm(upload.dir, { recursive: true, force: true });
}

function requireUpload(id: unknown) {
  const upload = typeof id === 'string' ? uploads.get(id) : undefined;
  if (!upload) throw new AppError(404, 'VIDEO_UPLOAD_NOT_FOUND', 'This upload was interrupted. Please choose the video and try again.');
  return upload;
}

export async function startVideoUpload(slot: unknown, size: unknown) {
  if (typeof slot !== 'string' || !(SITE_VIDEO_SLOTS as readonly string[]).includes(slot)) {
    throw new AppError(404, 'SITE_IMAGE_SLOT_NOT_FOUND', 'There is no video with that name on the website');
  }
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) throw new AppError(400, 'VIDEO_REQUIRED', 'A video file is required');
  if (size > MAX_SOURCE_VIDEO_BYTES) throw new AppError(400, 'VIDEO_TOO_LARGE', `Video must not exceed ${MAX_SOURCE_VIDEO_BYTES / 1024 / 1024} MB`);
  if (uploads.size >= MAX_OPEN_UPLOADS) throw new AppError(429, 'VIDEO_UPLOAD_BUSY', 'Other videos are still uploading. Try again in a few minutes.');
  const id = randomUUID();
  const dir = path.join(tmpdir(), 'rogueon-video', id);
  const timer = setTimeout(() => discard(id), EXPIRE_MS);
  timer.unref();
  uploads.set(id, { slot, dir, size, received: 0, nextChunk: 0, writing: false, status: 'uploading', timer });
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'source'), '');
  return { id, chunkSize: CHUNK_BYTES };
}

export async function addVideoChunk(id: unknown, rawIndex: unknown, body: unknown) {
  const upload = requireUpload(id);
  const index = Number(rawIndex);
  if (upload.status !== 'uploading' || !Number.isSafeInteger(index) || index < 0) throw new AppError(409, 'VIDEO_CHUNK_UNEXPECTED', 'This part of the video was not expected');
  // A retry of a part that already arrived is fine.
  if (index < upload.nextChunk) return { received: upload.received };
  if (index !== upload.nextChunk || upload.writing) throw new AppError(409, 'VIDEO_CHUNK_UNEXPECTED', 'This part of the video was not expected');
  if (!Buffer.isBuffer(body) || body.length === 0 || upload.received + body.length > upload.size) throw new AppError(400, 'VIDEO_CHUNK_INVALID', 'This part of the video is the wrong size');
  upload.writing = true;
  try {
    await appendFile(path.join(upload.dir, 'source'), body);
    upload.received += body.length;
    upload.nextChunk += 1;
  } finally {
    upload.writing = false;
  }
  return { received: upload.received };
}

export function finishVideoUpload(id: unknown) {
  const upload = requireUpload(id);
  if (upload.status !== 'uploading') return videoUploadStatus(id);
  if (upload.received !== upload.size || upload.writing) throw new AppError(409, 'VIDEO_UPLOAD_INCOMPLETE', 'The video has not finished uploading');
  upload.status = 'processing';
  conversions = conversions.then(async () => {
    try {
      const buffer = await convertToWebMp4(path.join(upload.dir, 'source'), path.join(upload.dir, 'web.mp4'));
      const published = await publishSiteMedia(upload.slot, { buffer, mimeType: 'video/mp4', extension: 'mp4', byteSize: buffer.length });
      upload.url = published.url;
      upload.status = 'done';
    } catch (error) {
      upload.status = 'failed';
      upload.error = error instanceof AppError ? error.message : 'That video could not be published. Please try again.';
      logger.warn('Website video publish failed', { slot: upload.slot, error: error instanceof Error ? error.message : String(error) });
    } finally {
      // The status stays readable until the entry expires; the files go now.
      await rm(upload.dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
  return videoUploadStatus(id);
}

export function videoUploadStatus(id: unknown) {
  const upload = requireUpload(id);
  const result = { status: upload.status, ...(upload.error ? { error: upload.error } : {}), ...(upload.url ? { url: upload.url } : {}) };
  if (upload.status === 'done' || upload.status === 'failed') {
    // Finished entries stop counting against the open-upload limit shortly after they are read.
    clearTimeout(upload.timer);
    upload.timer = setTimeout(() => discard(id as string), 60_000);
    upload.timer.unref();
  }
  return result;
}
