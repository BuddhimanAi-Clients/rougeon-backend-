import { Router } from 'express';
import { validateRequest } from '../../shared/validation/validation.middleware.js';
import {
  createSaleController,
  getSale,
  listPrReceivers,
  listSales,
} from './sales.controller.js';
import {
  createSaleBodySchema,
  listSalesQuerySchema,
  prReceiversQuerySchema,
  saleIdParamsSchema,
} from './sales.schemas.js';

export const salesRouter = Router();

salesRouter.post(
  '/',
  validateRequest({ body: createSaleBodySchema }),
  createSaleController,
);

salesRouter.get(
  '/',
  validateRequest({ query: listSalesQuerySchema }),
  listSales,
);

salesRouter.get(
  '/pr-receivers',
  validateRequest({ query: prReceiversQuerySchema }),
  listPrReceivers,
);

salesRouter.get(
  '/:id',
  validateRequest({ params: saleIdParamsSchema }),
  getSale,
);
