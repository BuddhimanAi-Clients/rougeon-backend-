import { SaleScope, SaleTheme } from '@prisma/client';
import { z } from 'zod';

const ids = z.array(z.string().trim().min(1).max(128)).max(1_000).default([]).transform((values) => [...new Set(values)]);
const moment = z.iso.datetime({ offset: true }).transform((value) => new Date(value));

export const promotionBodySchema = z
  .object({
    name: z.string().trim().min(2).max(60),
    headline: z.string().trim().max(120).nullish().transform((value) => value || null),
    percent: z.number().int().min(1).max(90),
    scope: z.enum(SaleScope),
    // Products on sale for scope "products"; products left out for the others.
    productIds: ids,
    categoryIds: ids,
    startsAt: moment,
    endsAt: moment.nullable(),
    theme: z.enum(SaleTheme),
    showCountdown: z.boolean(),
    appliesInStore: z.boolean(),
    stackWithMembership: z.boolean(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.endsAt && value.endsAt <= value.startsAt) {
      context.addIssue({ code: 'custom', path: ['endsAt'], message: 'The sale must end after it starts' });
    }
    if (value.scope === 'products' && value.productIds.length === 0) {
      context.addIssue({ code: 'custom', path: ['productIds'], message: 'Choose at least one product' });
    }
    if (value.scope === 'categories' && value.categoryIds.length === 0) {
      context.addIssue({ code: 'custom', path: ['categoryIds'], message: 'Choose at least one category' });
    }
  });

export const promotionParamsSchema = z.object({ id: z.string().trim().min(1).max(128) });

export type PromotionBody = z.infer<typeof promotionBodySchema>;
export type PromotionParams = z.infer<typeof promotionParamsSchema>;
