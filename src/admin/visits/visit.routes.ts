import { Router } from 'express';
import { validateRequest } from '../../shared/validation/validation.middleware.js';
import * as visitController from './visit.controller.js';
import { visitReportQuerySchema } from './visit.schemas.js';

export const adminVisitRouter = Router();
adminVisitRouter.get('/', validateRequest({ query: visitReportQuerySchema }), visitController.report);
