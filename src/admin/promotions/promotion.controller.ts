import type { RequestHandler } from 'express';
import { validatedBody, validatedParams } from '../../shared/validation/validation.middleware.js';
import type { CreatePromotionBody, PromotionBody, PromotionParams, PromotionSettingsBody } from './promotion.schemas.js';
import * as promotionService from './promotion.service.js';

export const list: RequestHandler = async (_request, response) => {
  response.status(200).json({ data: await promotionService.list() });
};

export const create: RequestHandler = async (request, response) => {
  response.status(201).json({ data: await promotionService.create(validatedBody<CreatePromotionBody>(request)) });
};

export const settings: RequestHandler = async (_request, response) => {
  response.status(200).json({ data: await promotionService.settings() });
};

export const saveSettings: RequestHandler = async (request, response) => {
  response.status(200).json({ data: await promotionService.saveSettings(validatedBody<PromotionSettingsBody>(request)) });
};

export const setBanner: RequestHandler = async (request, response) => {
  response.status(200).json({ data: await promotionService.setBanner(validatedParams<PromotionParams>(request).id, request.file) });
};

export const removeBanner: RequestHandler = async (request, response) => {
  response.status(200).json({ data: await promotionService.removeBanner(validatedParams<PromotionParams>(request).id) });
};

export const update: RequestHandler = async (request, response) => {
  const { id } = validatedParams<PromotionParams>(request);
  response.status(200).json({ data: await promotionService.update(id, validatedBody<PromotionBody>(request)) });
};

export const pause: RequestHandler = async (request, response) => {
  response.status(200).json({ data: await promotionService.setPaused(validatedParams<PromotionParams>(request).id, true) });
};

export const resume: RequestHandler = async (request, response) => {
  response.status(200).json({ data: await promotionService.setPaused(validatedParams<PromotionParams>(request).id, false) });
};

export const endNow: RequestHandler = async (request, response) => {
  response.status(200).json({ data: await promotionService.endNow(validatedParams<PromotionParams>(request).id) });
};

export const remove: RequestHandler = async (request, response) => {
  await promotionService.remove(validatedParams<PromotionParams>(request).id);
  response.status(204).end();
};
