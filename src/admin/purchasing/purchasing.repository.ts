import { Prisma, type PurchaseOrderStatus } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';

type Db = Prisma.TransactionClient | typeof prisma;

export function runTransaction<T>(operation: (transaction: Prisma.TransactionClient) => Promise<T>) {
  return prisma.$transaction(operation);
}

/** One number series at a time, so two admins saving together never get the same number. */
export async function nextSequence(transaction: Prisma.TransactionClient, table: 'purchase_orders' | 'goods_receipts' | 'supplier_returns', column: 'poNumber' | 'receiptNumber' | 'returnNumber') {
  await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${table}))`;
  const rows = await transaction.$queryRaw<Array<{ value: number | null }>>(Prisma.sql`
    SELECT MAX(CAST(SUBSTRING(${Prisma.raw(`"${column}"`)} FROM '[0-9]+$') AS INTEGER))::int AS "value" FROM ${Prisma.raw(`"${table}"`)}
  `);
  return (rows[0]?.value ?? 0) + 1;
}

const variantSelect = {
  id: true, sku: true, size: true, color: true, price: true, stockQty: true, archivedAt: true,
  product: { select: { id: true, name: true, status: true, images: true, media: { select: { publicUrl: true, color: true }, orderBy: { sortOrder: 'asc' } } } },
} satisfies Prisma.ProductVariantSelect;

/** Enough of each line's deliveries and returns to work out what is owed. */
const itemFactsInclude = {
  receiptItems: { select: { receiptId: true, acceptedQty: true, rejectedQty: true, receipt: { select: { voidedAt: true, receivedAt: true } } } },
  returnItems: { select: { qty: true, supplierReturn: { select: { source: true, resolution: true, cancelledAt: true } } } },
} satisfies Prisma.PurchaseOrderItemInclude;

export const orderSummaryInclude = {
  supplier: { select: { id: true, name: true } },
  items: { include: itemFactsInclude },
} satisfies Prisma.PurchaseOrderInclude;

export const orderDetailInclude = {
  supplier: true,
  createdBy: { select: { id: true, name: true } },
  items: { include: { ...itemFactsInclude, variant: { select: variantSelect } }, orderBy: { id: 'asc' } },
  receipts: { include: { receivedBy: { select: { id: true, name: true } }, items: true }, orderBy: [{ receivedAt: 'desc' }, { createdAt: 'desc' }] },
  returns: { include: { items: true }, orderBy: [{ returnedAt: 'desc' }, { createdAt: 'desc' }] },
  payments: { orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }] },
} satisfies Prisma.PurchaseOrderInclude;

export type OrderSummaryRow = Prisma.PurchaseOrderGetPayload<{ include: typeof orderSummaryInclude }>;
export type OrderDetailRow = Prisma.PurchaseOrderGetPayload<{ include: typeof orderDetailInclude }>;

/* Suppliers */

export function listSuppliers() {
  return prisma.supplier.findMany({ orderBy: [{ isActive: 'desc' }, { name: 'asc' }], include: { _count: { select: { purchaseOrders: true } } } });
}
export function findSupplier(id: string, db: Db = prisma) {
  return db.supplier.findUnique({ where: { id } });
}
export function createSupplier(data: Prisma.SupplierCreateInput) {
  return prisma.supplier.create({ data });
}
export function updateSupplier(id: string, data: Prisma.SupplierUpdateInput) {
  return prisma.supplier.update({ where: { id }, data });
}
export function supplierUsage(id: string) {
  return prisma.supplier.findUnique({ where: { id }, select: { _count: { select: { purchaseOrders: true, returns: true, payments: true } } } });
}
export function deleteSupplier(id: string) {
  return prisma.supplier.delete({ where: { id } });
}

/* Purchase orders */

export function listOrders(where: Prisma.PurchaseOrderWhereInput, skip: number, take: number) {
  return prisma.$transaction([
    prisma.purchaseOrder.findMany({ where, include: orderSummaryInclude, orderBy: [{ orderDate: 'desc' }, { createdAt: 'desc' }], skip, take }),
    prisma.purchaseOrder.count({ where }),
  ]);
}
export function allOrders(where: Prisma.PurchaseOrderWhereInput = {}) {
  return prisma.purchaseOrder.findMany({ where, include: orderSummaryInclude, orderBy: [{ orderDate: 'desc' }, { createdAt: 'desc' }] });
}
export function findOrder(id: string, db: Db = prisma) {
  return db.purchaseOrder.findUnique({ where: { id }, include: orderDetailInclude });
}
export async function lockOrder(transaction: Prisma.TransactionClient, id: string) {
  await transaction.$queryRaw`SELECT "id" FROM "purchase_orders" WHERE "id" = ${id} FOR UPDATE`;
  return findOrder(id, transaction);
}
export function createOrder(transaction: Prisma.TransactionClient, data: Prisma.PurchaseOrderUncheckedCreateInput) {
  return transaction.purchaseOrder.create({ data });
}
export function updateOrder(db: Db, id: string, data: Prisma.PurchaseOrderUncheckedUpdateInput) {
  return db.purchaseOrder.update({ where: { id }, data });
}
export function deleteOrder(id: string) {
  return prisma.purchaseOrder.delete({ where: { id } });
}
export function deleteOrderItems(transaction: Prisma.TransactionClient, ids: string[]) {
  return transaction.purchaseOrderItem.deleteMany({ where: { id: { in: ids } } });
}
export function upsertOrderItem(transaction: Prisma.TransactionClient, purchaseOrderId: string, item: { variantId: string; orderedQty: number; unitCost: string | null }) {
  return transaction.purchaseOrderItem.upsert({
    where: { purchaseOrderId_variantId: { purchaseOrderId, variantId: item.variantId } },
    create: { purchaseOrderId, ...item },
    update: { orderedQty: item.orderedQty, unitCost: item.unitCost },
  });
}
export function findVariants(ids: string[], db: Db = prisma) {
  return db.productVariant.findMany({ where: { id: { in: ids } }, select: { id: true, archivedAt: true } });
}

/** Units sent back before the cost was known take it once it is entered. */
export function fillReturnCosts(transaction: Prisma.TransactionClient, purchaseOrderItemId: string, unitCost: string) {
  return transaction.supplierReturnItem.updateMany({ where: { purchaseOrderItemId, unitCost: null }, data: { unitCost } });
}

/* Deliveries */

export function createReceipt(transaction: Prisma.TransactionClient, data: Prisma.GoodsReceiptUncheckedCreateInput) {
  return transaction.goodsReceipt.create({ data, include: { items: { include: { purchaseOrderItem: { select: { variantId: true } } } } } });
}
export function findReceipt(id: string, db: Db = prisma) {
  return db.goodsReceipt.findUnique({ where: { id }, include: { items: { include: { purchaseOrderItem: { select: { variantId: true } } } } } });
}
export function voidReceipt(transaction: Prisma.TransactionClient, id: string, voidReason: string) {
  return transaction.goodsReceipt.update({ where: { id }, data: { voidedAt: new Date(), voidReason } });
}

/* Returns */

const returnInclude = {
  supplier: { select: { id: true, name: true } },
  purchaseOrder: { select: { id: true, poNumber: true } },
  createdBy: { select: { id: true, name: true } },
  items: { include: { variant: { select: variantSelect } } },
} satisfies Prisma.SupplierReturnInclude;

export function listReturns(where: Prisma.SupplierReturnWhereInput, skip: number, take: number) {
  return prisma.$transaction([
    prisma.supplierReturn.findMany({ where, include: returnInclude, orderBy: [{ returnedAt: 'desc' }, { createdAt: 'desc' }], skip, take }),
    prisma.supplierReturn.count({ where }),
  ]);
}
export function findReturn(id: string, db: Db = prisma) {
  return db.supplierReturn.findUnique({ where: { id }, include: returnInclude });
}
export async function lockReturn(transaction: Prisma.TransactionClient, id: string) {
  await transaction.$queryRaw`SELECT "id" FROM "supplier_returns" WHERE "id" = ${id} FOR UPDATE`;
  return findReturn(id, transaction);
}
export function createReturn(transaction: Prisma.TransactionClient, data: Prisma.SupplierReturnUncheckedCreateInput) {
  return transaction.supplierReturn.create({ data, include: returnInclude });
}
export function updateReturn(transaction: Prisma.TransactionClient, id: string, data: Prisma.SupplierReturnUncheckedUpdateInput) {
  return transaction.supplierReturn.update({ where: { id }, data, include: returnInclude });
}
/** Returns made without a purchase order, which change what is owed to the supplier directly. */
export function looseReturns(supplierId?: string) {
  return prisma.supplierReturnItem.findMany({
    where: { purchaseOrderItemId: null, supplierReturn: { cancelledAt: null, source: 'stock', ...(supplierId ? { supplierId } : {}) } },
    select: { qty: true, unitCost: true, supplierReturn: { select: { supplierId: true, resolution: true } } },
  });
}
export function pendingReturnCount() {
  return prisma.supplierReturn.count({ where: { cancelledAt: null, resolution: 'pending' } });
}

/* Payments */

const paymentInclude = {
  supplier: { select: { id: true, name: true } },
  purchaseOrder: { select: { id: true, poNumber: true } },
  recordedBy: { select: { id: true, name: true } },
} satisfies Prisma.SupplierPaymentInclude;

export function listPayments(where: Prisma.SupplierPaymentWhereInput, skip: number, take: number) {
  return prisma.$transaction([
    prisma.supplierPayment.findMany({ where, include: paymentInclude, orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }], skip, take }),
    prisma.supplierPayment.count({ where }),
  ]);
}
export function allPayments(supplierId?: string) {
  return prisma.supplierPayment.findMany({ where: supplierId ? { supplierId } : {}, select: { supplierId: true, kind: true, amount: true, paidAt: true } });
}
export function createPayment(data: Prisma.SupplierPaymentUncheckedCreateInput) {
  return prisma.supplierPayment.create({ data, include: paymentInclude });
}
export function findPayment(id: string) {
  return prisma.supplierPayment.findUnique({ where: { id } });
}
export function deletePayment(id: string) {
  return prisma.supplierPayment.delete({ where: { id } });
}

/* Catalog picker */

export function searchCatalog(search: string) {
  const words = search.split(/\s+/).filter(Boolean).slice(0, 6);
  return prisma.product.findMany({
    where: {
      status: { not: 'archived' },
      AND: words.map((word) => ({
        OR: [
          { name: { contains: word, mode: 'insensitive' as const } },
          { category: { name: { contains: word, mode: 'insensitive' as const } } },
          { variants: { some: { sku: { contains: word, mode: 'insensitive' as const }, archivedAt: null } } },
        ],
      })),
      variants: { some: { archivedAt: null } },
    },
    select: {
      id: true, name: true, status: true, images: true,
      category: { select: { name: true } },
      media: { select: { publicUrl: true, color: true }, orderBy: { sortOrder: 'asc' } },
      variants: { where: { archivedAt: null }, select: { id: true, sku: true, size: true, color: true, price: true, stockQty: true } },
    },
    orderBy: { name: 'asc' },
    take: 20,
  });
}

/** The latest unit cost paid for each variant, to fill in a new order. */
export async function lastUnitCosts(variantIds: string[]) {
  if (variantIds.length === 0) return new Map<string, string>();
  const rows = await prisma.$queryRaw<Array<{ variantId: string; unitCost: Prisma.Decimal }>>(Prisma.sql`
    SELECT DISTINCT ON (poi."variantId") poi."variantId", poi."unitCost"
    FROM "purchase_order_items" poi JOIN "purchase_orders" po ON po."id" = poi."purchaseOrderId"
    WHERE poi."variantId" IN (${Prisma.join(variantIds)}) AND po."status" <> 'cancelled'::"PurchaseOrderStatus" AND poi."unitCost" IS NOT NULL
    ORDER BY poi."variantId", po."orderDate" DESC, po."createdAt" DESC
  `);
  return new Map(rows.map((row) => [row.variantId, row.unitCost.toFixed(2)]));
}

export function statusWhere(status: string | undefined): Prisma.PurchaseOrderWhereInput {
  if (!status) return {};
  if (status === 'open') return { status: { in: ['ordered', 'partially_received'] } };
  return { status: status as PurchaseOrderStatus };
}
