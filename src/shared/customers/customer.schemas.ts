import { z } from 'zod';

const dateParts = z.object({ year: z.number().int().min(1900).max(2100), month: z.number().int().min(1).max(12), day: z.number().int().min(1).max(32) }).strict();

export const birthdaySchema = z.object({ dobCalendar: z.enum(['AD', 'BS']), dob: dateParts }).strict();
export type CustomerBirthday = z.infer<typeof birthdaySchema>;

export const customerProfileInputSchema = z.object({
  fullName: z.string().trim().min(1).max(120),
  phone: z.string().trim().min(7).max(32),
  email: z.string().trim().email().max(254),
  dobCalendar: z.enum(['AD', 'BS']),
  dob: dateParts,
}).strict();

export type CustomerProfileInput = z.infer<typeof customerProfileInputSchema>;

// A profile made from an order may have no email or birthday yet. What is left out stays as it is.
export const customerCorrectionSchema = customerProfileInputSchema.partial({ email: true, dobCalendar: true, dob: true })
  .refine((value) => (value.dob === undefined) === (value.dobCalendar === undefined), { path: ['dob'], message: 'Send the date of birth together with its calendar' });
export type CustomerCorrection = z.infer<typeof customerCorrectionSchema>;
