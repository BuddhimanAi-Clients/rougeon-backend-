import { Router } from 'express';
import { getSiteTexts } from './site-text.service.js';

export const siteTextRouter = Router();

siteTextRouter.get('/', async (_request, response) => {
  response.status(200).json({ data: await getSiteTexts() });
});
