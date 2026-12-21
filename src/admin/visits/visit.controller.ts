import type { RequestHandler } from 'express';
import { validatedQuery } from '../../shared/validation/validation.middleware.js';
import type { ReportQuery } from '../reports/report.schemas.js';
import * as visitService from './visit.service.js';

export const report: RequestHandler = async (request, response) => {
  response.status(200).json({ data: await visitService.visitReport(validatedQuery<ReportQuery>(request)) });
};
