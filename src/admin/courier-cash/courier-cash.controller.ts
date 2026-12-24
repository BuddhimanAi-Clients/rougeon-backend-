import type { RequestHandler } from 'express';
import { validatedBody, validatedQuery } from '../../shared/validation/validation.middleware.js';
import type { ListCourierCashQuery, MarkCourierCashBody } from './courier-cash.schemas.js';
import * as courierCashService from './courier-cash.service.js';

export const list: RequestHandler = async (request, response) => {
  response.status(200).json(await courierCashService.list(validatedQuery<ListCourierCashQuery>(request)));
};
export const summary: RequestHandler = async (_request, response) => {
  response.status(200).json(await courierCashService.summary());
};
export const mark: RequestHandler = async (request, response) => {
  response.status(200).json({ data: await courierCashService.mark(request.auth!.user.id, validatedBody<MarkCourierCashBody>(request)) });
};
