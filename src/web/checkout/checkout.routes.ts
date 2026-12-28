import { Router } from 'express';
import { optionalAuth } from '../../shared/auth/auth.middleware.js';
import { resolveWebsiteContext } from '../../shared/guest-session/guest-session.middleware.js';
import { perMinuteLimit } from '../../shared/http/rate-limit.middleware.js';
import { validateRequest } from '../../shared/validation/validation.middleware.js';
import * as checkoutController from './checkout.controller.js';
import { checkoutBodySchema, membershipProgressBodySchema } from './checkout.schemas.js';

export const checkoutRouter = Router();

checkoutRouter.post(
  '/',
  optionalAuth,
  resolveWebsiteContext,
  validateRequest({ body: checkoutBodySchema }),
  checkoutController.checkout,
);
checkoutRouter.post('/membership-progress', perMinuteLimit(60), validateRequest({ body: membershipProgressBodySchema }), checkoutController.membershipProgress);
