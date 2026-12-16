import express, { Router } from 'express';
import { imageUpload, mediaUploadError } from '../../shared/media/media.middleware.js';
import * as siteImages from '../../shared/site-images/site-image.service.js';
import * as videoUploads from '../../shared/site-images/video-upload.service.js';

export const adminSiteImageRouter = Router();

adminSiteImageRouter.get('/', async (_request, response) => {
  response.status(200).json({ data: await siteImages.getSiteImages() });
});

// Videos come in pieces and are converted in the background: start, send each
// piece in order, finish, then poll until the status is done or failed.
adminSiteImageRouter.post('/:slot/video-uploads', async (request, response) => {
  response.status(201).json({ data: await videoUploads.startVideoUpload(request.params.slot, (request.body as { size?: unknown } | undefined)?.size) });
});

adminSiteImageRouter.put(
  '/video-uploads/:id/chunks/:index',
  express.raw({ type: 'application/octet-stream', limit: videoUploads.CHUNK_BYTES }),
  async (request: express.Request, response: express.Response) => {
    response.status(200).json({ data: await videoUploads.addVideoChunk(request.params.id, request.params.index, request.body) });
  },
);

adminSiteImageRouter.post('/video-uploads/:id/finish', (request, response) => {
  response.status(202).json({ data: videoUploads.finishVideoUpload(request.params.id) });
});

adminSiteImageRouter.get('/video-uploads/:id', (request, response) => {
  response.status(200).json({ data: videoUploads.videoUploadStatus(request.params.id) });
});

adminSiteImageRouter.put(
  '/:slot',
  imageUpload(siteImages.MAX_SITE_VIDEO_BYTES, 1).single('image'),
  mediaUploadError,
  async (request: import('express').Request, response: import('express').Response) => {
    response.status(200).json({ data: await siteImages.setSiteImage(request.params.slot, request.file) });
  },
);

adminSiteImageRouter.delete('/:slot', async (request, response) => {
  await siteImages.resetSiteImage(request.params.slot);
  response.status(200).json({ message: 'Using the original photo' });
});
