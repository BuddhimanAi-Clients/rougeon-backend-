import { Router } from 'express';
import { imageUpload, mediaUploadError } from '../../shared/media/media.middleware.js';
import * as siteImages from '../../shared/site-images/site-image.service.js';

export const adminSiteImageRouter = Router();

adminSiteImageRouter.get('/', async (_request, response) => {
  response.status(200).json({ data: await siteImages.getSiteImages() });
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
