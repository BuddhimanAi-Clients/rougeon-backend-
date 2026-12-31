import { PurchaseOrderStatus, SupplierPaymentKind, SupplierPaymentMethod, SupplierReturnReason, SupplierReturnResolution, SupplierReturnSource } from '@prisma/client';
import { z } from 'zod';
import { paginationQueryFields } from '../../shared/http/pagination.js';

const id = z.string().trim().min(1).max(128);
const optionalText = (max: number) => z.string().trim().max(max).nullish().transform((value) => value || null);
const money = z.union([z.number(), z.string().trim()])
  .transform((value) => Number(value))
  .refine((value) => Number.isFinite(value) && value >= 0 && value <= 9_999_999_999.99, 'Must be an amount from 0')
  .transform((value) => value.toFixed(2));
const positiveMoney = money.refine((value) => Number(value) > 0, 'Must be more than 0');
/** Left out, null or blank means the cost is not known yet, which is different from 0 (free). */
const optionalMoney = z.literal('').transform(() => null).or(money).nullish().transform((value) => value ?? null);
const quantity = z.number().int().min(0).max(1_000_000);
const date = z.iso.date();
const moment = z.iso.datetime({ offset: true }).optional();

export const idParamsSchema = z.object({ id });

export const supplierBodySchema = z.object({
  name: z.string().trim().min(1).max(160),
  contactPerson: optionalText(160),
  phone: optionalText(40),
  email: z.email().max(254).nullish().or(z.literal('')).transform((value) => value || null),
  address: optionalText(500),
  notes: optionalText(2000),
  isActive: z.boolean().default(true),
});

export const purchaseOrderBodySchema = z
  .object({
    supplierId: id,
    supplierReference: optionalText(120),
    orderDate: date,
    expectedDate: date.nullish().transform((value) => value ?? null),
    freightCost: money.default('0.00'),
    dutyCost: money.default('0.00'),
    otherCost: money.default('0.00'),
    notes: optionalText(2000),
    items: z.array(z.object({ variantId: id, orderedQty: quantity.min(1), unitCost: optionalMoney })).min(1).max(500),
    /** Create the order straight as placed with the factory. */
    place: z.boolean().default(false),
  })
  .refine((value) => !value.expectedDate || value.expectedDate >= value.orderDate, { message: 'Expected date cannot be before the order date', path: ['expectedDate'] })
  .refine((value) => new Set(value.items.map((item) => item.variantId)).size === value.items.length, { message: 'Each variant can appear only once', path: ['items'] });

export const ordersQuerySchema = z.object({
  ...paginationQueryFields,
  status: z.enum(PurchaseOrderStatus).or(z.literal('open')).optional(),
  supplierId: id.optional(),
  search: z.string().trim().max(120).optional(),
});

export const closeBodySchema = z.object({ reason: z.string().trim().min(1).max(500) });

export const receiptBodySchema = z
  .object({
    receivedAt: moment,
    deliveryReference: optionalText(120),
    notes: optionalText(2000),
    /** Accepting more than the factory still owes needs this, so a typed 1000 for 100 is caught. */
    allowOverReceipt: z.boolean().default(false),
    lines: z.array(z.object({
      purchaseOrderItemId: id,
      acceptedQty: quantity,
      rejectedQty: quantity.default(0),
      rejectReason: optionalText(300),
    })).min(1).max(500),
  })
  .refine((value) => value.lines.some((line) => line.acceptedQty + line.rejectedQty > 0), { message: 'Enter at least one unit received', path: ['lines'] })
  .refine((value) => new Set(value.lines.map((line) => line.purchaseOrderItemId)).size === value.lines.length, { message: 'Each line can appear only once', path: ['lines'] });

export const voidBodySchema = z.object({ reason: z.string().trim().min(1).max(500) });

export const returnBodySchema = z
  .object({
    supplierId: id,
    purchaseOrderId: id.nullish().transform((value) => value ?? null),
    source: z.enum(SupplierReturnSource),
    reason: z.enum(SupplierReturnReason),
    returnedAt: moment,
    notes: optionalText(2000),
    lines: z.array(z.object({
      purchaseOrderItemId: id.optional(),
      variantId: id.optional(),
      qty: quantity.min(1),
      unitCost: optionalMoney,
    })).min(1).max(500),
  })
  .refine((value) => value.source !== 'rejected' || value.purchaseOrderId, { message: 'Rejected units are returned against their purchase order', path: ['purchaseOrderId'] })
  .refine((value) => value.lines.every((line) => (value.purchaseOrderId ? line.purchaseOrderItemId : line.variantId)), { message: 'Each line needs its order line, or a variant when there is no order', path: ['lines'] });

export const returnsQuerySchema = z.object({
  ...paginationQueryFields,
  resolution: z.enum(SupplierReturnResolution).optional(),
  supplierId: id.optional(),
});

export const resolutionBodySchema = z.object({
  resolution: z.enum(SupplierReturnResolution),
  resolutionNote: optionalText(1000),
});

export const paymentBodySchema = z.object({
  supplierId: id,
  purchaseOrderId: id.nullish().transform((value) => value ?? null),
  kind: z.enum(SupplierPaymentKind).default('payment'),
  amount: positiveMoney,
  method: z.enum(SupplierPaymentMethod),
  paidAt: date,
  reference: optionalText(120),
  notes: optionalText(1000),
});

export const paymentsQuerySchema = z.object({
  ...paginationQueryFields,
  supplierId: id.optional(),
});

export const catalogQuerySchema = z.object({ search: z.string().trim().max(120).default('') });

export type IdParams = z.infer<typeof idParamsSchema>;
export type SupplierBody = z.infer<typeof supplierBodySchema>;
export type PurchaseOrderBody = z.infer<typeof purchaseOrderBodySchema>;
export type OrdersQuery = z.infer<typeof ordersQuerySchema>;
export type CloseBody = z.infer<typeof closeBodySchema>;
export type ReceiptBody = z.infer<typeof receiptBodySchema>;
export type VoidBody = z.infer<typeof voidBodySchema>;
export type ReturnBody = z.infer<typeof returnBodySchema>;
export type ReturnsQuery = z.infer<typeof returnsQuerySchema>;
export type ResolutionBody = z.infer<typeof resolutionBodySchema>;
export type PaymentBody = z.infer<typeof paymentBodySchema>;
export type PaymentsQuery = z.infer<typeof paymentsQuerySchema>;
export type CatalogQuery = z.infer<typeof catalogQuerySchema>;
