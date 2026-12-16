import { Router } from 'express';
import { validateRequest } from '../../shared/validation/validation.middleware.js';
import * as controller from './promotion.controller.js';
import { promotionBodySchema, promotionParamsSchema } from './promotion.schemas.js';

export const promotionRouter = Router();

const withId = validateRequest({ params: promotionParamsSchema });

promotionRouter.get('/', controller.list);
promotionRouter.post('/', validateRequest({ body: promotionBodySchema }), controller.create);
promotionRouter.patch('/:id', validateRequest({ params: promotionParamsSchema, body: promotionBodySchema }), controller.update);
promotionRouter.post('/:id/pause', withId, controller.pause);
promotionRouter.post('/:id/resume', withId, controller.resume);
promotionRouter.post('/:id/end', withId, controller.endNow);
promotionRouter.delete('/:id', withId, controller.remove);
