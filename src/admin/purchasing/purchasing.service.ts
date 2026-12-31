import { InventoryReason, InventorySource, type Prisma } from '@prisma/client';
import { toZonedTime } from 'date-fns-tz';
import { envVariables } from '../../configs/env.config.js';
import { AppError } from '../../shared/errors/app-error.js';
import { paginatedResult } from '../../shared/http/pagination.js';
import { changeInventory } from '../../shared/inventory/inventory.service.js';
import { costPaisa, derivedStatus, documentNumber, fromPaisa, itemFigures, orderFigures, toPaisa, type ItemFacts, type OrderFacts } from './purchasing.calc.js';
import type {
  CatalogQuery, OrdersQuery, PaymentBody, PaymentsQuery, PurchaseOrderBody, ReceiptBody, ResolutionBody, ReturnBody, ReturnsQuery, SupplierBody,
} from './purchasing.schemas.js';
import * as repository from './purchasing.repository.js';
import type { OrderDetailRow, OrderSummaryRow } from './purchasing.repository.js';

type Transaction = Prisma.TransactionClient;
type Row = OrderSummaryRow | OrderDetailRow;

/* Shared helpers */

function itemFacts(item: Row['items'][number]): ItemFacts {
  return {
    id: item.id,
    orderedQty: item.orderedQty,
    unitCost: item.unitCost,
    receipts: item.receiptItems.map((entry) => ({ acceptedQty: entry.acceptedQty, rejectedQty: entry.rejectedQty, voided: entry.receipt.voidedAt !== null })),
    returns: item.returnItems.map((entry) => ({ qty: entry.qty, source: entry.supplierReturn.source, resolution: entry.supplierReturn.resolution, cancelled: entry.supplierReturn.cancelledAt !== null })),
  };
}

function orderFacts(order: Row): OrderFacts {
  return { status: order.status, freightCost: order.freightCost, dutyCost: order.dutyCost, otherCost: order.otherCost, items: order.items.map(itemFacts) };
}

function businessToday() {
  const now = toZonedTime(new Date(), envVariables.BUSINESS_TIMEZONE);
  return { iso: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`, year: now.getFullYear() };
}

const isOpen = (status: string) => status === 'ordered' || status === 'partially_received';
const isoDate = (value: Date | null) => (value ? value.toISOString().slice(0, 10) : null);

function paidPaisa(payments: Array<{ kind: string; amount: { toString(): string } }>) {
  return payments.reduce((sum, payment) => sum + (payment.kind === 'refund' ? -1 : 1) * toPaisa(payment.amount), 0);
}

/** What returned units are worth, or null when a cost is not known. */
function returnValue(items: Array<{ qty: number; unitCost: Prisma.Decimal | null }>) {
  if (items.some((line) => line.unitCost === null)) return null;
  return fromPaisa(items.reduce((sum, line) => sum + line.qty * costPaisa(line.unitCost), 0));
}

type ImageSource = { images: Prisma.JsonValue; media: Array<{ publicUrl: string; color: string | null }> };
function variantImage(product: ImageSource, color: string) {
  const wanted = color.trim().toLowerCase();
  const photo = product.media.find((image) => image.color?.trim().toLowerCase() === wanted) ?? product.media.find((image) => !image.color) ?? product.media[0];
  if (photo) return photo.publicUrl;
  return Array.isArray(product.images) ? product.images.find((image): image is string => typeof image === 'string') ?? null : null;
}

function orderSummary(order: Row, today = businessToday().iso) {
  const figures = orderFigures(orderFacts(order));
  return {
    id: order.id,
    poNumber: order.poNumber,
    status: order.status,
    supplier: { id: order.supplier.id, name: order.supplier.name },
    supplierReference: order.supplierReference,
    orderDate: isoDate(order.orderDate),
    expectedDate: isoDate(order.expectedDate),
    overdue: isOpen(order.status) && order.expectedDate !== null && isoDate(order.expectedDate)! < today && figures.totals.outstandingQty > 0,
    lineCount: order.items.length,
    totals: figures.totals,
    createdAt: order.createdAt,
  };
}

function orderDetail(order: OrderDetailRow) {
  const figures = orderFigures(orderFacts(order));
  const byItem = new Map(figures.items.map((item) => [item.id, item]));
  const lines = new Map(order.items.map((item) => [item.id, item]));
  const paid = paidPaisa(order.payments);
  const describeLine = (id: string) => {
    const item = lines.get(id);
    return item ? { variantId: item.variantId, productName: item.variant.product.name, sku: item.variant.sku, size: item.variant.size, color: item.variant.color } : null;
  };
  return {
    ...orderSummary(order),
    supplier: order.supplier,
    freightCost: order.freightCost.toFixed(2),
    dutyCost: order.dutyCost.toFixed(2),
    otherCost: order.otherCost.toFixed(2),
    notes: order.notes,
    createdBy: order.createdBy,
    placedAt: order.placedAt,
    closedAt: order.closedAt,
    closeReason: order.closeReason,
    cancelledAt: order.cancelledAt,
    paid: fromPaisa(paid),
    balance: fromPaisa(figures.billedPaisa - paid),
    costMissing: figures.costMissing,
    items: order.items.map((item) => ({
      ...byItem.get(item.id)!,
      id: item.id,
      variantId: item.variantId,
      unitCost: item.unitCost?.toFixed(2) ?? null,
      variant: {
        id: item.variant.id, sku: item.variant.sku, size: item.variant.size, color: item.variant.color, price: item.variant.price.toFixed(2),
        stockQty: item.variant.stockQty, archivedAt: item.variant.archivedAt,
        product: { id: item.variant.product.id, name: item.variant.product.name, status: item.variant.product.status },
        imageUrl: variantImage(item.variant.product, item.variant.color),
      },
    })),
    receipts: order.receipts.map((receipt) => ({
      ...receipt,
      items: receipt.items.map((entry) => ({ ...entry, line: describeLine(entry.purchaseOrderItemId) })),
    })),
    returns: order.returns.map((entry) => ({
      ...entry,
      value: returnValue(entry.items),
      items: entry.items.map((line) => ({ ...line, line: line.purchaseOrderItemId ? describeLine(line.purchaseOrderItemId) : null })),
    })),
    payments: order.payments,
  };
}

async function requireOrder(id: string, transaction?: Transaction) {
  const order = transaction ? await repository.lockOrder(transaction, id) : await repository.findOrder(id);
  if (!order) throw new AppError(404, 'PURCHASE_ORDER_NOT_FOUND', 'Purchase order was not found');
  return order;
}

/** Keeps an open order's status in step with its deliveries and returns. */
async function syncStatus(transaction: Transaction, id: string) {
  const order = (await repository.findOrder(id, transaction))!;
  const next = derivedStatus(orderFacts(order));
  if (next !== order.status) await repository.updateOrder(transaction, id, { status: next });
}

async function requireActiveSupplier(id: string, db?: Transaction) {
  const supplier = await repository.findSupplier(id, db);
  if (!supplier) throw new AppError(422, 'SUPPLIER_NOT_FOUND', 'Supplier was not found');
  return supplier;
}

/* Suppliers */

type SupplierBalance = { billed: number; paid: number; costMissing: boolean };

async function supplierBalances(supplierId?: string) {
  const [orders, payments, loose] = await Promise.all([
    repository.allOrders(supplierId ? { supplierId } : {}),
    repository.allPayments(supplierId),
    repository.looseReturns(supplierId),
  ]);
  const balances = new Map<string, SupplierBalance>();
  const entry = (id: string) => balances.get(id) ?? balances.set(id, { billed: 0, paid: 0, costMissing: false }).get(id)!;
  for (const order of orders) {
    const figures = orderFigures(orderFacts(order));
    const balance = entry(order.supplierId);
    balance.billed += figures.billedPaisa;
    if (figures.costMissing) balance.costMissing = true;
  }
  for (const line of loose) {
    if (line.supplierReturn.resolution !== 'replacement' && line.supplierReturn.resolution !== 'credit') continue;
    const balance = entry(line.supplierReturn.supplierId);
    balance.billed -= line.qty * costPaisa(line.unitCost);
    if (line.unitCost === null) balance.costMissing = true;
  }
  for (const payment of payments) entry(payment.supplierId).paid += (payment.kind === 'refund' ? -1 : 1) * toPaisa(payment.amount);
  return { balances, orders };
}

const money = (balance: SupplierBalance | undefined) => ({
  billed: fromPaisa(balance?.billed ?? 0),
  paid: fromPaisa(balance?.paid ?? 0),
  balance: fromPaisa((balance?.billed ?? 0) - (balance?.paid ?? 0)),
  costMissing: balance?.costMissing ?? false,
});

export async function listSuppliers() {
  const [suppliers, { balances, orders }] = await Promise.all([repository.listSuppliers(), supplierBalances()]);
  return suppliers.map(({ _count, ...supplier }) => ({
    ...supplier,
    orderCount: _count.purchaseOrders,
    openOrderCount: orders.filter((order) => order.supplierId === supplier.id && isOpen(order.status)).length,
    ...money(balances.get(supplier.id)),
  }));
}

export async function getSupplier(id: string) {
  const supplier = await repository.findSupplier(id);
  if (!supplier) throw new AppError(404, 'SUPPLIER_NOT_FOUND', 'Supplier was not found');
  const { balances, orders } = await supplierBalances(id);
  const today = businessToday().iso;
  return { ...supplier, ...money(balances.get(id)), orders: orders.map((order) => orderSummary(order, today)) };
}

export function createSupplier(input: SupplierBody) {
  return repository.createSupplier(input);
}

export async function updateSupplier(id: string, input: SupplierBody) {
  if (!(await repository.findSupplier(id))) throw new AppError(404, 'SUPPLIER_NOT_FOUND', 'Supplier was not found');
  return repository.updateSupplier(id, input);
}

export async function deleteSupplier(id: string) {
  const usage = await repository.supplierUsage(id);
  if (!usage) throw new AppError(404, 'SUPPLIER_NOT_FOUND', 'Supplier was not found');
  if (Object.values(usage._count).some((count) => count > 0)) {
    throw new AppError(409, 'SUPPLIER_IN_USE', 'This supplier has orders, returns or payments. Mark it inactive instead');
  }
  await repository.deleteSupplier(id);
}

/* Purchase orders */

export async function listOrders(query: OrdersQuery) {
  const search = query.search?.trim();
  const where: Prisma.PurchaseOrderWhereInput = {
    ...repository.statusWhere(query.status),
    ...(query.supplierId ? { supplierId: query.supplierId } : {}),
    ...(search ? { OR: [
      { poNumber: { contains: search, mode: 'insensitive' } },
      { supplierReference: { contains: search, mode: 'insensitive' } },
      { supplier: { name: { contains: search, mode: 'insensitive' } } },
      { items: { some: { variant: { OR: [{ sku: { contains: search, mode: 'insensitive' } }, { product: { name: { contains: search, mode: 'insensitive' } } }] } } } },
    ] } : {}),
  };
  const [orders, total] = await repository.listOrders(where, (query.page - 1) * query.limit, query.limit);
  const today = businessToday().iso;
  return paginatedResult(orders.map((order) => orderSummary(order, today)), total, query);
}

export async function getOrder(id: string) {
  return orderDetail(await requireOrder(id));
}

async function checkNewVariants(transaction: Transaction, variantIds: string[], allowed = new Set<string>()) {
  const found = new Map((await repository.findVariants(variantIds, transaction)).map((variant) => [variant.id, variant]));
  for (const variantId of variantIds) {
    const variant = found.get(variantId);
    if (!variant) throw new AppError(422, 'VARIANT_NOT_FOUND', 'One of the chosen variants no longer exists');
    if (variant.archivedAt && !allowed.has(variantId)) throw new AppError(422, 'VARIANT_ARCHIVED', 'One of the chosen variants was removed from the catalogue. Restore it first');
  }
}

const orderHeader = (input: PurchaseOrderBody) => ({
  supplierId: input.supplierId,
  supplierReference: input.supplierReference,
  orderDate: new Date(`${input.orderDate}T00:00:00.000Z`),
  expectedDate: input.expectedDate ? new Date(`${input.expectedDate}T00:00:00.000Z`) : null,
  freightCost: input.freightCost,
  dutyCost: input.dutyCost,
  otherCost: input.otherCost,
  notes: input.notes,
});

export async function createOrder(input: PurchaseOrderBody, adminId: string) {
  const id = await repository.runTransaction(async (transaction) => {
    const supplier = await requireActiveSupplier(input.supplierId, transaction);
    if (!supplier.isActive) throw new AppError(422, 'SUPPLIER_INACTIVE', 'This supplier is inactive. Reactivate it to order from it');
    await checkNewVariants(transaction, input.items.map((item) => item.variantId));
    const sequence = await repository.nextSequence(transaction, 'purchase_orders', 'poNumber');
    const order = await repository.createOrder(transaction, {
      ...orderHeader(input),
      poNumber: documentNumber('PO', sequence),
      status: input.place ? 'ordered' : 'draft',
      placedAt: input.place ? new Date() : null,
      createdById: adminId,
      items: { create: input.items },
    });
    return order.id;
  });
  return getOrder(id);
}

export async function updateOrder(id: string, input: PurchaseOrderBody) {
  await repository.runTransaction(async (transaction) => {
    const order = await requireOrder(id, transaction);
    if (order.status === 'closed' || order.status === 'cancelled') throw new AppError(409, 'PURCHASE_ORDER_LOCKED', `A ${order.status} order cannot be edited`);
    const figures = orderFigures(orderFacts(order));
    if (input.supplierId !== order.supplierId) {
      if (figures.anyDelivered || order.returns.length > 0 || order.payments.length > 0) throw new AppError(422, 'SUPPLIER_LOCKED', 'The supplier cannot change once goods, returns or payments are recorded');
      const supplier = await requireActiveSupplier(input.supplierId, transaction);
      if (!supplier.isActive) throw new AppError(422, 'SUPPLIER_INACTIVE', 'This supplier is inactive');
    }
    const existing = new Map(order.items.map((item) => [item.variantId, item]));
    const wanted = new Set(input.items.map((item) => item.variantId));
    const removed = order.items.filter((item) => !wanted.has(item.variantId));
    if (removed.some((item) => item.receiptItems.length > 0 || item.returnItems.length > 0)) {
      throw new AppError(409, 'ITEM_HAS_HISTORY', 'A line with deliveries or returns cannot be removed. Set its quantity to what arrived instead');
    }
    await checkNewVariants(transaction, input.items.map((item) => item.variantId), new Set(existing.keys()));
    if (removed.length > 0) await repository.deleteOrderItems(transaction, removed.map((item) => item.id));
    for (const item of input.items) {
      const saved = await repository.upsertOrderItem(transaction, id, item);
      if (item.unitCost !== null) await repository.fillReturnCosts(transaction, saved.id, item.unitCost);
    }
    const placing = input.place && order.status === 'draft';
    await repository.updateOrder(transaction, id, { ...orderHeader(input), ...(placing ? { status: 'ordered', placedAt: new Date() } : {}) });
    await syncStatus(transaction, id);
  });
  return getOrder(id);
}

export async function placeOrder(id: string) {
  await repository.runTransaction(async (transaction) => {
    const order = await requireOrder(id, transaction);
    if (order.status !== 'draft') throw new AppError(409, 'PURCHASE_ORDER_NOT_DRAFT', 'Only a draft can be placed');
    if (order.items.length === 0) throw new AppError(422, 'PURCHASE_ORDER_EMPTY', 'Add at least one item first');
    await repository.updateOrder(transaction, id, { status: 'ordered', placedAt: new Date() });
  });
  return getOrder(id);
}

export async function closeOrder(id: string, reason: string) {
  await repository.runTransaction(async (transaction) => {
    const order = await requireOrder(id, transaction);
    if (!['ordered', 'partially_received', 'received'].includes(order.status)) throw new AppError(409, 'PURCHASE_ORDER_NOT_OPEN', 'Only a placed order can be closed');
    if (!orderFigures(orderFacts(order)).items.some((item) => item.acceptedQty > 0)) {
      throw new AppError(422, 'NOTHING_RECEIVED', 'Nothing has arrived on this order. Cancel it instead');
    }
    await repository.updateOrder(transaction, id, { status: 'closed', closedAt: new Date(), closeReason: reason });
  });
  return getOrder(id);
}

export async function reopenOrder(id: string) {
  await repository.runTransaction(async (transaction) => {
    const order = await requireOrder(id, transaction);
    if (order.status !== 'closed') throw new AppError(409, 'PURCHASE_ORDER_NOT_CLOSED', 'Only a closed order can be reopened');
    await repository.updateOrder(transaction, id, { status: 'ordered', closedAt: null, closeReason: null });
    await syncStatus(transaction, id);
  });
  return getOrder(id);
}

export async function cancelOrder(id: string) {
  await repository.runTransaction(async (transaction) => {
    const order = await requireOrder(id, transaction);
    if (order.status === 'cancelled') throw new AppError(409, 'PURCHASE_ORDER_CANCELLED', 'This order is already cancelled');
    if (order.receipts.some((receipt) => !receipt.voidedAt) || order.returns.some((entry) => !entry.cancelledAt)) {
      throw new AppError(409, 'PURCHASE_ORDER_HAS_DELIVERIES', 'Goods have arrived on this order. Close it instead, or void the deliveries first');
    }
    await repository.updateOrder(transaction, id, { status: 'cancelled', cancelledAt: new Date() });
  });
  return getOrder(id);
}

export async function deleteOrder(id: string) {
  const order = await requireOrder(id);
  if (order.status !== 'draft' || order.receipts.length > 0 || order.returns.length > 0 || order.payments.length > 0) {
    throw new AppError(409, 'PURCHASE_ORDER_NOT_DELETABLE', 'Only an untouched draft can be deleted. Cancel the order instead');
  }
  await repository.deleteOrder(id);
}

/* Deliveries */

export async function receive(id: string, input: ReceiptBody, adminId: string) {
  await repository.runTransaction(async (transaction) => {
    const order = await requireOrder(id, transaction);
    if (order.status === 'draft') throw new AppError(422, 'PURCHASE_ORDER_NOT_PLACED', 'Mark the order as placed before receiving goods');
    if (order.status === 'closed' || order.status === 'cancelled') throw new AppError(409, 'PURCHASE_ORDER_LOCKED', `Goods cannot be received on a ${order.status} order. Reopen it first`);
    const items = new Map(order.items.map((item) => [item.id, item]));
    const lines = input.lines.filter((line) => line.acceptedQty + line.rejectedQty > 0);
    const over: Record<string, string> = {};
    for (const line of lines) {
      const item = items.get(line.purchaseOrderItemId);
      if (!item) throw new AppError(422, 'ITEM_NOT_ON_ORDER', 'A received line is not on this order');
      const { outstandingQty } = itemFigures(itemFacts(item));
      if (line.acceptedQty > outstandingQty) over[line.purchaseOrderItemId] = `Accepting ${line.acceptedQty} but only ${outstandingQty} are still owed`;
    }
    if (Object.keys(over).length > 0 && !input.allowOverReceipt) {
      throw new AppError(422, 'OVER_RECEIPT', 'More units are accepted than the supplier still owes. Check the counts, or confirm the extra units', over);
    }
    const sequence = await repository.nextSequence(transaction, 'goods_receipts', 'receiptNumber');
    const receipt = await repository.createReceipt(transaction, {
      receiptNumber: documentNumber('GRN', sequence),
      purchaseOrderId: id,
      receivedAt: input.receivedAt ? new Date(input.receivedAt) : new Date(),
      deliveryReference: input.deliveryReference,
      notes: input.notes,
      receivedById: adminId,
      items: { create: lines.map((line) => ({ ...line, rejectReason: line.rejectedQty > 0 ? line.rejectReason : null })) },
    });
    for (const line of receipt.items) {
      if (line.acceptedQty === 0) continue;
      await changeInventory({ transaction, variantId: line.purchaseOrderItem.variantId, changeQty: line.acceptedQty, reason: InventoryReason.purchase_receipt, source: InventorySource.admin, referenceId: receipt.id });
    }
    await syncStatus(transaction, id);
  });
  return getOrder(id);
}

export async function voidReceipt(receiptId: string, reason: string) {
  const orderId = await repository.runTransaction(async (transaction) => {
    const found = await repository.findReceipt(receiptId, transaction);
    if (!found) throw new AppError(404, 'RECEIPT_NOT_FOUND', 'Delivery was not found');
    const order = await requireOrder(found.purchaseOrderId, transaction);
    const receipt = order.receipts.find((entry) => entry.id === receiptId)!;
    if (receipt.voidedAt) throw new AppError(409, 'RECEIPT_VOIDED', 'This delivery is already voided');
    // Rejected units from this delivery that were already sent back keep it in place.
    for (const item of order.items) {
      const facts = itemFacts(item);
      facts.receipts = item.receiptItems.map((entry) => ({ acceptedQty: entry.acceptedQty, rejectedQty: entry.rejectedQty, voided: entry.receipt.voidedAt !== null || entry.receiptId === receiptId }));
      if (itemFigures(facts).heldRejectedQty < 0) throw new AppError(409, 'RECEIPT_HAS_RETURNS', 'Rejected units from this delivery were already returned. Cancel that return first');
    }
    await repository.voidReceipt(transaction, receiptId, reason);
    for (const line of found.items) {
      if (line.acceptedQty === 0) continue;
      try {
        await changeInventory({ transaction, variantId: line.purchaseOrderItem.variantId, changeQty: -line.acceptedQty, reason: InventoryReason.purchase_receipt, source: InventorySource.admin, referenceId: receiptId });
      } catch (error) {
        if (error instanceof AppError && error.code === 'INSUFFICIENT_STOCK') {
          throw new AppError(409, 'RECEIPT_STOCK_SOLD', 'Some of these units were already sold, so the delivery cannot be taken back out. Record a recount on the Stock page instead');
        }
        throw error;
      }
    }
    await syncStatus(transaction, order.id);
    return order.id;
  });
  return getOrder(orderId);
}

/* Returns to supplier */

function returnResponse(entry: NonNullable<Awaited<ReturnType<typeof repository.findReturn>>>) {
  return {
    ...entry,
    value: returnValue(entry.items),
    items: entry.items.map(({ variant, ...line }) => ({
      ...line,
      variant: { id: variant.id, sku: variant.sku, size: variant.size, color: variant.color, product: { id: variant.product.id, name: variant.product.name }, imageUrl: variantImage(variant.product, variant.color) },
    })),
  };
}

export async function listReturns(query: ReturnsQuery) {
  const where: Prisma.SupplierReturnWhereInput = {
    ...(query.resolution ? { resolution: query.resolution, cancelledAt: null } : {}),
    ...(query.supplierId ? { supplierId: query.supplierId } : {}),
  };
  const [rows, total] = await repository.listReturns(where, (query.page - 1) * query.limit, query.limit);
  return paginatedResult(rows.map(returnResponse), total, query);
}

export async function createReturn(input: ReturnBody, adminId: string) {
  const id = await repository.runTransaction(async (transaction) => {
    await requireActiveSupplier(input.supplierId, transaction);
    let lines: Array<{ variantId: string; purchaseOrderItemId: string | null; qty: number; unitCost: string | null }>;
    if (input.purchaseOrderId) {
      const order = await requireOrder(input.purchaseOrderId, transaction);
      if (order.supplierId !== input.supplierId) throw new AppError(422, 'SUPPLIER_MISMATCH', 'This order belongs to another supplier');
      if (order.status === 'draft' || order.status === 'cancelled') throw new AppError(409, 'PURCHASE_ORDER_NOT_OPEN', 'Nothing was received on this order');
      const items = new Map(order.items.map((item) => [item.id, item]));
      const seen = new Set<string>();
      lines = input.lines.map((line) => {
        const item = items.get(line.purchaseOrderItemId ?? '');
        if (!item) throw new AppError(422, 'ITEM_NOT_ON_ORDER', 'A returned line is not on this order');
        if (seen.has(item.id)) throw new AppError(422, 'DUPLICATE_LINE', 'Each line can appear only once');
        seen.add(item.id);
        const figures = itemFigures(itemFacts(item));
        if (input.source === 'rejected' && line.qty > figures.heldRejectedQty) {
          throw new AppError(422, 'NOT_ENOUGH_REJECTED', `Only ${figures.heldRejectedQty} rejected unit(s) of ${item.variant.sku} are waiting to go back`);
        }
        return { variantId: item.variantId, purchaseOrderItemId: item.id, qty: line.qty, unitCost: item.unitCost?.toFixed(2) ?? null };
      });
    } else {
      const ids = input.lines.map((line) => line.variantId!);
      if (new Set(ids).size !== ids.length) throw new AppError(422, 'DUPLICATE_LINE', 'Each variant can appear only once');
      if ((await repository.findVariants(ids, transaction)).length !== ids.length) throw new AppError(422, 'VARIANT_NOT_FOUND', 'One of the chosen variants no longer exists');
      lines = input.lines.map((line) => ({ variantId: line.variantId!, purchaseOrderItemId: null, qty: line.qty, unitCost: line.unitCost }));
    }
    const sequence = await repository.nextSequence(transaction, 'supplier_returns', 'returnNumber');
    const created = await repository.createReturn(transaction, {
      returnNumber: documentNumber('RTV', sequence),
      supplierId: input.supplierId,
      purchaseOrderId: input.purchaseOrderId,
      source: input.source,
      reason: input.reason,
      returnedAt: input.returnedAt ? new Date(input.returnedAt) : new Date(),
      notes: input.notes,
      createdById: adminId,
      items: { create: lines },
    });
    if (input.source === 'stock') {
      for (const line of lines) {
        try {
          await changeInventory({ transaction, variantId: line.variantId, changeQty: -line.qty, reason: InventoryReason.supplier_return, source: InventorySource.admin, referenceId: created.id });
        } catch (error) {
          if (error instanceof AppError && error.code === 'INSUFFICIENT_STOCK') throw new AppError(409, 'INSUFFICIENT_STOCK', 'There are not that many units in stock to send back');
          throw error;
        }
      }
    }
    if (input.purchaseOrderId) await syncStatus(transaction, input.purchaseOrderId);
    return created.id;
  });
  return returnResponse((await repository.findReturn(id))!);
}

export async function setResolution(id: string, input: ResolutionBody) {
  const updated = await repository.runTransaction(async (transaction) => {
    const entry = await repository.lockReturn(transaction, id);
    if (!entry) throw new AppError(404, 'RETURN_NOT_FOUND', 'Return was not found');
    if (entry.cancelledAt) throw new AppError(409, 'RETURN_CANCELLED', 'This return was cancelled');
    const result = await repository.updateReturn(transaction, id, {
      resolution: input.resolution,
      resolutionNote: input.resolutionNote,
      resolvedAt: input.resolution === 'pending' ? null : new Date(),
    });
    if (entry.purchaseOrderId) await syncStatus(transaction, entry.purchaseOrderId);
    return result;
  });
  return returnResponse(updated);
}

export async function cancelReturn(id: string) {
  const updated = await repository.runTransaction(async (transaction) => {
    const entry = await repository.lockReturn(transaction, id);
    if (!entry) throw new AppError(404, 'RETURN_NOT_FOUND', 'Return was not found');
    if (entry.cancelledAt) throw new AppError(409, 'RETURN_CANCELLED', 'This return is already cancelled');
    if (entry.resolution !== 'pending') throw new AppError(409, 'RETURN_RESOLVED', 'Set the outcome back to pending before cancelling this return');
    if (entry.source === 'stock') {
      for (const line of entry.items) {
        await changeInventory({ transaction, variantId: line.variantId, changeQty: line.qty, reason: InventoryReason.supplier_return, source: InventorySource.admin, referenceId: id });
      }
    }
    const result = await repository.updateReturn(transaction, id, { cancelledAt: new Date() });
    if (entry.purchaseOrderId) await syncStatus(transaction, entry.purchaseOrderId);
    return result;
  });
  return returnResponse(updated);
}

/* Payments */

export async function listPayments(query: PaymentsQuery) {
  const [rows, total] = await repository.listPayments(query.supplierId ? { supplierId: query.supplierId } : {}, (query.page - 1) * query.limit, query.limit);
  return paginatedResult(rows, total, query);
}

export async function createPayment(input: PaymentBody, adminId: string) {
  await requireActiveSupplier(input.supplierId);
  if (input.purchaseOrderId) {
    const order = await repository.findOrder(input.purchaseOrderId);
    if (!order) throw new AppError(422, 'PURCHASE_ORDER_NOT_FOUND', 'Purchase order was not found');
    if (order.supplierId !== input.supplierId) throw new AppError(422, 'SUPPLIER_MISMATCH', 'This order belongs to another supplier');
  }
  return repository.createPayment({ ...input, paidAt: new Date(`${input.paidAt}T00:00:00.000Z`), recordedById: adminId });
}

export async function deletePayment(id: string) {
  if (!(await repository.findPayment(id))) throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Payment was not found');
  await repository.deletePayment(id);
}

/* Catalogue picker */

export async function catalog(query: CatalogQuery) {
  const products = await repository.searchCatalog(query.search);
  const costs = await repository.lastUnitCosts(products.flatMap((product) => product.variants.map((variant) => variant.id)));
  return products.map((product) => ({
    id: product.id,
    name: product.name,
    status: product.status,
    category: product.category.name,
    imageUrl: variantImage(product, ''),
    variants: product.variants.map((variant) => ({
      ...variant,
      price: variant.price.toFixed(2),
      imageUrl: variantImage(product, variant.color),
      lastUnitCost: costs.get(variant.id) ?? null,
    })),
  }));
}

/* Overview */

export async function overview() {
  const { year, iso: today } = businessToday();
  const [{ balances, orders }, suppliers, pendingReturns] = await Promise.all([supplierBalances(), repository.listSuppliers(), repository.pendingReturnCount()]);
  const months = Array.from({ length: 12 }, () => ({ value: 0, units: 0 }));
  let purchasedThisYear = 0;
  let unitsThisYear = 0;
  for (const order of orders) {
    if (order.status === 'cancelled') continue;
    for (const item of order.items) {
      for (const entry of item.receiptItems) {
        if (entry.receipt.voidedAt) continue;
        const when = toZonedTime(entry.receipt.receivedAt, envVariables.BUSINESS_TIMEZONE);
        if (when.getFullYear() !== year) continue;
        const value = entry.acceptedQty * costPaisa(item.unitCost);
        months[when.getMonth()]!.value += value;
        months[when.getMonth()]!.units += entry.acceptedQty;
        purchasedThisYear += value;
        unitsThisYear += entry.acceptedQty;
      }
    }
  }
  const summaries = orders.map((order) => ({ order, summary: orderSummary(order, today) }));
  const open = summaries.filter(({ order }) => isOpen(order.status));
  const valueOnOrder = open.reduce((sum, { order }) => sum + orderFigures(orderFacts(order)).items.reduce((total, item, index) => total + item.outstandingQty * costPaisa(order.items[index]!.unitCost), 0), 0);
  let owed = 0;
  let credit = 0;
  for (const balance of balances.values()) {
    const net = balance.billed - balance.paid;
    // An advance is not credit while the goods it paid for have no cost entered.
    if (net > 0) owed += net; else if (!balance.costMissing) credit -= net;
  }
  const scorecard = suppliers.map((supplier) => {
    const own = summaries.filter(({ order }) => order.supplierId === supplier.id && order.status !== 'cancelled' && order.status !== 'draft');
    const delivered = own.reduce((sum, { summary }) => sum + summary.totals.acceptedQty + summary.totals.rejectedQty, 0);
    const faulty = own.reduce((sum, { summary }) => sum + summary.totals.rejectedQty + summary.totals.returnedFromStockQty, 0);
    const leadTimes = own.flatMap(({ order }) => {
      const first = order.items.flatMap((item) => item.receiptItems.filter((entry) => !entry.receipt.voidedAt).map((entry) => entry.receipt.receivedAt.getTime())).sort((a, b) => a - b)[0];
      return first === undefined ? [] : [Math.max(0, Math.round((first - order.orderDate.getTime()) / 86_400_000))];
    });
    return {
      id: supplier.id,
      name: supplier.name,
      isActive: supplier.isActive,
      orders: own.length,
      unitsDelivered: delivered,
      faultyUnits: faulty,
      defectRate: delivered > 0 ? Math.round((faulty / delivered) * 1000) / 10 : null,
      averageLeadDays: leadTimes.length ? Math.round(leadTimes.reduce((sum, days) => sum + days, 0) / leadTimes.length) : null,
      ...money(balances.get(supplier.id)),
    };
  }).filter((row) => row.orders > 0 || Number(row.balance) !== 0);
  return {
    year,
    purchasedThisYear: fromPaisa(purchasedThisYear),
    unitsReceivedThisYear: unitsThisYear,
    months: months.map((month, index) => ({ month: index + 1, value: fromPaisa(month.value), units: month.units })),
    openOrders: open.length,
    draftOrders: orders.filter((order) => order.status === 'draft').length,
    unitsOnOrder: open.reduce((sum, { summary }) => sum + summary.totals.outstandingQty, 0),
    valueOnOrder: fromPaisa(valueOnOrder),
    overdueOrders: open.filter(({ summary }) => summary.overdue).map(({ summary }) => summary),
    owedToSuppliers: fromPaisa(owed),
    creditWithSuppliers: fromPaisa(credit),
    costMissing: [...balances.values()].some((balance) => balance.costMissing),
    rejectedAwaitingReturn: summaries.reduce((sum, { order, summary }) => sum + (order.status === 'cancelled' ? 0 : summary.totals.heldRejectedQty), 0),
    pendingReturns,
    suppliers: scorecard,
  };
}
