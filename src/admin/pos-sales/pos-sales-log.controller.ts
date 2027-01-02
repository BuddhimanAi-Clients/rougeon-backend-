import type { RequestHandler } from 'express';
import { validatedBody, validatedParams, validatedQuery } from '../../shared/validation/validation.middleware.js';
import { setSaleCustomer } from '../../pos/sales/sale-customer.service.js';
import type { SaleCustomerBody } from '../../pos/sales/sales.schemas.js';
import type { DiscountChangeBody, DiscountChangePreviewBody } from '../../shared/orders/manual-discount.schemas.js';
import { changeSaleDiscount, previewSaleDiscount } from './sale-discount.service.js';
import type { ListPosSalesQuery, PastSaleBody, PastSalePreviewBody, PosSaleIdParams } from './pos-sales-log.schemas.js';
import * as posSalesService from './pos-sales-log.service.js';

export const listPosSales: RequestHandler = async (request, response) => {
  response.status(200).json(await posSalesService.getPosSales(validatedQuery<ListPosSalesQuery>(request)));
};
export const getPosSale: RequestHandler = async (request, response) => {
  response.status(200).json({ data: await posSalesService.getPosSale(validatedParams<PosSaleIdParams>(request).id) });
};
export const resolvePosSaleReview: RequestHandler = async (request, response) => {
  response.status(200).json({
    data: await posSalesService.resolvePosSaleReview(
      validatedParams<PosSaleIdParams>(request).id,
    ),
  });
};

const actorOf = (request: Parameters<RequestHandler>[0]) => ({ id: request.auth!.user.id, name: request.auth!.user.name });

export const previewPastSale: RequestHandler = async (request, response) => {
  response.status(200).json({ data: await posSalesService.previewPastSale(actorOf(request), validatedBody<PastSalePreviewBody>(request)) });
};
export const addPastSale: RequestHandler = async (request, response) => {
  response.status(201).json({ data: await posSalesService.addPastSale(actorOf(request), validatedBody<PastSaleBody>(request)) });
};
export const previewDiscount: RequestHandler = async (request, response) => {
  response.status(200).json({ data: await previewSaleDiscount(validatedParams<PosSaleIdParams>(request).id, validatedBody<DiscountChangePreviewBody>(request)) });
};
export const changeDiscount: RequestHandler = async (request, response) => {
  response.status(200).json({ data: await changeSaleDiscount(validatedParams<PosSaleIdParams>(request).id, actorOf(request), validatedBody<DiscountChangeBody>(request)) });
};
export const setCustomer: RequestHandler = async (request, response) => {
  response.status(200).json({ data: await setSaleCustomer(validatedParams<PosSaleIdParams>(request).id, actorOf(request), validatedBody<SaleCustomerBody>(request)) });
};
