import { Router } from 'express';
import { validateRequest } from '../../shared/validation/validation.middleware.js';
import * as orderController from './orders-admin.controller.js';
import {
  listOrdersQuerySchema,
  orderIdParamsSchema,
  refundOrderBodySchema,
  updateDeliveryBodySchema,
  updateOrderStatusBodySchema,
  verifyPaymentBodySchema,
} from './orders-admin.schemas.js';
import { discountChangeBodySchema, discountChangePreviewBodySchema } from '../../shared/orders/manual-discount.schemas.js';
import { socialOrderBodySchema, socialOrderPreviewBodySchema } from './social-order.schemas.js';

export const ordersAdminRouter = Router();

ordersAdminRouter.get('/', validateRequest({ query: listOrdersQuerySchema }), orderController.listOrders);
ordersAdminRouter.post('/', validateRequest({ body: socialOrderBodySchema }), orderController.createSocialOrder);
ordersAdminRouter.post('/preview', validateRequest({ body: socialOrderPreviewBodySchema }), orderController.previewSocialOrder);
ordersAdminRouter.get('/pending-payments', validateRequest({ query: listOrdersQuerySchema }), orderController.listPendingPayments);
ordersAdminRouter.get('/:id', validateRequest({ params: orderIdParamsSchema }), orderController.getOrder);
ordersAdminRouter.get('/:id/payments/:paymentId/proof', orderController.getPaymentProof);
ordersAdminRouter.patch('/:id/status', validateRequest({ params: orderIdParamsSchema, body: updateOrderStatusBodySchema }), orderController.updateOrderStatus);
ordersAdminRouter.patch('/:id/delivery', validateRequest({ params: orderIdParamsSchema, body: updateDeliveryBodySchema }), orderController.updateDelivery);
ordersAdminRouter.post('/:id/discount/preview', validateRequest({ params: orderIdParamsSchema, body: discountChangePreviewBodySchema }), orderController.previewDiscount);
ordersAdminRouter.patch('/:id/discount', validateRequest({ params: orderIdParamsSchema, body: discountChangeBodySchema }), orderController.changeDiscount);
ordersAdminRouter.patch('/:id/verify-payment', validateRequest({ params: orderIdParamsSchema, body: verifyPaymentBodySchema }), orderController.verifyPayment);
ordersAdminRouter.patch('/:id/refund', validateRequest({ params: orderIdParamsSchema, body: refundOrderBodySchema }), orderController.refundCodOrder);
