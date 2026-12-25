import { z } from 'zod';
import { reportQuerySchema } from '../reports/report.schemas.js';

/** Whose visits are followed step by step: people from our Meta ads, or from links in our Instagram messages. */
export const visitReportQuerySchema = reportQuerySchema.safeExtend({ audience: z.enum(['ads', 'dm']).default('ads') });

export type VisitReportQuery = z.infer<typeof visitReportQuerySchema>;
export type Audience = VisitReportQuery['audience'];
