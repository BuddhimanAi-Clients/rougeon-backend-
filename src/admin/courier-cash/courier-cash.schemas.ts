import { z } from 'zod';

export const listCourierCashQuerySchema = z.object({ view: z.enum(['due', 'received']).default('due') }).strict();
export const markCourierCashBodySchema = z.object({
  orderIds: z.array(z.string().trim().min(1)).min(1).max(200),
  received: z.boolean(),
}).strict();

export type ListCourierCashQuery = z.infer<typeof listCourierCashQuerySchema>;
export type MarkCourierCashBody = z.infer<typeof markCourierCashBodySchema>;
