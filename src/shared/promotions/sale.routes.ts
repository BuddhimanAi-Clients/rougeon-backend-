import { Router } from 'express';
import * as saleController from './sale.controller.js';

export const saleRouter = Router();

saleRouter.get('/current', saleController.currentSales);
saleRouter.get('/discounts', saleController.discounts);
