import { PosPaymentMethod } from '@prisma/client';
import { z } from 'zod';
import { paginationQueryFields } from '../../shared/http/pagination.js';
import { MAX_POS_SALE_ITEMS } from '../../pos/sales/sales.constants.js';
import { posPaymentMethodSchema, refineSplitPayment, saleItemSchema, splitAmountSchema, splitPaymentSchema, walkInFields } from '../../pos/sales/sales.schemas.js';
import { PAST_SALE_WARNINGS } from '../../pos/sales/sales.service.js';

export const posSaleIdParamsSchema = z.object({ id: z.string().trim().min(1).max(128) });
export const listPosSalesQuerySchema = z
  .object({
    ...paginationQueryFields,
    staffId: z.string().trim().min(1).max(128).optional(),
    paymentMethod: z.enum(PosPaymentMethod).optional(),
    // pr: PR giveaways; discount: sales with a manual discount.
    kind: z.enum(['pr', 'discount']).optional(),
    needsReview: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    // unknown: no customer profile. past: entered after the day of the sale.
    customer: z.enum(['unknown']).optional(),
    entry: z.enum(['past']).optional(),
    saleNumber: z.string().trim().min(1).max(120).optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
  })
  .refine((value) => !value.from || !value.to || value.from <= value.to, {
    message: 'from must be before or equal to to',
  });

const pastSaleFields = z.object({
  // On the shop's clock, whatever the device's time zone.
  date: z.iso.date(),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Enter a time like 14:30'),
  items: z.array(saleItemSchema.extend({
    // What one unit was sold for, when it was not the system's price.
    price: splitAmountSchema.refine((value) => Number(value) > 0, 'The price must be more than zero').optional(),
  })).min(1).max(MAX_POS_SALE_ITEMS),
  customerProfileId: z.string().trim().min(1).max(128).optional(),
  applyMembershipDiscount: z.boolean().default(true),
  /** The cashier who sold it; the admin entering it when left out. */
  soldById: z.string().trim().min(1).max(128).optional(),
  reduceStock: z.boolean().default(true),
});

function uniqueVariants(value: { items: { variantId: string }[] }, context: z.RefinementCtx) {
  const seen = new Set<string>();
  value.items.forEach((item, index) => {
    if (seen.has(item.variantId)) context.addIssue({ code: 'custom', path: ['items', index, 'variantId'], message: 'A variant may appear only once in a sale' });
    seen.add(item.variantId);
  });
}

export const pastSalePreviewBodySchema = pastSaleFields.superRefine(uniqueVariants);
export const pastSaleBodySchema = pastSaleFields.extend({
  // One id per attempt: a resend returns the sale already saved.
  requestId: z.uuid(),
  paymentMethod: posPaymentMethodSchema,
  split: splitPaymentSchema.optional(),
  ...walkInFields,
  note: z.string().trim().min(3).max(300).optional(),
  expectedTotal: splitAmountSchema,
  confirmed: z.array(z.enum(PAST_SALE_WARNINGS)).max(PAST_SALE_WARNINGS.length).default([]),
}).superRefine((value, context) => { uniqueVariants(value, context); refineSplitPayment(value, context); });

export type PastSalePreviewBody = z.infer<typeof pastSalePreviewBodySchema>;
export type PastSaleBody = z.infer<typeof pastSaleBodySchema>;
export type PosSaleIdParams = z.infer<typeof posSaleIdParamsSchema>;
export type ListPosSalesQuery = z.infer<typeof listPosSalesQuerySchema>;
