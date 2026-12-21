import { Router } from 'express';
import { validateRequest } from '../../shared/validation/validation.middleware.js';
import * as visitController from './visit.controller.js';
import { visitRateLimit } from './visit-rate-limit.middleware.js';
import { visitBodySchema, visitEventBodySchema, visitParamsSchema } from './visit.schemas.js';

export const visitRouter = Router();

visitRouter.use(visitRateLimit);
visitRouter.post('/', validateRequest({ body: visitBodySchema }), visitController.create);
visitRouter.post('/:id/events', validateRequest({ params: visitParamsSchema, body: visitEventBodySchema }), visitController.createEvent);
