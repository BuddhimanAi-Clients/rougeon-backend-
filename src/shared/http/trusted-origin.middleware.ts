import type { RequestHandler } from 'express';
import { envVariables } from '../../configs/env.config.js';
import { AppError } from '../errors/app-error.js';

const READ_ONLY = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Browsers attach the login cookie even when another website sends the request, and always say
 * where it came from. Requests with no Origin come from servers (such as courier webhooks), which
 * have no login cookie to misuse.
 */
export const trustedOrigin: RequestHandler = (request, _response, next) => {
  const origin = request.get('origin');
  if (READ_ONLY.has(request.method) || !origin || envVariables.CORS_ORIGINS.includes(origin)) {
    next();
    return;
  }
  next(new AppError(403, 'ORIGIN_NOT_ALLOWED', 'This website is not allowed to do that'));
};
