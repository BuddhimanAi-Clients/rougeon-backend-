import { Router } from 'express';
import { validateRequest, validatedBody } from '../../shared/validation/validation.middleware.js';
import { getSiteTheme, setSiteTheme, siteThemeBodySchema } from '../../shared/site-theme/site-theme.service.js';

export const adminSiteThemeRouter = Router();

adminSiteThemeRouter.get('/', async (_request, response) => {
  response.status(200).json({ data: await getSiteTheme() });
});

adminSiteThemeRouter.put('/', validateRequest({ body: siteThemeBodySchema }), async (request, response) => {
  const { theme } = validatedBody<ReturnType<typeof siteThemeBodySchema.parse>>(request);
  response.status(200).json({ data: await setSiteTheme(theme) });
});
