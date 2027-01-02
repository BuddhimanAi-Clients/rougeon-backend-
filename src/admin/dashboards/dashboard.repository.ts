import { OrderSource, OrderStatus, PaymentStatus, Prisma, ProductStatus } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';

type WebAggregate = { total: Prisma.Decimal; delivery: Prisma.Decimal; deliveryCount: bigint; toCollect: Prisma.Decimal; social: Prisma.Decimal; socialDelivery: Prisma.Decimal; count: bigint; socialCount: bigint };
type PosAggregate = { total: Prisma.Decimal; count: bigint };
type ProductAggregate = { productName: string; productImageUrl: string | null; units: bigint; revenue: Prisma.Decimal };

/**
 * Online orders count on the day their payment was confirmed, and not at all once cancelled.
 * `total` is what customers pay, delivery included; `delivery` is the delivery part of it, which goes to the courier.
 * `toCollect` is the part customers still have to hand to the courier.
 */
export async function aggregateSales(start: Date, end: Date) {
  const [webRows, posRows] = await Promise.all([
    prisma.$queryRaw<WebAggregate[]>(Prisma.sql`
      SELECT COALESCE(SUM(o."total"), 0) AS "total", COUNT(*) AS "count",
        COALESCE(SUM(o."shippingFee"), 0) AS "delivery",
        COUNT(*) FILTER (WHERE o."shippingFee" > 0) AS "deliveryCount",
        COALESCE(SUM(o."total") FILTER (WHERE o."source" <> ${OrderSource.website}::"OrderSource"), 0) AS "social",
        COALESCE(SUM(o."shippingFee") FILTER (WHERE o."source" <> ${OrderSource.website}::"OrderSource"), 0) AS "socialDelivery",
        COUNT(*) FILTER (WHERE o."source" <> ${OrderSource.website}::"OrderSource") AS "socialCount",
        COALESCE(SUM(o."codCollectionAmount") FILTER (WHERE o."paymentMethod" = 'cod'::"WebPaymentMethod" AND o."status" <> ${OrderStatus.delivered}::"OrderStatus"), 0) AS "toCollect"
      FROM "orders" o
      WHERE o."status" <> ${OrderStatus.cancelled}::"OrderStatus"
        -- Replacements count with their return.
        AND NOT EXISTS (SELECT 1 FROM "order_returns" r WHERE r."replacementOrderId" = o."id")
        AND EXISTS (
          SELECT 1 FROM "payments" p
          WHERE p."orderId" = o."id" AND p."status" = ${PaymentStatus.success}::"PaymentStatus"
            AND p."paidAt" >= ${start} AND p."paidAt" < ${end}
        )
    `),
    prisma.$queryRaw<PosAggregate[]>(Prisma.sql`
      SELECT COALESCE(SUM("total"), 0) AS "total", COUNT(*) AS "count"
      FROM "pos_sales"
      WHERE "createdAt" >= ${start}
        AND "createdAt" < ${end}
        AND "manualDiscountKind" IS DISTINCT FROM 'pr'::"PosManualDiscountKind"
    `),
  ]);
  return {
    webTotal: webRows[0]?.total ?? new Prisma.Decimal(0),
    webDelivery: webRows[0]?.delivery ?? new Prisma.Decimal(0),
    webDeliveryCount: Number(webRows[0]?.deliveryCount ?? 0n),
    webToCollect: webRows[0]?.toCollect ?? new Prisma.Decimal(0),
    webSocial: webRows[0]?.social ?? new Prisma.Decimal(0),
    webSocialDelivery: webRows[0]?.socialDelivery ?? new Prisma.Decimal(0),
    webSocialCount: Number(webRows[0]?.socialCount ?? 0n),
    webCount: Number(webRows[0]?.count ?? 0n),
    posTotal: posRows[0]?.total ?? new Prisma.Decimal(0),
    posCount: Number(posRows[0]?.count ?? 0n),
  };
}

export async function aggregateProductSales(start: Date, end: Date) {
  const [web, pos] = await Promise.all([
    prisma.$queryRaw<ProductAggregate[]>(Prisma.sql`
      SELECT oi."productName", MAX(oi."productImageUrl") AS "productImageUrl", SUM(oi."qty") AS "units", COALESCE(SUM(oi."price" * oi."qty"), 0) AS "revenue"
      FROM "order_items" oi JOIN "orders" o ON o."id" = oi."orderId" JOIN "payments" p ON p."orderId" = o."id"
      WHERE p."status" = ${PaymentStatus.success}::"PaymentStatus" AND p."paidAt" >= ${start} AND p."paidAt" < ${end}
        AND o."status" <> ${OrderStatus.cancelled}::"OrderStatus"
        AND NOT EXISTS (SELECT 1 FROM "order_returns" r WHERE r."replacementOrderId" = o."id")
      GROUP BY oi."productName"`),
    prisma.$queryRaw<ProductAggregate[]>(Prisma.sql`
      SELECT psi."productName", MAX(psi."productImageUrl") AS "productImageUrl", SUM(psi."qty") AS "units", COALESCE(SUM(psi."price" * psi."qty"), 0) AS "revenue"
      FROM "pos_sale_items" psi JOIN "pos_sales" ps ON ps."id" = psi."saleId"
      WHERE ps."createdAt" >= ${start} AND ps."createdAt" < ${end}
        AND ps."manualDiscountKind" IS DISTINCT FROM 'pr'::"PosManualDiscountKind"
      GROUP BY psi."productName"`),
  ]);
  return { web, pos };
}

/** Returns recorded in a period: what came back, what was sent instead and the money between them. */
export function findReturns(start: Date, end: Date) {
  return prisma.orderReturn.findMany({
    where: { cancelledAt: null, createdAt: { gte: start, lt: end } },
    select: {
      rootPosSaleId: true, creditAmount: true, goodsAmount: true, deliveryCharge: true, balance: true, collectByCourier: true, settledAt: true,
      order: { select: { source: true } },
      items: { select: { productName: true, productImageUrl: true, qty: true, price: true } },
      replacementOrder: { select: { status: true, items: { select: { productName: true, productImageUrl: true, qty: true, price: true } } } },
    },
  });
}

export function findLowStock(threshold: number, includeDrafts = false) {
  return prisma.productVariant.findMany({
    where: { stockQty: { lte: threshold }, archivedAt: null, product: { status: includeDrafts ? { in: [ProductStatus.active, ProductStatus.draft] } : ProductStatus.active } },
    include: {
      product: {
        select: { id: true, name: true, slug: true, category: { select: { id: true, name: true } } },
      },
    },
    orderBy: [{ stockQty: 'asc' }, { sku: 'asc' }, { id: 'asc' }],
  });
}

type GiveawayAggregate = { sales: bigint; units: bigint | null; value: Prisma.Decimal | null };
type DiscountAggregate = { sales: bigint; amount: Prisma.Decimal | null; member: Prisma.Decimal | null };

/** PR giveaways in a period: how many tickets, units and their normal selling value. A parcel that was cancelled or came back is not counted. */
export async function aggregateGiveaways(start: Date, end: Date) {
  const [row] = await prisma.$queryRaw<GiveawayAggregate[]>(Prisma.sql`
    SELECT COUNT(DISTINCT ps."id") AS "sales", SUM(psi."qty") AS "units", SUM(psi."price" * psi."qty") AS "value"
    FROM "pos_sales" ps JOIN "pos_sale_items" psi ON psi."saleId" = ps."id"
      LEFT JOIN "orders" d ON d."posSaleId" = ps."id"
    WHERE ps."manualDiscountKind" = 'pr'::"PosManualDiscountKind" AND d."status" IS DISTINCT FROM 'cancelled'::"OrderStatus" AND ps."createdAt" >= ${start} AND ps."createdAt" < ${end}`);
  return { sales: Number(row?.sales ?? 0n), units: Number(row?.units ?? 0n), value: row?.value ?? new Prisma.Decimal(0) };
}

/** Money taken off at the till in a period (manual and member discounts), PR giveaways excluded. */
export async function aggregateDiscounts(start: Date, end: Date) {
  const [row] = await prisma.$queryRaw<DiscountAggregate[]>(Prisma.sql`
    SELECT COUNT(*) FILTER (WHERE "manualDiscountKind" = 'discount'::"PosManualDiscountKind") AS "sales",
      SUM("manualDiscountAmount") FILTER (WHERE "manualDiscountKind" = 'discount'::"PosManualDiscountKind") AS "amount",
      SUM("merchandiseDiscount") AS "member"
    FROM "pos_sales"
    WHERE "createdAt" >= ${start} AND "createdAt" < ${end} AND "manualDiscountKind" IS DISTINCT FROM 'pr'::"PosManualDiscountKind"`);
  return { sales: Number(row?.sales ?? 0n), manual: row?.amount ?? new Prisma.Decimal(0), member: row?.member ?? new Prisma.Decimal(0) };
}

/** Money an Admin took off online orders by hand, counted on the day they were paid, like the sales themselves. */
export async function aggregateOrderDiscounts(start: Date, end: Date) {
  const result = await prisma.order.aggregate({
    where: { manualDiscountAmount: { gt: 0 }, status: { not: OrderStatus.cancelled }, payments: { some: { status: PaymentStatus.success, paidAt: { gte: start, lt: end } } } },
    _count: true,
    _sum: { manualDiscountAmount: true },
  });
  return { orders: result._count, manual: result._sum.manualDiscountAmount ?? new Prisma.Decimal(0) };
}

/** What the store pays the courier for PR parcels made in a period (cancelled ones left out). */
export async function aggregateGiveawayDelivery(start: Date, end: Date) {
  const result = await prisma.order.aggregate({
    where: { posSaleId: { not: null }, status: { not: OrderStatus.cancelled }, createdAt: { gte: start, lt: end } },
    _count: true,
    _sum: { shippingDeliveryFee: true, shippingPickupFee: true },
  });
  return { parcels: result._count, fee: (result._sum.shippingDeliveryFee ?? new Prisma.Decimal(0)).plus(result._sum.shippingPickupFee ?? 0) };
}

type StockValueRow = { status: ProductStatus; units: bigint | null; value: Prisma.Decimal | null; variants: bigint };

/** Units on hand and what they sell for at today's price, split by live and draft products. */
export function stockValue() {
  return prisma.$queryRaw<StockValueRow[]>(Prisma.sql`
    SELECT p."status", SUM(v."stockQty") AS "units", SUM(v."stockQty" * v."price") AS "value", COUNT(*) AS "variants"
    FROM "product_variants" v JOIN "products" p ON p."id" = v."productId"
    WHERE v."archivedAt" IS NULL AND v."stockQty" > 0 AND p."status" <> 'archived'::"ProductStatus"
    GROUP BY p."status"`);
}
