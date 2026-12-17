import { Router } from 'express';
import { validateRequest, validatedBody, validatedParams } from '../../shared/validation/validation.middleware.js';
import {
  listSiteTextsForAdmin,
  resetSiteText,
  setSiteText,
  siteTextBodySchema,
  siteTextKeyParamsSchema,
} from '../../shared/site-text/site-text.service.js';

export const adminSiteTextRouter = Router();

adminSiteTextRouter.get('/', async (_request, response) => {
  response.status(200).json({ data: await listSiteTextsForAdmin() });
});

adminSiteTextRouter.put('/:key', validateRequest({ params: siteTextKeyParamsSchema, body: siteTextBodySchema }), async (request, response) => {
  const { key } = validatedParams<ReturnType<typeof siteTextKeyParamsSchema.parse>>(request);
  const { value } = validatedBody<ReturnType<typeof siteTextBodySchema.parse>>(request);
  response.status(200).json({ data: await setSiteText(key, value) });
});

adminSiteTextRouter.delete('/:key', validateRequest({ params: siteTextKeyParamsSchema }), async (request, response) => {
  const { key } = validatedParams<ReturnType<typeof siteTextKeyParamsSchema.parse>>(request);
  response.status(200).json({ data: await resetSiteText(key) });
});
