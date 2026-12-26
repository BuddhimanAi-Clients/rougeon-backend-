import { Router } from 'express';
import { envVariables } from '../../configs/env.config.js';
import { requireAuth, requireRole } from '../auth/auth.middleware.js';
import { AppError } from '../errors/app-error.js';
import { validateRequest } from '../validation/validation.middleware.js';
import * as controller from './shipping.controller.js';
import { webhookSecretMatches } from './webhook-secret.js';
import { z } from 'zod';
export const shippingRouter = Router();
const booking = z.object({ pickupBranch: z.string().trim().min(1).max(120).optional(), destinationBranch: z.string().trim().min(1).max(120).optional(), deliveryType: z.enum(['Door2Door', 'Branch2Door', 'Branch2Branch', 'Door2Branch']).optional(), packageDescription: z.string().trim().max(500).optional(), weightGrams: z.number().int().min(1).max(50_000).optional(), collectionAmount: z.string().regex(/^\d{1,10}(?:\.\d{1,2})?$/).optional() });
shippingRouter.get('/shipping/branches', controller.branches);
shippingRouter.get('/shipping/quote', validateRequest({ query: z.object({ branch: z.string().trim().min(1).max(120) }) }), controller.quote);
shippingRouter.post('/admin/orders/:id/shipment/ncm', requireAuth, requireRole(['admin']), validateRequest({ params: z.object({ id: z.string().min(1).max(128) }), body: booking }), controller.book);
// A parcel booked by hand in the NCM portal: NCM order IDs are numbers.
shippingRouter.post('/admin/orders/:id/shipment/ncm/link', requireAuth, requireRole(['admin']), validateRequest({ params: z.object({ id: z.string().min(1).max(128) }), body: z.object({ carrierOrderId: z.string().trim().regex(/^\d{1,15}$/, 'Enter the NCM order ID: numbers only') }) }), controller.link);
shippingRouter.post('/admin/orders/:id/shipment/ncm/sync', requireAuth, requireRole(['admin']), validateRequest({ params: z.object({ id: z.string().min(1).max(128) }) }), controller.sync);
shippingRouter.post('/admin/orders/:id/shipment/ncm/release', requireAuth, requireRole(['admin']), validateRequest({ params: z.object({ id: z.string().min(1).max(128) }) }), controller.release);
shippingRouter.post('/integrations/ncm/webhook/:secret', (req, _res, next) => { if (!webhookSecretMatches(typeof req.params.secret === 'string' ? req.params.secret : undefined, envVariables.NCM_WEBHOOK_SECRET)) return next(new AppError(401, 'INVALID_NCM_WEBHOOK', 'Invalid webhook endpoint')); next(); }, controller.webhook);
