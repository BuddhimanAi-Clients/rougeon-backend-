import { Router } from 'express';
import { validateRequest } from '../../shared/validation/validation.middleware.js';
import * as controller from './return.controller.js';
import { listReturnsQuerySchema, placeItemBodySchema, returnBodySchema, returnIdParamsSchema, returnItemParamsSchema, returnPreviewBodySchema, returnSourceQuerySchema, settleReturnBodySchema } from './return.schemas.js';

export const returnRouter = Router();

returnRouter.get('/', validateRequest({ query: listReturnsQuerySchema }), controller.list);
returnRouter.get('/summary', controller.summary);
returnRouter.get('/source', validateRequest({ query: returnSourceQuerySchema }), controller.source);
returnRouter.post('/preview', validateRequest({ body: returnPreviewBodySchema }), controller.preview);
returnRouter.post('/', validateRequest({ body: returnBodySchema }), controller.create);
returnRouter.get('/:id', validateRequest({ params: returnIdParamsSchema }), controller.get);
returnRouter.post('/:id/settle', validateRequest({ params: returnIdParamsSchema, body: settleReturnBodySchema }), controller.settle);
returnRouter.post('/:id/unsettle', validateRequest({ params: returnIdParamsSchema }), controller.unsettle);
returnRouter.post('/:id/cancel', validateRequest({ params: returnIdParamsSchema }), controller.cancel);
returnRouter.post('/:id/items/:itemId/place', validateRequest({ params: returnItemParamsSchema, body: placeItemBodySchema }), controller.placeItem);
