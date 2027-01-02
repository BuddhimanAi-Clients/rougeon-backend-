import type { Request, RequestHandler } from 'express';
import { validatedBody, validatedParams, validatedQuery } from '../../shared/validation/validation.middleware.js';
import type { ListReturnsQuery, PlaceItemBody, ReturnBody, ReturnPreviewBody, ReturnSourceQuery, SettleReturnBody } from './return.schemas.js';
import * as returnService from './return.service.js';

const actorOf = (request: Request) => ({ id: request.auth!.user.id, name: request.auth!.user.name });
const idOf = (request: Request) => validatedParams<{ id: string }>(request).id;

export const list: RequestHandler = async (request, response) => { response.json(await returnService.listReturns(validatedQuery<ListReturnsQuery>(request))); };
export const summary: RequestHandler = async (_request, response) => { response.json(await returnService.summary()); };
export const source: RequestHandler = async (request, response) => { response.json({ data: await returnService.getSource(validatedQuery<ReturnSourceQuery>(request)) }); };
export const preview: RequestHandler = async (request, response) => { response.json({ data: await returnService.previewReturn(validatedBody<ReturnPreviewBody>(request)) }); };
export const create: RequestHandler = async (request, response) => { response.status(201).json({ data: await returnService.createReturn(actorOf(request), validatedBody<ReturnBody>(request)) }); };
export const get: RequestHandler = async (request, response) => { response.json({ data: await returnService.getReturn(idOf(request)) }); };
export const settle: RequestHandler = async (request, response) => { response.json({ data: await returnService.settleReturn(idOf(request), actorOf(request), validatedBody<SettleReturnBody>(request)) }); };
export const unsettle: RequestHandler = async (request, response) => { response.json({ data: await returnService.unsettleReturn(idOf(request)) }); };
export const cancel: RequestHandler = async (request, response) => { response.json({ data: await returnService.cancelReturn(idOf(request), actorOf(request)) }); };
export const placeItem: RequestHandler = async (request, response) => {
  const { id, itemId } = validatedParams<{ id: string; itemId: string }>(request);
  response.json({ data: await returnService.placeItem(id, itemId, validatedBody<PlaceItemBody>(request)) });
};
