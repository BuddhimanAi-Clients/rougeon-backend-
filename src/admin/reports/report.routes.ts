import { Router, type RequestHandler } from 'express';
import { validatedQuery, validateRequest } from '../../shared/validation/validation.middleware.js';
import { gatherPeriod } from './report.data.js';
import { reportQuerySchema, type ReportQuery } from './report.schemas.js';
import { buildReport, computeReport, previousPeriod, reportOverview } from './report.service.js';
import { reportWorkbook } from './report.workbook.js';

const overview: RequestHandler = async (request, response) => {
  response.status(200).json({ data: await reportOverview(validatedQuery<ReportQuery>(request)) });
};

const exportExcel: RequestHandler = async (request, response) => {
  const query = validatedQuery<ReportQuery>(request);
  const now = new Date();
  const before = previousPeriod(query.from, query.to);
  const [{ data, report }, previous] = await Promise.all([buildReport(query, now), gatherPeriod(before.from, before.to, now).then(computeReport)]);
  const file = await reportWorkbook(report, data, previous);
  const name = query.from === query.to ? `rogueon-report-${query.from}.xlsx` : `rogueon-report-${query.from}-to-${query.to}.xlsx`;
  response.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  response.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  response.setHeader('Cache-Control', 'no-store');
  response.status(200).send(file);
};

export const reportRouter = Router();
reportRouter.get('/', validateRequest({ query: reportQuerySchema }), overview);
reportRouter.get('/export', validateRequest({ query: reportQuerySchema }), exportExcel);
