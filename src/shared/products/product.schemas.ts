import { z } from 'zod';
import { paginationQueryFields } from '../http/pagination.js';

// The POS asks for "pos" prices: a website-only sale does not reach the counter.
const channelQuerySchema = z.enum(['web', 'pos']).default('web');

const priceQuerySchema = z
  .union([z.string(), z.number().finite()])
  .transform((value) => String(value))
  .pipe(
    z
      .string()
      .regex(/^\d{1,10}(?:\.\d{1,2})?$/, 'Price must have at most two decimal places'),
  );

export const publicProductListQuerySchema = z
  .object({
    ...paginationQueryFields,
    categoryId: z.string().trim().min(1).max(128).optional(),
    categorySlug: z
      .string()
      .trim()
      .min(1)
      .max(140)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      .optional(),
    search: z.string().trim().min(1).max(180).optional(),
    // "newest" is always the shop's own order; "featured" also puts the biggest
    // discounts first while an offer runs, unless an Admin turned that off.
    sort: z.enum(['featured', 'newest', 'discount', 'price_asc', 'price_desc']).default('featured'),
    minPrice: priceQuerySchema.optional(),
    maxPrice: priceQuerySchema.optional(),
    // Only products in a live sale.
    onSale: z.enum(['true', 'false']).transform((value) => value === 'true').optional(),
    // Only products with exactly this discount.
    discount: z.coerce.number().int().min(1).max(90).optional(),
    channel: channelQuerySchema,
  })
  .superRefine((value, context) => {
    if (value.categoryId && value.categorySlug) {
      context.addIssue({
        code: 'custom',
        message: 'Use either categoryId or categorySlug, not both',
      });
    }
    if (
      value.minPrice !== undefined &&
      value.maxPrice !== undefined &&
      Number(value.minPrice) > Number(value.maxPrice)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'minPrice must be less than or equal to maxPrice',
      });
    }
  });

export const publicProductSlugParamsSchema = z.object({
  slug: z.string().trim().min(1).max(200),
});

export const publicProductQuerySchema = z.object({ channel: channelQuerySchema });

export type PublicProductListQuery = z.infer<
  typeof publicProductListQuerySchema
>;
export type PublicProductQuery = z.infer<typeof publicProductQuerySchema>;
export type PublicProductSlugParams = z.infer<
  typeof publicProductSlugParamsSchema
>;
