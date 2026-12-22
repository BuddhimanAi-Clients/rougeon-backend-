import {
  Prisma,
  ProductStatus,
  UserRole,
  type PosPaymentMethod,
} from '@prisma/client';
import { prisma } from '../../configs/database.config.js';
import { paginationArgs } from '../../shared/http/pagination.js';
import { prDeliverySelect } from '../../shared/shipping/pr-delivery.js';
import type { ListSalesQuery } from './sales.schemas.js';

const saleItemSelect = {
  id: true,
  variantId: true,
  productName: true,
  productImageUrl: true,
  variantSku: true,
  variantSize: true,
  variantColor: true,
  qty: true,
  price: true,
  originalPrice: true,
  saleName: true,
  membershipDiscountEligible: true,
  discountAmount: true,
} satisfies Prisma.PosSaleItemSelect;

const storedSaleSelect = {
  id: true,
  saleNumber: true,
  staffId: true,
  customerProfileId: true,
  clientSaleId: true,
  cashierName: true,
  subtotal: true,
  merchandiseDiscount: true,
  membershipDiscountPercent: true,
  membershipTierSnapshot: true,
  membershipDiscountWaived: true,
  membershipDiscountWaivedPercent: true,
  membershipDiscountWaivedAmount: true,
  membershipDiscountWaivedReason: true,
  manualDiscountKind: true,
  manualDiscountPercent: true,
  manualDiscountAmount: true,
  manualDiscountReason: true,
  prRecipient: true,
  total: true,
  paymentMethod: true,
  cashAmount: true,
  qrAmount: true,
  needsReview: true,
  walkInName: true,
  walkInPhone: true,
  customerAddedAt: true,
  customerAddedByName: true,
  recordedAt: true,
  recordedByName: true,
  recordedNote: true,
  stockReduced: true,
  createdAt: true,
  customerProfile: { select: { id: true, fullName: true, normalizedPhone: true } },
  delivery: { select: prDeliverySelect },
  items: {
    orderBy: { id: 'asc' as const },
    select: saleItemSelect,
  },
} satisfies Prisma.PosSaleSelect;

export type CreateSaleItemInput = {
  variantId: string;
  productName: string;
  productImageUrl: string | null;
  variantSku: string;
  variantSize: string;
  variantColor: string;
  qty: number;
  price: Prisma.Decimal;
  originalPrice: Prisma.Decimal | null;
  saleName: string | null;
  membershipDiscountEligible: boolean;
  discountAmount: Prisma.Decimal;
};

export type CreateSaleWithItemsInput = {
  staffId: string;
  customerProfileId?: string;
  clientSaleId?: string;
  cashierName: string;
  occurredAt?: Date;
  walkInName?: string | null;
  walkInPhone?: string | null;
  recorded?: { at: Date; byId: string; byName: string; note: string | null; stockReduced: boolean };
  saleNumber: string;
  paymentMethod: PosPaymentMethod;
  cashAmount: Prisma.Decimal;
  qrAmount: Prisma.Decimal;
  subtotal: Prisma.Decimal;
  merchandiseDiscount: Prisma.Decimal;
  membershipDiscountPercent: Prisma.Decimal;
  membershipTierSnapshot?: Prisma.InputJsonValue;
  membershipDiscountWaived: boolean;
  membershipDiscountWaivedPercent: Prisma.Decimal;
  membershipDiscountWaivedAmount: Prisma.Decimal;
  membershipDiscountWaivedReason?: string;
  manualDiscountKind?: 'discount' | 'pr';
  manualDiscountPercent?: Prisma.Decimal;
  manualDiscountAmount?: Prisma.Decimal;
  manualDiscountReason?: string;
  prRecipient?: string;
  total: Prisma.Decimal;
  items: CreateSaleItemInput[];
};

export function getStaffForSale(
  transaction: Prisma.TransactionClient,
  staffId: string,
) {
  return transaction.user.findFirst({
    where: {
      id: staffId,
      isActive: true,
      role: { in: [UserRole.cashier, UserRole.admin] },
    },
    select: { id: true, name: true },
  });
}

export function getVariantsForSale(
  transaction: Prisma.TransactionClient,
  variantIds: string[],
  includeRemoved: boolean,
) {
  return transaction.productVariant.findMany({
    where: {
      id: { in: variantIds },
      ...(includeRemoved ? {} : { archivedAt: null }),
      product: { status: ProductStatus.active },
    },
    select: {
      id: true,
      sku: true,
      size: true,
      color: true,
      price: true,
      product: { select: { id: true, categoryId: true, name: true, images: true, membershipDiscountEligible: true, media: { orderBy: { sortOrder: 'asc' }, take: 1, select: { publicUrl: true } } } },
    },
  });
}

export function lockSaleVariants(
  transaction: Prisma.TransactionClient,
  variantIds: string[],
) {
  return transaction.$queryRaw<{ id: string; stockQty: number }[]>(Prisma.sql`
    SELECT "id", "stockQty"
    FROM "product_variants"
    WHERE "id" IN (${Prisma.join(variantIds)})
    ORDER BY "id"
    FOR UPDATE
  `);
}

export function createSaleWithItems(
  transaction: Prisma.TransactionClient,
  input: CreateSaleWithItemsInput,
) {
  return transaction.posSale.create({
    data: {
      staffId: input.staffId,
      ...(input.customerProfileId ? { customerProfileId: input.customerProfileId } : {}),
      ...(input.clientSaleId ? { clientSaleId: input.clientSaleId } : {}),
      cashierName: input.cashierName,
      ...(input.occurredAt ? { createdAt: input.occurredAt } : {}),
      ...(input.walkInName ? { walkInName: input.walkInName } : {}),
      ...(input.walkInPhone ? { walkInPhone: input.walkInPhone } : {}),
      ...(input.recorded ? {
        recordedAt: input.recorded.at,
        recordedById: input.recorded.byId,
        recordedByName: input.recorded.byName,
        recordedNote: input.recorded.note,
        stockReduced: input.recorded.stockReduced,
      } : {}),
      saleNumber: input.saleNumber,
      paymentMethod: input.paymentMethod,
      cashAmount: input.cashAmount,
      qrAmount: input.qrAmount,
      subtotal: input.subtotal,
      merchandiseDiscount: input.merchandiseDiscount,
      membershipDiscountPercent: input.membershipDiscountPercent,
      ...(input.membershipTierSnapshot ? { membershipTierSnapshot: input.membershipTierSnapshot } : {}),
      membershipDiscountWaived: input.membershipDiscountWaived,
      membershipDiscountWaivedPercent: input.membershipDiscountWaivedPercent,
      membershipDiscountWaivedAmount: input.membershipDiscountWaivedAmount,
      ...(input.membershipDiscountWaivedReason ? { membershipDiscountWaivedReason: input.membershipDiscountWaivedReason } : {}),
      ...(input.manualDiscountKind ? {
        manualDiscountKind: input.manualDiscountKind,
        manualDiscountPercent: input.manualDiscountPercent ?? new Prisma.Decimal(0),
        manualDiscountAmount: input.manualDiscountAmount ?? new Prisma.Decimal(0),
        ...(input.manualDiscountReason ? { manualDiscountReason: input.manualDiscountReason } : {}),
        ...(input.prRecipient ? { prRecipient: input.prRecipient } : {}),
      } : {}),
      total: input.total,
      items: {
        create: input.items.map((item) => ({
          variantId: item.variantId,
          productName: item.productName,
          productImageUrl: item.productImageUrl,
          variantSku: item.variantSku,
          variantSize: item.variantSize,
          variantColor: item.variantColor,
          qty: item.qty,
          price: item.price,
          originalPrice: item.originalPrice,
          saleName: item.saleName,
          membershipDiscountEligible: item.membershipDiscountEligible,
          discountAmount: item.discountAmount,
        })),
      },
    },
    select: storedSaleSelect,
  });
}

export function markSaleNeedsReview(
  transaction: Prisma.TransactionClient,
  saleId: string,
) {
  return transaction.posSale.update({
    where: { id: saleId },
    data: { needsReview: true },
    select: { id: true, needsReview: true },
  });
}

export function getBySaleNumberInTransaction(
  transaction: Prisma.TransactionClient,
  staffId: string,
  saleNumber: string,
) {
  return transaction.posSale.findFirst({
    where: { staffId, saleNumber },
    select: storedSaleSelect,
  });
}

export function getByClientSaleId(staffId: string, clientSaleId: string) {
  return prisma.posSale.findUnique({
    where: { staffId_clientSaleId: { staffId, clientSaleId } },
    select: storedSaleSelect,
  });
}

export function lockOfflineSaleKey(
  transaction: Prisma.TransactionClient,
  staffId: string,
  clientSaleId: string,
) {
  const lockKey = `${staffId}:${clientSaleId}`;
  return transaction.$queryRaw<{ locked: number }[]>(Prisma.sql`
    SELECT 1::integer AS "locked"
    FROM (
      SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))
    ) AS "acquired_lock"
  `);
}

export function getByClientSaleIdInTransaction(
  transaction: Prisma.TransactionClient,
  staffId: string,
  clientSaleId: string,
) {
  return transaction.posSale.findUnique({
    where: { staffId_clientSaleId: { staffId, clientSaleId } },
    select: storedSaleSelect,
  });
}

/** A sale with no customer profile. A PR giveaway has a receiver instead, so it is not one. */
export const unknownCustomerWhere = { customerProfileId: null, OR: [{ manualDiscountKind: null }, { manualDiscountKind: 'discount' }] } satisfies Prisma.PosSaleWhereInput;

/** Without a staffId: every cashier's sales, for an admin. */
export function listSales(staffId: string | undefined, query: ListSalesQuery) {
  const where: Prisma.PosSaleWhereInput = { ...(staffId ? { staffId } : {}), ...(query.customer === 'unknown' ? unknownCustomerWhere : {}) };
  return prisma.$transaction([
    prisma.posSale.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        saleNumber: true,
        subtotal: true,
        total: true,
        paymentMethod: true,
        cashAmount: true,
        qrAmount: true,
        needsReview: true,
        createdAt: true,
        cashierName: true,
        customerProfileId: true,
        customerProfile: { select: { fullName: true } },
        walkInName: true,
        recordedAt: true,
        manualDiscountKind: true,
        prRecipient: true,
        delivery: { select: { status: true } },
      },
      ...paginationArgs(query),
    }),
    prisma.posSale.count({ where }),
  ]);
}

export function getById(id: string, staffId: string | undefined) {
  return prisma.posSale.findFirst({
    where: { id, ...(staffId ? { staffId } : {}) },
    select: storedSaleSelect,
  });
}

/** Stock counts typed in after a moment: the count may already leave out what was sold before it. */
export function getCountsAfter(transaction: Prisma.TransactionClient, variantIds: string[], after: Date) {
  return transaction.inventoryLog.findMany({
    where: { variantId: { in: variantIds }, createdAt: { gt: after }, reason: { in: ['adjustment', 'initial_stock'] } },
    orderBy: { createdAt: 'desc' },
    distinct: ['variantId'],
    select: { variantId: true, createdAt: true, reason: true },
  });
}

/** Sales of a period that include a variant, to look for the same ticket entered before. */
export function getSalesWithVariant(transaction: Prisma.TransactionClient, variantId: string, period: { start: Date; end: Date }) {
  return transaction.posSale.findMany({
    where: { createdAt: { gte: period.start, lt: period.end }, items: { some: { variantId } }, OR: unknownCustomerWhere.OR },
    orderBy: { createdAt: 'asc' },
    select: { id: true, saleNumber: true, createdAt: true, cashierName: true, items: { select: { variantId: true, qty: true } } },
  });
}

export function lockSale(transaction: Prisma.TransactionClient, id: string) {
  return transaction.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "pos_sales" WHERE "id" = ${id} FOR UPDATE`);
}
