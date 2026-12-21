import { Router } from 'express';
import { validateRequest } from '../../shared/validation/validation.middleware.js';
import { reportQuerySchema } from '../reports/report.schemas.js';
import * as visitController from './visit.controller.js';

export const adminVisitRouter = Router();
adminVisitRouter.get('/', validateRequest({ query: reportQuerySchema }), visitController.report);
