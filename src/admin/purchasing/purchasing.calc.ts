import type { PurchaseOrderStatus, SupplierReturnResolution, SupplierReturnSource } from '@prisma/client';

/** Money is kept in paisa while adding up, so totals never drift. */
export const toPaisa = (value: { toString(): string } | number) => Math.round(Number(value.toString()) * 100);
export const fromPaisa = (paisa: number) => (paisa / 100).toFixed(2);

/** An unknown cost adds nothing to a total; callers say separately that it is missing. */
export const costPaisa = (unitCost: { toString(): string } | null) => (unitCost === null ? 0 : toPaisa(unitCost));

export type ItemFacts = {
  id: string;
  orderedQty: number;
  /** Null while the admin has not entered what the factory charges. */
  unitCost: { toString(): string } | null;
  receipts: Array<{ acceptedQty: number; rejectedQty: number; voided: boolean }>;
  returns: Array<{ qty: number; source: SupplierReturnSource; resolution: SupplierReturnResolution; cancelled: boolean }>;
};

export type ItemFigures = {
  orderedQty: number;
  acceptedQty: number;
  rejectedQty: number;
  /** Rejected units still in the warehouse, not yet sent back. */
  heldRejectedQty: number;
  returnedFromStockQty: number;
  /** Good units the factory still owes: not yet delivered, or replacing returned defects. */
  outstandingQty: number;
  overQty: number;
  /** What the brand pays for this line: accepted units less credited or replaced returns. */
  billedPaisa: number;
  /** Units owed for whose cost is not entered, so they are missing from billedPaisa. */
  unpricedBilledQty: number;
};

export function itemFigures(item: ItemFacts): ItemFigures {
  const receipts = item.receipts.filter((receipt) => !receipt.voided);
  const returns = item.returns.filter((entry) => !entry.cancelled);
  const acceptedQty = receipts.reduce((sum, receipt) => sum + receipt.acceptedQty, 0);
  const rejectedQty = receipts.reduce((sum, receipt) => sum + receipt.rejectedQty, 0);
  const returnedRejected = returns.filter((entry) => entry.source === 'rejected').reduce((sum, entry) => sum + entry.qty, 0);
  const fromStock = returns.filter((entry) => entry.source === 'stock');
  const returnedFromStockQty = fromStock.reduce((sum, entry) => sum + entry.qty, 0);
  // Defects taken off the shelf are owed again unless the factory credited them or the loss was accepted.
  const awaitingReplacement = fromStock.filter((entry) => entry.resolution === 'pending' || entry.resolution === 'replacement').reduce((sum, entry) => sum + entry.qty, 0);
  const notCharged = fromStock.filter((entry) => entry.resolution === 'replacement' || entry.resolution === 'credit').reduce((sum, entry) => sum + entry.qty, 0);
  const goodQty = acceptedQty - awaitingReplacement;
  return {
    orderedQty: item.orderedQty,
    acceptedQty,
    rejectedQty,
    heldRejectedQty: rejectedQty - returnedRejected,
    returnedFromStockQty,
    outstandingQty: Math.max(0, item.orderedQty - goodQty),
    overQty: Math.max(0, goodQty - item.orderedQty),
    billedPaisa: (acceptedQty - notCharged) * costPaisa(item.unitCost),
    unpricedBilledQty: item.unitCost === null ? acceptedQty - notCharged : 0,
  };
}

export type OrderFacts = {
  status: PurchaseOrderStatus;
  freightCost: { toString(): string };
  dutyCost: { toString(): string };
  otherCost: { toString(): string };
  items: ItemFacts[];
};

export function orderFigures(order: OrderFacts) {
  const items = order.items.map((item) => ({ id: item.id, ...itemFigures(item) }));
  const extrasPaisa = toPaisa(order.freightCost) + toPaisa(order.dutyCost) + toPaisa(order.otherCost);
  const orderedValuePaisa = order.items.reduce((sum, item) => sum + item.orderedQty * costPaisa(item.unitCost), 0);
  const unpricedQty = order.items.reduce((sum, item) => sum + (item.unitCost === null ? item.orderedQty : 0), 0);
  const orderedUnits = order.items.reduce((sum, item) => sum + item.orderedQty, 0);
  const sum = (key: keyof ItemFigures) => items.reduce((total, item) => total + item[key], 0);
  const anyDelivered = items.some((item) => item.acceptedQty > 0 || item.rejectedQty > 0);
  // Freight and duty are owed once goods arrive, not when the order is placed.
  const billedPaisa = order.status === 'cancelled' ? 0 : sum('billedPaisa') + (anyDelivered ? extrasPaisa : 0);
  const landed = new Map(order.items.map((item): [string, string | null] => {
    if (item.unitCost === null) return [item.id, null];
    const lineValue = item.orderedQty * toPaisa(item.unitCost);
    // Extra costs are spread by value, or by units when everything was free or some costs are not known.
    const share = orderedValuePaisa > 0 && unpricedQty === 0 ? (extrasPaisa * lineValue) / orderedValuePaisa : orderedUnits > 0 ? (extrasPaisa * item.orderedQty) / orderedUnits : 0;
    return [item.id, fromPaisa(Math.round(toPaisa(item.unitCost) + (item.orderedQty > 0 ? share / item.orderedQty : 0)))];
  }));
  return {
    items: items.map((item) => ({ ...item, landedUnitCost: landed.get(item.id) ?? null })),
    totals: {
      orderedQty: orderedUnits,
      acceptedQty: sum('acceptedQty'),
      rejectedQty: sum('rejectedQty'),
      heldRejectedQty: sum('heldRejectedQty'),
      returnedFromStockQty: sum('returnedFromStockQty'),
      outstandingQty: sum('outstandingQty'),
      overQty: sum('overQty'),
      goodsValue: fromPaisa(orderedValuePaisa),
      extraCosts: fromPaisa(extrasPaisa),
      orderValue: fromPaisa(orderedValuePaisa + extrasPaisa),
      billed: fromPaisa(billedPaisa),
      /** Ordered units with no cost entered: goodsValue and orderValue leave them out. */
      unpricedQty,
    },
    billedPaisa,
    /** Goods arrived whose cost is not entered, so what is owed is not fully known. */
    costMissing: order.status !== 'cancelled' && sum('unpricedBilledQty') > 0,
    anyDelivered,
  };
}

/** The status deliveries and returns put an open order in. Draft, closed and cancelled orders keep theirs. */
export function derivedStatus(order: OrderFacts): PurchaseOrderStatus {
  if (order.status === 'draft' || order.status === 'closed' || order.status === 'cancelled') return order.status;
  const items = order.items.map(itemFigures);
  if (!items.some((item) => item.acceptedQty > 0)) return 'ordered';
  return items.length > 0 && items.every((item) => item.outstandingQty === 0) ? 'received' : 'partially_received';
}

export function documentNumber(prefix: string, sequence: number) {
  return `${prefix}-${String(sequence).padStart(4, '0')}`;
}
