import { OrderSource } from '@prisma/client';
import { z } from 'zod';
import { birthdaySchema } from '../../shared/customers/customer.schemas.js';
import { DEFAULT_DELIVERY_TYPE, DELIVERY_TYPES, SELF_PICKUP } from '../../shared/shipping/delivery-types.js';

export const SOCIAL_SOURCES = [OrderSource.instagram, OrderSource.facebook, OrderSource.tiktok, OrderSource.whatsapp, OrderSource.phone, OrderSource.other] as const;

const items = z.array(z.object({ variantId: z.string().trim().min(1).max(128), qty: z.number().int().min(1).max(999) }).strict()).min(1, 'Add at least one product').max(50)
  .refine((lines) => new Set(lines.map((line) => line.variantId)).size === lines.length, 'Each colour and size can be listed once');
const paymentMethod = z.enum(['qr', 'cod']);
const deliveryType = z.enum([...DELIVERY_TYPES, SELF_PICKUP]).default(DEFAULT_DELIVERY_TYPE);
const branch = z.string().trim().min(1, 'Choose the delivery area').max(120);

// Nobody collects cash for a pickup, so it is paid in full before it is handed over.
const pickupIsPaid = (order: { deliveryType: string; paymentMethod: string }) => order.deliveryType !== SELF_PICKUP || order.paymentMethod === 'qr';
const pickupPaidError = { path: ['paymentMethod'], message: 'A pickup order must be paid in full' };

// A percentage of the goods or a fixed amount off them, like at the till. Delivery is never discounted.
const discountFields = {
  percent: z.string().regex(/^\d{1,3}(?:\.\d{1,2})?$/, 'Must be a percentage with at most two decimal places').refine((value) => Number(value) > 0 && Number(value) <= 100, 'The percentage must be more than 0 and at most 100').optional(),
  amount: z.string().regex(/^\d{1,10}(?:\.\d{1,2})?$/, 'Enter the discount in rupees').refine((value) => Number(value) > 0, 'The amount must be more than zero').optional(),
};
const percentOrAmount = (discount: { percent?: string | undefined; amount?: string | undefined }) => (discount.percent === undefined) !== (discount.amount === undefined);
const percentOrAmountError = { path: ['percent'], message: 'Give either a percentage or an amount' };

// Without a delivery area the goods are priced and delivery is left open.
export const socialOrderPreviewBodySchema = z.object({ items, paymentMethod, deliveryType, branch: branch.optional(), discount: z.object(discountFields).strict().refine(percentOrAmount, percentOrAmountError).optional() }).strict().refine(pickupIsPaid, pickupPaidError);

export const socialOrderBodySchema = z.object({
  // Made by the browser, so pressing the button again never makes a second order.
  requestId: z.uuid(),
  source: z.enum(SOCIAL_SOURCES),
  sourceHandle: z.string().trim().max(120).optional().transform((value) => value || undefined),
  items,
  customer: z.object({
    name: z.string().trim().min(2, 'Enter the customer\'s name').max(120),
    phone: z.string().trim().min(7, 'Enter the customer\'s phone number').max(32),
    address: z.string().trim().min(5, 'Enter the full address').max(500).optional(),
    email: z.email().max(320).optional(),
    birthday: birthdaySchema.optional(),
  }).strict(),
  // Both are needed for the courier, and left out for a pickup.
  branch: branch.optional(),
  deliveryType,
  paymentMethod,
  // Saved with the order, under the Admin's name.
  discount: z.object({ ...discountFields, reason: z.string().trim().min(3, 'Give a reason of at least 3 characters').max(300) }).strict().refine(percentOrAmount, percentOrAmountError).optional(),
  // The Admin has seen the money arrive; the order starts as confirmed.
  paymentReceived: z.literal(true, 'Confirm that the payment was received'),
  // What the customer really paid. Left out: exactly what the website would ask.
  amountReceived: z.string().regex(/^\d{1,10}(?:\.\d{1,2})?$/, 'Enter the amount the customer paid').refine((value) => Number(value) > 0, 'Enter the amount the customer paid').optional(),
  staffNote: z.string().trim().max(1_000).optional().transform((value) => value || undefined),
  // The total the Admin told the customer. The order stops if it changed.
  expectedTotal: z.string().regex(/^\d{1,10}(?:\.\d{1,2})?$/),
  bookNow: z.boolean().default(false),
}).strict().refine(pickupIsPaid, pickupPaidError).superRefine((order, context) => {
  if (order.deliveryType === SELF_PICKUP) {
    if (order.bookNow) context.addIssue({ code: 'custom', path: ['bookNow'], message: 'A pickup order has no courier to book' });
    return;
  }
  if (!order.branch) context.addIssue({ code: 'custom', path: ['branch'], message: 'Choose the delivery area' });
  if (!order.customer.address) context.addIssue({ code: 'custom', path: ['customer', 'address'], message: 'Enter the full address' });
});

export type SocialOrderPreviewBody = z.infer<typeof socialOrderPreviewBodySchema>;
export type SocialOrderBody = z.infer<typeof socialOrderBodySchema>;
