import { perMinuteLimit } from '../../shared/http/rate-limit.middleware.js';

/** Stops one address from flooding the visit tables. Generous: many phones on one Nepali mobile network can share an address. */
export const visitRateLimit = perMinuteLimit(600);
