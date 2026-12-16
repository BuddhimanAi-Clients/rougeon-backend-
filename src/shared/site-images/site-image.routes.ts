import { Router } from 'express';
import { getSiteImages } from './site-image.service.js';

export const siteImageRouter = Router();

siteImageRouter.get('/', async (_request, response) => {
  response.status(200).json({ data: await getSiteImages() });
});
