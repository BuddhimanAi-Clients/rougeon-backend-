import { SiteVisitEventType } from '@prisma/client';
import { z } from 'zod';

const label = (max: number) => z.string().trim().max(max).optional();

export const visitBodySchema = z
  .object({
    id: z.uuid(),
    path: z.string().startsWith('/').max(200),
    utmSource: label(60),
    utmMedium: label(60),
    utmCampaign: label(120),
    /** Host name of the page the visitor came from. */
    referrer: label(120),
    /** This browser came from a Meta ad during the last 7 days. */
    recentAd: z.boolean().default(false),
    /** The campaign of that ad, sent on a later visit that has no tags of its own. */
    adCampaign: label(120),
  })
  .strict();

export const visitParamsSchema = z.object({ id: z.uuid() });

export const visitEventBodySchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal(SiteVisitEventType.product_view), productId: z.string().min(1).max(64) }).strict(),
  z.object({ type: z.literal(SiteVisitEventType.add_to_cart), productId: z.string().min(1).max(64) }).strict(),
  z.object({ type: z.literal(SiteVisitEventType.checkout) }).strict(),
  z.object({ type: z.literal(SiteVisitEventType.order), orderId: z.string().min(1).max(64) }).strict(),
]);

export type VisitBody = z.infer<typeof visitBodySchema>;
export type VisitParams = z.infer<typeof visitParamsSchema>;
export type VisitEventBody = z.infer<typeof visitEventBodySchema>;
