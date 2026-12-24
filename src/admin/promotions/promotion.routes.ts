import { Router } from 'express';
import { imageUpload, mediaUploadError } from '../../shared/media/media.middleware.js';
import { validateRequest } from '../../shared/validation/validation.middleware.js';
import * as controller from './promotion.controller.js';
import { createPromotionBodySchema, promotionBodySchema, promotionParamsSchema, promotionSettingsBodySchema } from './promotion.schemas.js';

const MAX_BANNER_BYTES = 8 * 1024 * 1024;

export const promotionRouter = Router();

const withId = validateRequest({ params: promotionParamsSchema });

promotionRouter.get('/', controller.list);
promotionRouter.post('/', validateRequest({ body: createPromotionBodySchema }), controller.create);
promotionRouter.get('/settings', controller.settings);
promotionRouter.put('/settings', validateRequest({ body: promotionSettingsBodySchema }), controller.saveSettings);
promotionRouter.patch('/:id', validateRequest({ params: promotionParamsSchema, body: promotionBodySchema }), controller.update);
promotionRouter.put('/:id/banner', withId, imageUpload(MAX_BANNER_BYTES, 1).single('image'), mediaUploadError, controller.setBanner);
promotionRouter.delete('/:id/banner', withId, controller.removeBanner);
promotionRouter.post('/:id/pause', withId, controller.pause);
promotionRouter.post('/:id/resume', withId, controller.resume);
promotionRouter.post('/:id/end', withId, controller.endNow);
promotionRouter.delete('/:id', withId, controller.remove);
