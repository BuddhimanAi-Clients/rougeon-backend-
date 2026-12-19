import { Router } from 'express';
import { validateRequest } from '../../shared/validation/validation.middleware.js';
import * as controller from './purchasing.controller.js';
import {
  catalogQuerySchema, closeBodySchema, idParamsSchema, ordersQuerySchema, paymentBodySchema, paymentsQuerySchema, purchaseOrderBodySchema,
  receiptBodySchema, resolutionBodySchema, returnBodySchema, returnsQuerySchema, supplierBodySchema, voidBodySchema,
} from './purchasing.schemas.js';

export const purchasingRouter = Router();

const withId = validateRequest({ params: idParamsSchema });
const withIdAnd = (body: NonNullable<Parameters<typeof validateRequest>[0]['body']>) => validateRequest({ params: idParamsSchema, body });

purchasingRouter.get('/overview', controller.overview);
purchasingRouter.get('/catalog', validateRequest({ query: catalogQuerySchema }), controller.catalog);

purchasingRouter.get('/suppliers', controller.listSuppliers);
purchasingRouter.post('/suppliers', validateRequest({ body: supplierBodySchema }), controller.createSupplier);
purchasingRouter.get('/suppliers/:id', withId, controller.getSupplier);
purchasingRouter.put('/suppliers/:id', withIdAnd(supplierBodySchema), controller.updateSupplier);
purchasingRouter.delete('/suppliers/:id', withId, controller.deleteSupplier);

purchasingRouter.get('/orders', validateRequest({ query: ordersQuerySchema }), controller.listOrders);
purchasingRouter.post('/orders', validateRequest({ body: purchaseOrderBodySchema }), controller.createOrder);
purchasingRouter.get('/orders/:id', withId, controller.getOrder);
purchasingRouter.put('/orders/:id', withIdAnd(purchaseOrderBodySchema), controller.updateOrder);
purchasingRouter.delete('/orders/:id', withId, controller.deleteOrder);
purchasingRouter.post('/orders/:id/place', withId, controller.placeOrder);
purchasingRouter.post('/orders/:id/close', withIdAnd(closeBodySchema), controller.closeOrder);
purchasingRouter.post('/orders/:id/reopen', withId, controller.reopenOrder);
purchasingRouter.post('/orders/:id/cancel', withId, controller.cancelOrder);
purchasingRouter.post('/orders/:id/receipts', withIdAnd(receiptBodySchema), controller.receive);
purchasingRouter.post('/receipts/:id/void', withIdAnd(voidBodySchema), controller.voidReceipt);

purchasingRouter.get('/returns', validateRequest({ query: returnsQuerySchema }), controller.listReturns);
purchasingRouter.post('/returns', validateRequest({ body: returnBodySchema }), controller.createReturn);
purchasingRouter.patch('/returns/:id/resolution', withIdAnd(resolutionBodySchema), controller.setResolution);
purchasingRouter.post('/returns/:id/cancel', withId, controller.cancelReturn);

purchasingRouter.get('/payments', validateRequest({ query: paymentsQuerySchema }), controller.listPayments);
purchasingRouter.post('/payments', validateRequest({ body: paymentBodySchema }), controller.createPayment);
purchasingRouter.delete('/payments/:id', withId, controller.deletePayment);
