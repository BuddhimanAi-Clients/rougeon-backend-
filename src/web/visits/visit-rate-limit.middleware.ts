import type { RequestHandler } from 'express';
import { AppError } from '../../shared/errors/app-error.js';

const WINDOW_MS = 60_000;
// Generous: many phones on one Nepali mobile network can share an address.
const MAX_PER_WINDOW = 600;
let counts = new Map<string, number>();
let resetAt = 0;

/** Stops one address from flooding the visit tables. */
export const visitRateLimit: RequestHandler = (request, _response, next) => {
  const now = Date.now();
  if (now >= resetAt) { counts = new Map(); resetAt = now + WINDOW_MS; }
  const key = request.ip ?? 'unknown';
  const count = (counts.get(key) ?? 0) + 1;
  counts.set(key, count);
  next(count > MAX_PER_WINDOW ? new AppError(429, 'TOO_MANY_REQUESTS', 'Too many requests. Please try again shortly.') : undefined);
};
