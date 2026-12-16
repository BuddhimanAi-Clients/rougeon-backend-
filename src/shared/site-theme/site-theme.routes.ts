import { Router } from 'express';
import { getSiteTheme } from './site-theme.service.js';

export const siteThemeRouter = Router();

siteThemeRouter.get('/', async (_request, response) => {
  response.status(200).json({ data: await getSiteTheme() });
});
