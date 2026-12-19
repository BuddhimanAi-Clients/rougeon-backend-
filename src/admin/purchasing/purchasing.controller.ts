import type { RequestHandler } from 'express';
import { validatedBody, validatedParams, validatedQuery } from '../../shared/validation/validation.middleware.js';
import type {
  CatalogQuery, CloseBody, IdParams, OrdersQuery, PaymentBody, PaymentsQuery, PurchaseOrderBody, ReceiptBody, ResolutionBody, ReturnBody, ReturnsQuery, SupplierBody, VoidBody,
} from './purchasing.schemas.js';
import * as service from './purchasing.service.js';

const idOf = (request: Parameters<RequestHandler>[0]) => validatedParams<IdParams>(request).id;
const adminOf = (request: Parameters<RequestHandler>[0]) => request.auth!.user.id;

export const overview: RequestHandler = async (_request, response) => { response.status(200).json({ data: await service.overview() }); };
export const catalog: RequestHandler = async (request, response) => { response.status(200).json({ data: await service.catalog(validatedQuery<CatalogQuery>(request)) }); };

export const listSuppliers: RequestHandler = async (_request, response) => { response.status(200).json({ data: await service.listSuppliers() }); };
export const getSupplier: RequestHandler = async (request, response) => { response.status(200).json({ data: await service.getSupplier(idOf(request)) }); };
export const createSupplier: RequestHandler = async (request, response) => { response.status(201).json({ data: await service.createSupplier(validatedBody<SupplierBody>(request)) }); };
export const updateSupplier: RequestHandler = async (request, response) => { response.status(200).json({ data: await service.updateSupplier(idOf(request), validatedBody<SupplierBody>(request)) }); };
export const deleteSupplier: RequestHandler = async (request, response) => { await service.deleteSupplier(idOf(request)); response.status(204).end(); };

export const listOrders: RequestHandler = async (request, response) => { response.status(200).json(await service.listOrders(validatedQuery<OrdersQuery>(request))); };
export const getOrder: RequestHandler = async (request, response) => { response.status(200).json({ data: await service.getOrder(idOf(request)) }); };
export const createOrder: RequestHandler = async (request, response) => { response.status(201).json({ data: await service.createOrder(validatedBody<PurchaseOrderBody>(request), adminOf(request)) }); };
export const updateOrder: RequestHandler = async (request, response) => { response.status(200).json({ data: await service.updateOrder(idOf(request), validatedBody<PurchaseOrderBody>(request)) }); };
export const placeOrder: RequestHandler = async (request, response) => { response.status(200).json({ data: await service.placeOrder(idOf(request)) }); };
export const closeOrder: RequestHandler = async (request, response) => { response.status(200).json({ data: await service.closeOrder(idOf(request), validatedBody<CloseBody>(request).reason) }); };
export const reopenOrder: RequestHandler = async (request, response) => { response.status(200).json({ data: await service.reopenOrder(idOf(request)) }); };
export const cancelOrder: RequestHandler = async (request, response) => { response.status(200).json({ data: await service.cancelOrder(idOf(request)) }); };
export const deleteOrder: RequestHandler = async (request, response) => { await service.deleteOrder(idOf(request)); response.status(204).end(); };
export const receive: RequestHandler = async (request, response) => { response.status(201).json({ data: await service.receive(idOf(request), validatedBody<ReceiptBody>(request), adminOf(request)) }); };
export const voidReceipt: RequestHandler = async (request, response) => { response.status(200).json({ data: await service.voidReceipt(idOf(request), validatedBody<VoidBody>(request).reason) }); };

export const listReturns: RequestHandler = async (request, response) => { response.status(200).json(await service.listReturns(validatedQuery<ReturnsQuery>(request))); };
export const createReturn: RequestHandler = async (request, response) => { response.status(201).json({ data: await service.createReturn(validatedBody<ReturnBody>(request), adminOf(request)) }); };
export const setResolution: RequestHandler = async (request, response) => { response.status(200).json({ data: await service.setResolution(idOf(request), validatedBody<ResolutionBody>(request)) }); };
export const cancelReturn: RequestHandler = async (request, response) => { response.status(200).json({ data: await service.cancelReturn(idOf(request)) }); };

export const listPayments: RequestHandler = async (request, response) => { response.status(200).json(await service.listPayments(validatedQuery<PaymentsQuery>(request))); };
export const createPayment: RequestHandler = async (request, response) => { response.status(201).json({ data: await service.createPayment(validatedBody<PaymentBody>(request), adminOf(request)) }); };
export const deletePayment: RequestHandler = async (request, response) => { await service.deletePayment(idOf(request)); response.status(204).end(); };
