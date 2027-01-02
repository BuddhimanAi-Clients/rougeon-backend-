import { OrderStatus, Prisma } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';
import { paginationArgs } from '../../shared/http/pagination.js';
import type { ListReturnsQuery } from './return.schemas.js';

type Tx = Prisma.TransactionClient;

export const returnInclude = {
  items: { orderBy: { id: 'asc' as const } },
  order: { select: { id: true, orderNumber: true, guestName: true, guestPhone: true } },
  posSale: { select: { id: true, saleNumber: true, walkInName: true, walkInPhone: true, customerProfile: { select: { fullName: true, normalizedPhone: true } } } },
  replacementOrder: { select: {
    id: true, orderNumber: true, status: true, shippingDeliveryType: true, guestName: true, guestPhone: true,
    shipment: { select: { bookingStatus: true, updatedAt: true } },
    items: { select: { id: true, variantId: true, productName: true, variantSize: true, variantColor: true, qty: true, price: true }, orderBy: { id: 'asc' as const } },
  } },
} satisfies Prisma.OrderReturnInclude;
export type ReturnRecord = Prisma.OrderReturnGetPayload<{ include: typeof returnInclude }>;

export function runTransaction<T>(operation: (tx: Tx) => Promise<T>) { return prisma.$transaction(operation, { timeout: 15_000 }); }

export const lockOrder = (tx: Tx, id: string) => tx.$queryRaw(Prisma.sql`SELECT "id" FROM "orders" WHERE "id" = ${id} FOR UPDATE`);
export const lockPosSale = (tx: Tx, id: string) => tx.$queryRaw(Prisma.sql`SELECT "id" FROM "pos_sales" WHERE "id" = ${id} FOR UPDATE`);
export const lockReturn = (tx: Tx, id: string) => tx.$queryRaw(Prisma.sql`SELECT "id" FROM "order_returns" WHERE "id" = ${id} FOR UPDATE`);

export function findOrderSource(db: Tx, id: string) {
  return db.order.findUnique({ where: { id }, include: { items: { orderBy: { id: 'asc' } }, replacementFor: { select: { rootOrderId: true, rootPosSaleId: true } } } });
}

export function findPosSaleSource(db: Tx, id: string) {
  return db.posSale.findUnique({ where: { id }, include: { items: { orderBy: { id: 'asc' } }, customerProfile: { select: { id: true, fullName: true, normalizedPhone: true, normalizedEmail: true } } } });
}

/** Pieces already returned, per line, leaving out cancelled returns. */
export async function returnedQty(db: Tx, sourceItemIds: string[]) {
  const rows = await db.orderReturnItem.groupBy({ by: ['sourceItemId'], where: { sourceItemId: { in: sourceItemIds }, orderReturn: { cancelledAt: null } }, _sum: { qty: true } });
  return new Map(rows.map((row) => [row.sourceItemId, row._sum.qty ?? 0]));
}

export function findVariants(db: Tx, ids: string[]) {
  return db.productVariant.findMany({ where: { id: { in: ids } }, include: { product: true } });
}

/** Always in the same order, so two changes of the same items wait instead of blocking each other. */
export function lockVariants(tx: Tx, ids: string[]) {
  return tx.$queryRaw(Prisma.sql`SELECT "id" FROM "product_variants" WHERE "id" = ANY(${ids}::text[]) ORDER BY "id" FOR UPDATE`);
}

export const findByRequestId = (requestId: string) => prisma.orderReturn.findUnique({ where: { requestId }, select: { id: true } });
export const findReturn = (db: Tx, id: string) => db.orderReturn.findUnique({ where: { id }, include: returnInclude });
export const findReturnById = (id: string) => findReturn(prisma, id);
export const db: Tx = prisma;

export const createOrder = (tx: Tx, data: Prisma.OrderUncheckedCreateInput) => tx.order.create({ data, select: { id: true } });
export const createReturn = (tx: Tx, data: Prisma.OrderReturnUncheckedCreateInput) => tx.orderReturn.create({ data, select: { id: true } });
export const updateReturn = (tx: Tx, id: string, data: Prisma.OrderReturnUncheckedUpdateInput) => tx.orderReturn.update({ where: { id }, data });
export const updateItem = (tx: Tx, id: string, data: Prisma.OrderReturnItemUncheckedUpdateInput) => tx.orderReturnItem.update({ where: { id }, data });
export const updateOrder = (tx: Tx, id: string, data: Prisma.OrderUncheckedUpdateInput) => tx.order.update({ where: { id }, data });
export const updateOrderPayment = (tx: Tx, orderId: string, amount: Prisma.Decimal) => tx.payment.updateMany({ where: { orderId }, data: { amount } });

/** Something is left to do: money, an old item, or a replacement the customer refused. */
export const openReturns = {
  cancelledAt: null,
  OR: [
    { items: { some: { awaitingQty: { gt: 0 } } } },
    { balance: { not: 0 }, settledAt: null, collectByCourier: false },
    { replacementOrder: { is: { status: OrderStatus.cancelled } } },
  ],
} satisfies Prisma.OrderReturnWhereInput;

export function listReturns(query: ListReturnsQuery) {
  const where: Prisma.OrderReturnWhereInput = query.view === 'open' ? openReturns : {};
  return prisma.$transaction([
    prisma.orderReturn.findMany({ where, include: returnInclude, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...paginationArgs(query) }),
    prisma.orderReturn.count({ where }),
  ]);
}

export const countOpen = () => prisma.orderReturn.count({ where: openReturns });
export const findFor = (where: { orderId: string } | { posSaleId: string }) => prisma.orderReturn.findMany({ where, include: returnInclude, orderBy: { createdAt: 'desc' } });
