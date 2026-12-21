import type { RequestHandler } from 'express';
import { validatedBody, validatedParams } from '../../shared/validation/validation.middleware.js';
import type { VisitBody, VisitEventBody, VisitParams } from './visit.schemas.js';
import * as visitService from './visit.service.js';
import { isBot } from './visit.source.js';

export const create: RequestHandler = async (request, response) => {
  if (!isBot(request.get('user-agent'))) await visitService.recordVisit(validatedBody<VisitBody>(request));
  response.status(204).end();
};

export const createEvent: RequestHandler = async (request, response) => {
  await visitService.recordEvent(validatedParams<VisitParams>(request).id, validatedBody<VisitEventBody>(request));
  response.status(204).end();
};
