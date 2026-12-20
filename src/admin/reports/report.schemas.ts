import { z } from 'zod';

/** Longest period one report covers: three years. */
export const MAX_REPORT_DAYS = 1100;

export const reportQuerySchema = z
  .object({
    from: z.iso.date(),
    to: z.iso.date(),
  })
  .superRefine((value, context) => {
    if (value.from > value.to) context.addIssue({ code: 'custom', message: 'The start date must be on or before the end date' });
    const days = (Date.parse(`${value.to}T00:00:00Z`) - Date.parse(`${value.from}T00:00:00Z`)) / 86_400_000 + 1;
    if (days > MAX_REPORT_DAYS) context.addIssue({ code: 'custom', message: `A report can cover at most ${MAX_REPORT_DAYS} days` });
  });

export type ReportQuery = z.infer<typeof reportQuerySchema>;
