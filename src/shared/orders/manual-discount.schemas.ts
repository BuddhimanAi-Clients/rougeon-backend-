import { z } from 'zod';

// A percentage of the goods or a fixed amount off them, like at the till. Delivery is never discounted.
export const discountFields = {
  percent: z.string().regex(/^\d{1,3}(?:\.\d{1,2})?$/, 'Must be a percentage with at most two decimal places').refine((value) => Number(value) > 0 && Number(value) <= 100, 'The percentage must be more than 0 and at most 100').optional(),
  amount: z.string().regex(/^\d{1,10}(?:\.\d{1,2})?$/, 'Enter the discount in rupees').refine((value) => Number(value) > 0, 'The amount must be more than zero').optional(),
};
export const percentOrAmount = (discount: { percent?: string | undefined; amount?: string | undefined }) => (discount.percent === undefined) !== (discount.amount === undefined);
export const percentOrAmountError = { path: ['percent'], message: 'Give either a percentage or an amount' };
export const discountReason = z.string().trim().min(3, 'Give a reason of at least 3 characters').max(300);

const money = z.string().regex(/^\d{1,10}(?:\.\d{1,2})?$/, 'Enter an amount in rupees');

/** Changing the discount of something already saved. Null takes the discount away. */
const changeFields = {
  discount: z.object(discountFields).strict().refine(percentOrAmount, percentOrAmountError).nullable(),
  // Orders: what the customer paid the store. Split counter sales: the cash part. Left out: worked out.
  paid: money.optional(),
};
export const discountChangePreviewBodySchema = z.object(changeFields).strict();
export const discountChangeBodySchema = z.object({
  ...changeFields,
  reason: discountReason,
  // The total the Admin saw. Nothing is saved when it is another one by now.
  expectedTotal: money,
  // Needed when money that already changed hands is recorded differently.
  moneyConfirmed: z.boolean().default(false),
}).strict();

export type DiscountChangePreviewBody = z.infer<typeof discountChangePreviewBodySchema>;
export type DiscountChangeBody = z.infer<typeof discountChangeBodySchema>;
