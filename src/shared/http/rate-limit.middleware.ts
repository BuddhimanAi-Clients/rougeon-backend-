import type { RequestHandler } from 'express';
import { AppError } from '../errors/app-error.js';

const WINDOW_MS = 60_000;

/** Stops one address from sending more than this many requests a minute. */
export function perMinuteLimit(max: number): RequestHandler {
  let counts = new Map<string, number>();
  let resetAt = 0;
  return (request, _response, next) => {
    const now = Date.now();
    if (now >= resetAt) { counts = new Map(); resetAt = now + WINDOW_MS; }
    const key = request.ip ?? 'unknown';
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    next(count > max ? new AppError(429, 'TOO_MANY_REQUESTS', 'Too many requests. Please try again shortly.') : undefined);
  };
}
