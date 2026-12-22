import { z } from 'zod';
import { paginationQueryFields } from '../../shared/http/pagination.js';
import { prDeliverySchema } from '../../shared/shipping/pr-delivery.schemas.js';
import {
  MAX_POS_ITEM_QUANTITY,
  MAX_POS_SALE_ITEMS,
} from './sales.constants.js';

export const saleItemSchema = z.object({
  variantId: z.string().trim().min(1).max(128),
  qty: z.number().int().positive().max(MAX_POS_ITEM_QUANTITY),
});

export const posPaymentMethodSchema = z.enum(['cash', 'qr', 'split']);

export const splitAmountSchema = z.string().regex(/^\d{1,10}(?:\.\d{1,2})?$/, 'Must be an amount with at most two decimal places');

// Part cash, part QR. The server checks the two add up to its own total.
export const splitPaymentSchema = z.object({
  cashAmount: splitAmountSchema,
  qrAmount: splitAmountSchema,
});

export function refineSplitPayment(
  value: { paymentMethod: 'cash' | 'qr' | 'split'; split?: { cashAmount: string; qrAmount: string } | undefined },
  context: z.RefinementCtx,
) {
  if (value.paymentMethod === 'split' && !value.split) {
    context.addIssue({ code: 'custom', path: ['split'], message: 'Cash and QR amounts are required for a split payment' });
  }
  if (value.paymentMethod !== 'split' && value.split) {
    context.addIssue({ code: 'custom', path: ['split'], message: 'Split amounts are only allowed with the split payment method' });
  }
  if (value.paymentMethod === 'split' && value.split) {
    for (const key of ['cashAmount', 'qrAmount'] as const) {
      if (!(Number(value.split[key]) > 0)) {
        context.addIssue({ code: 'custom', path: ['split', key], message: 'Each part of a split payment must be more than zero' });
      }
    }
  }
}

/**
 * A discount the cashier chooses at the till.
 * discount: a percentage or a fixed amount off, with a reason.
 * pr: the goods are given away free (PR, influencer seeding, gifts); the
 * recipient is recorded and the stock leaves as a PR giveaway.
 */
export const manualDiscountSchema = z
  .object({
    kind: z.enum(['discount', 'pr']),
    percent: z.string().regex(/^\d{1,3}(?:\.\d{1,2})?$/, 'Must be a percentage with at most two decimal places').optional(),
    amount: splitAmountSchema.optional(),
    reason: z.string().trim().min(3, 'Give a reason of at least 3 characters').max(300),
    recipient: z.string().trim().min(2).max(120).optional(),
    delivery: prDeliverySchema.optional(),
  })
  .superRefine((value, context) => {
    if (value.kind === 'pr') {
      if (!value.recipient) context.addIssue({ code: 'custom', path: ['recipient'], message: 'Enter who the PR items are for' });
      if (value.percent !== undefined || value.amount !== undefined) context.addIssue({ code: 'custom', path: ['kind'], message: 'A PR giveaway is always 100% off' });
      return;
    }
    if ((value.percent === undefined) === (value.amount === undefined)) {
      context.addIssue({ code: 'custom', path: ['percent'], message: 'Give either a percentage or an amount' });
    }
    if (value.percent !== undefined && !(Number(value.percent) > 0 && Number(value.percent) <= 100)) {
      context.addIssue({ code: 'custom', path: ['percent'], message: 'The percentage must be more than 0 and at most 100' });
    }
    if (value.amount !== undefined && !(Number(value.amount) > 0)) {
      context.addIssue({ code: 'custom', path: ['amount'], message: 'The amount must be more than zero' });
    }
    if (value.recipient !== undefined) context.addIssue({ code: 'custom', path: ['recipient'], message: 'A recipient is only recorded for PR giveaways' });
    if (value.delivery !== undefined) context.addIssue({ code: 'custom', path: ['delivery'], message: 'Only a PR giveaway can be sent by courier here' });
  });

/** What someone who gave no profile did share, if anything. */
export const walkInFields = {
  walkInName: z.string().trim().min(1).max(120).optional(),
  walkInPhone: z.string().trim().min(5).max(32).optional(),
};

/** Link a profile, or note a name or number (empty clears them). */
export const saleCustomerBodySchema = z.union([
  z.object({ customerProfileId: z.string().trim().min(1).max(128) }).strict(),
  z.object({ walkInName: z.string().trim().max(120), walkInPhone: z.string().trim().max(32) }).strict(),
]);
export type SaleCustomerBody = z.infer<typeof saleCustomerBodySchema>;

export const saleIdParamsSchema = z.object({
  id: z.string().trim().min(1).max(128),
});

export const createSaleBodySchema = z
  .object({
    items: z.array(saleItemSchema).min(1).max(MAX_POS_SALE_ITEMS),
    paymentMethod: posPaymentMethodSchema,
    split: splitPaymentSchema.optional(),
    // Required for a sale; optional for a PR giveaway to someone who is not a member.
    customerProfileId: z.string().trim().min(1).max(128).optional(),
    // The customer chose not to give any details. Said explicitly, so a till
    // that merely forgot to ask is still refused.
    walkIn: z.boolean().default(false),
    ...walkInFields,
    // The subtotal on the cashier's screen, so a sale that starts or ends
    // mid-ticket never changes the amount after the customer has paid.
    expectedSubtotal: splitAmountSchema.optional(),
    // One id per attempt. A browser may resend a request by itself when the
    // connection drops; the same id returns the first sale instead of a second one.
    requestId: z.uuid().optional(),
    // A cashier may withhold a membership discount the customer qualifies for.
    // The server decides whether there was a discount to withhold and records
    // who did it and why; it can never be used to grant a discount.
    applyMembershipDiscount: z.boolean().default(true),
    discountWaiverReason: z.string().trim().min(3).max(300).optional(),
    manualDiscount: manualDiscountSchema.optional(),
  })
  .superRefine((value, context) => {
    refineSplitPayment(value, context);
    if (value.walkIn && value.customerProfileId) {
      context.addIssue({ code: 'custom', path: ['walkIn'], message: 'A sale has either a customer or no customer details' });
    }
    if (!value.walkIn && (value.walkInName || value.walkInPhone)) {
      context.addIssue({ code: 'custom', path: ['walkIn'], message: 'A name or number is only noted on a sale without a customer profile' });
    }
    if (!value.customerProfileId && !value.walkIn && value.manualDiscount?.kind !== 'pr') {
      context.addIssue({ code: 'custom', path: ['customerProfileId'], message: 'Select a customer for this sale' });
    }
    if (value.manualDiscount?.kind === 'pr' && value.paymentMethod === 'split') {
      context.addIssue({ code: 'custom', path: ['paymentMethod'], message: 'A PR giveaway takes no payment' });
    }
    if (!value.applyMembershipDiscount && !value.discountWaiverReason) {
      context.addIssue({
        code: 'custom',
        path: ['discountWaiverReason'],
        message: 'A reason is required when the membership discount is not applied',
      });
    }
    const variantIds = new Set<string>();
    for (const [index, item] of value.items.entries()) {
      if (variantIds.has(item.variantId)) {
        context.addIssue({
          code: 'custom',
          path: ['items', index, 'variantId'],
          message: 'A variant may appear only once in a sale',
        });
      }
      variantIds.add(item.variantId);
    }
  });

export const listSalesQuerySchema = z.object({
  ...paginationQueryFields,
  // unknown: sales without a customer profile. An admin sees every cashier's.
  customer: z.enum(['unknown']).optional(),
});

export const prReceiversQuerySchema = z.object({ search: z.string().trim().min(1).max(120).optional() });

export type PrReceiversQuery = z.infer<typeof prReceiversQuerySchema>;
export type SaleIdParams = z.infer<typeof saleIdParamsSchema>;
export type CreateSaleBody = z.infer<typeof createSaleBodySchema>;
export type ListSalesQuery = z.infer<typeof listSalesQuerySchema>;
