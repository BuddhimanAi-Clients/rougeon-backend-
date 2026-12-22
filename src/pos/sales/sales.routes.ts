import { Router } from 'express';
import { requireRole } from '../../shared/auth/auth.middleware.js';
import { validateRequest } from '../../shared/validation/validation.middleware.js';
import {
  createSaleController,
  getSale,
  listPrReceivers,
  listSales,
  setCustomer,
} from './sales.controller.js';
import {
  createSaleBodySchema,
  listSalesQuerySchema,
  prReceiversQuerySchema,
  saleCustomerBodySchema,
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

// Only an admin changes a finished sale's customer.
salesRouter.patch(
  '/:id/customer',
  requireRole(['admin']),
  validateRequest({ params: saleIdParamsSchema, body: saleCustomerBodySchema }),
  setCustomer,
);
