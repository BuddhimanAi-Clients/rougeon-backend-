import type { RequestHandler } from 'express';
import { websiteOwner } from '../../shared/guest-session/guest-session.middleware.js';
import { validatedBody } from '../../shared/validation/validation.middleware.js';
import type { CheckoutBody, MembershipProgressBody } from './checkout.schemas.js';
import * as checkoutService from './checkout.service.js';
import { getMembershipProgress } from './membership-progress.service.js';

export const membershipProgress: RequestHandler = async (request, response) => {
  response.status(200).json({ data: await getMembershipProgress(validatedBody<MembershipProgressBody>(request)) });
};

export const checkout: RequestHandler = async (request, response) => {
  response.status(201).json({
    data: await checkoutService.checkout(
      websiteOwner(request),
      validatedBody<CheckoutBody>(request),
    ),
  });
};
