import { Router } from 'express';
import { validateRequest } from '../../shared/validation/validation.middleware.js';
import * as posSalesController from './pos-sales-log.controller.js';
import { saleCustomerBodySchema } from '../../pos/sales/sales.schemas.js';
import { discountChangeBodySchema, discountChangePreviewBodySchema } from '../../shared/orders/manual-discount.schemas.js';
import { listPosSalesQuerySchema, pastSaleBodySchema, pastSalePreviewBodySchema, posSaleIdParamsSchema } from './pos-sales-log.schemas.js';

export const posSalesLogRouter = Router();

posSalesLogRouter.get('/', validateRequest({ query: listPosSalesQuerySchema }), posSalesController.listPosSales);
posSalesLogRouter.post('/past/preview', validateRequest({ body: pastSalePreviewBodySchema }), posSalesController.previewPastSale);
posSalesLogRouter.post('/past', validateRequest({ body: pastSaleBodySchema }), posSalesController.addPastSale);
posSalesLogRouter.post('/:id/discount/preview', validateRequest({ params: posSaleIdParamsSchema, body: discountChangePreviewBodySchema }), posSalesController.previewDiscount);
posSalesLogRouter.patch('/:id/discount', validateRequest({ params: posSaleIdParamsSchema, body: discountChangeBodySchema }), posSalesController.changeDiscount);
posSalesLogRouter.patch('/:id/customer', validateRequest({ params: posSaleIdParamsSchema, body: saleCustomerBodySchema }), posSalesController.setCustomer);
posSalesLogRouter.patch(
  '/:id/resolve-review',
  validateRequest({ params: posSaleIdParamsSchema }),
  posSalesController.resolvePosSaleReview,
);
posSalesLogRouter.get('/:id', validateRequest({ params: posSaleIdParamsSchema }), posSalesController.getPosSale);
