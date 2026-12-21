import { z } from 'zod';
import { DEFAULT_DELIVERY_TYPE, DELIVERY_TYPES } from './delivery-types.js';

/** Where a PR giveaway goes when it is sent by courier instead of handed over. */
export const prDeliverySchema = z.object({
  name: z.string().trim().min(2, 'Enter the receiver\'s name').max(120),
  phone: z.string().trim().min(7, 'Enter the receiver\'s phone number').max(32),
  address: z.string().trim().min(5, 'Enter the full address').max(500),
  branch: z.string().trim().min(1, 'Choose the delivery area').max(120),
  deliveryType: z.enum(DELIVERY_TYPES).default(DEFAULT_DELIVERY_TYPE),
});
