import type { RequestHandler } from 'express';
import * as saleService from './sale.service.js';

export const currentSales: RequestHandler = async (_request, response) => {
  response.status(200).json({ data: await saleService.getCurrentSales() });
};

export const discounts: RequestHandler = async (_request, response) => {
  response.status(200).json({ data: await saleService.getDiscounts() });
};
