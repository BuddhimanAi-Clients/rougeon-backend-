import { z } from 'zod';
import { reportQuerySchema } from '../reports/report.schemas.js';

/** Whose visits are followed step by step: people from our Meta ads, or from links in our Instagram messages. */
export const visitReportQuerySchema = reportQuerySchema.safeExtend({
  audience: z.enum(['ads', 'dm']).default('ads'),
  /** Only the audience's visits from this campaign (`utm_campaign`); the per-campaign table always shows them all. */
  campaign: z.string().trim().min(1).max(120).optional(),
});

export type VisitReportQuery = z.infer<typeof visitReportQuerySchema>;
export type Audience = VisitReportQuery['audience'];
/** Whose visits are followed: an audience, and inside it one campaign or all of them. */
export type Followed = { audience: Audience; campaign?: string | undefined };
