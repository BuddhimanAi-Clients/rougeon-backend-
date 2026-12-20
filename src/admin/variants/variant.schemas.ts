import { z } from 'zod';

const moneySchema = z
  .union([z.string(), z.number().finite()])
  .transform((value) => String(value))
  .pipe(z.string().regex(/^\d{1,10}(?:\.\d{1,2})?$/, 'Price must have at most two decimal places'))
  .refine((value) => Number(value) > 0, 'Price must be greater than zero');
// What one unit costs the brand; null clears it.
const costSchema = z
  .union([z.string(), z.number().finite()])
  .transform((value) => String(value))
  .pipe(z.string().regex(/^\d{1,10}(?:\.\d{1,2})?$/, 'Cost must have at most two decimal places'))
  .nullable();

export const productVariantParamsSchema = z.object({ id: z.string().trim().min(1).max(128) });
export const variantIdParamsSchema = z.object({ variantId: z.string().trim().min(1).max(128) });
export const createVariantBodySchema = z.object({
  // Left out, the SKU is generated from the product, colour and size.
  sku: z.string().trim().min(1).max(100).optional(),
  size: z.string().trim().min(1).max(80),
  color: z.string().trim().min(1).max(80),
  price: moneySchema,
  costPrice: costSchema.optional(),
  initialStock: z.number().int().min(0).max(2_147_483_647).default(0),
});
export const updateVariantBodySchema = z
  .object({
    sku: z.string().trim().min(1).max(100).optional(),
    size: z.string().trim().min(1).max(80).optional(),
    color: z.string().trim().min(1).max(80).optional(),
    price: moneySchema.optional(),
    costPrice: costSchema.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'At least one field must be provided' });

export type ProductVariantParams = z.infer<typeof productVariantParamsSchema>;
export type VariantIdParams = z.infer<typeof variantIdParamsSchema>;
export type CreateVariantBody = z.infer<typeof createVariantBodySchema>;
export type UpdateVariantBody = z.infer<typeof updateVariantBodySchema>;
