import { ReturnFault, ReturnMoneyMethod, ReturnReason } from '@prisma/client';
import { z } from 'zod';
import { paginationQueryFields } from '../../shared/http/pagination.js';
import { DEFAULT_DELIVERY_TYPE, DELIVERY_TYPES, SELF_PICKUP } from '../../shared/shipping/delivery-types.js';

const id = z.string().trim().min(1).max(128);
const money = z.string().regex(/^\d{1,10}(?:\.\d{1,2})?$/, 'Enter an amount in rupees');
const unique = (pick: 'itemId' | 'variantId') => (lines: Array<Record<string, unknown>>) => new Set(lines.map((line) => line[pick])).size === lines.length;
const note = z.string().trim().max(1_000).optional().transform((value) => value || undefined);

/** Where returned pieces are. Only good ones go back into stock. */
export const PLACES = ['awaiting', 'good', 'damaged', 'missing'] as const;
export type Place = (typeof PLACES)[number];

const sourceFields = { orderId: id.optional(), posSaleId: id.optional() };
const oneSource = (value: { orderId?: string | undefined; posSaleId?: string | undefined }) => Boolean(value.orderId) !== Boolean(value.posSaleId);
const oneSourceError = { path: ['orderId'], message: 'Choose one order or one shop sale' };

const fields = {
  ...sourceFields,
  items: z.array(z.object({ itemId: id, qty: z.number().int().min(1).max(999), place: z.enum(PLACES).default('awaiting') }).strict()).min(1, 'Choose what is returned').max(50).refine(unique('itemId'), 'Each item can be listed once'),
  // Empty for a refund.
  newItems: z.array(z.object({ variantId: id, qty: z.number().int().min(1).max(999) }).strict()).max(50).refine(unique('variantId'), 'Each colour and size can be listed once').default([]),
  // Taken off the new goods by hand.
  discount: money.optional(),
  // How the new goods reach the customer. now: handed over at the counter.
  deliveryType: z.enum([...DELIVERY_TYPES, SELF_PICKUP, 'HandedOver']).default(DEFAULT_DELIVERY_TYPE),
  branch: z.string().trim().min(1).max(120).optional(),
  deliveryPaidBy: z.enum(ReturnFault).default('customer'),
  // Courier money the store gives back, such as what the customer spent to send the old item.
  courierRefund: money.optional(),
};

export const returnPreviewBodySchema = z.object(fields).strict().refine(oneSource, oneSourceError);

export const returnBodySchema = z.object({
  ...fields,
  // Made by the browser, so pressing the button again never makes a second return.
  requestId: z.uuid(),
  reason: z.enum(ReturnReason),
  fault: z.enum(ReturnFault),
  note,
  customer: z.object({
    name: z.string().trim().max(120).optional(),
    phone: z.string().trim().max(32).optional(),
    address: z.string().trim().max(500).optional(),
  }).strict().default({}),
  // now: the money already changed hands. later: an Admin marks it when it does.
  // courier: Nepal Can Move collects it with the replacement.
  money: z.enum(['now', 'later', 'courier']).default('later'),
  method: z.enum(ReturnMoneyMethod).optional(),
  moneyNote: z.string().trim().max(300).optional(),
  // The result the Admin saw (minus when the store pays). It stops if it changed.
  expectedBalance: z.string().regex(/^-?\d{1,10}(?:\.\d{1,2})?$/),
}).strict().refine(oneSource, oneSourceError)
  .refine((value) => value.money !== 'now' || value.method, { path: ['method'], message: 'Choose cash or QR' });

export const returnSourceQuerySchema = z.object(sourceFields).strict().refine(oneSource, oneSourceError);
export const listReturnsQuerySchema = z.object({ ...paginationQueryFields, view: z.enum(['open', 'all']).default('open') }).strict();
export const returnIdParamsSchema = z.object({ id });
export const returnItemParamsSchema = z.object({ id, itemId: id });
export const settleReturnBodySchema = z.object({ method: z.enum(ReturnMoneyMethod), note: z.string().trim().max(300).optional() }).strict();
// Where pieces went that were still awaited; awaiting puts all of them back to "not here yet".
export const placeItemBodySchema = z.object({ place: z.enum(PLACES), qty: z.number().int().min(1).max(999).optional() }).strict();

export type ReturnPreviewBody = z.infer<typeof returnPreviewBodySchema>;
export type ReturnBody = z.infer<typeof returnBodySchema>;
export type ReturnSourceQuery = z.infer<typeof returnSourceQuerySchema>;
export type ListReturnsQuery = z.infer<typeof listReturnsQuerySchema>;
export type SettleReturnBody = z.infer<typeof settleReturnBodySchema>;
export type PlaceItemBody = z.infer<typeof placeItemBodySchema>;
