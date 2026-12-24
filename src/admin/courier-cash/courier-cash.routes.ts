import { Router } from 'express';
import { validateRequest } from '../../shared/validation/validation.middleware.js';
import * as courierCashController from './courier-cash.controller.js';
import { listCourierCashQuerySchema, markCourierCashBodySchema } from './courier-cash.schemas.js';

export const courierCashRouter = Router();

courierCashRouter.get('/', validateRequest({ query: listCourierCashQuerySchema }), courierCashController.list);
courierCashRouter.get('/summary', courierCashController.summary);
courierCashRouter.patch('/', validateRequest({ body: markCourierCashBodySchema }), courierCashController.mark);
