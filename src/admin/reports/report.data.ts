import { InventoryReason, OrderStatus, PaymentStatus, PurchaseOrderStatus } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';
import { envVariables } from '../../configs/env.config.js';
import { localDayBounds } from '../../shared/calendar/calendar.service.js';
import { orderFigures, toPaisa } from '../purchasing/purchasing.calc.js';

/*
 * Everything a report needs for one period, gathered once and worked out in
 * paisa (whole numbers) so totals never drift. Sales are counted when the money
 * is in: a website order on the day its payment was verified, a POS sale when
 * it was rung up. Cancelled orders and PR giveaways are kept out of sales.
 */

export type Channel = 'Website' | 'POS';

/** Where an online order was agreed. */
export const ORDER_SOURCES = { website: 'Website', instagram: 'Instagram', facebook: 'Facebook', tiktok: 'TikTok', whatsapp: 'WhatsApp', phone: 'Phone', other: 'Other chat' } as const;
export type CostSource = 'purchases' | 'cost price' | 'missing';

export type SaleLine = {
  at: Date;
  channel: Channel;
  reference: string;
  referenceId: string;
  variantId: string;
  productId: string | null;
  productName: string;
  category: string;
  sku: string;
  color: string;
  size: string;
  qty: number;
  /** Price per unit before any discount (the offer price when on sale). */
  unitPrice: number;
  /** Money taken off by an offer, compared with the normal price. */
  offerDiscount: number;
  memberDiscount: number;
  manualDiscount: number;
  net: number;
  unitCost: number | null;
  cost: number | null;
  costSource: CostSource;
  profit: number | null;
  customer: string;
  staff: string;
  paymentMethod: string;
};

export type GiveawayLine = Omit<SaleLine, 'profit' | 'paymentMethod'> & { recipient: string; reason: string; sentBy: string; deliveryFee: number };

const ZERO_TIME = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
export const isoDays = (from: string, to: string) => Math.round((ZERO_TIME(to) - ZERO_TIME(from)) / 86_400_000) + 1;
export const addDays = (iso: string, days: number) => new Date(ZERO_TIME(iso) + days * 86_400_000).toISOString().slice(0, 10);
const parts = (iso: string) => { const [year, month, day] = iso.split('-').map(Number); return { year: year!, month: month!, day: day! }; };

export function periodBounds(from: string, to: string) {
  return { start: localDayBounds(parts(from)).start, end: localDayBounds(parts(to)).end };
}

const wallFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: envVariables.BUSINESS_TIMEZONE,
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', weekday: 'short',
});

/** The shop's local wall-clock time for a moment, to put dates in reports and Excel. */
export function wallClock(date: Date) {
  const map = Object.fromEntries(wallFormat.formatToParts(date).map((part) => [part.type, part.value]));
  const day = `${map.year}-${map.month}-${map.day}`;
  const hour = Number(map.hour);
  return {
    day,
    hour,
    weekday: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(map.weekday ?? 'Mon'),
    // A Date whose UTC fields read as the local time (what Excel shows as-is).
    excel: new Date(Date.UTC(Number(map.year), Number(map.month) - 1, Number(map.day), hour, Number(map.minute), Number(map.second))),
  };
}

/** Allocates an amount over weights, so the parts add up exactly. */
function allocate(total: number, weights: number[]) {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (total === 0 || sum === 0) return weights.map((_, index) => (index === weights.length - 1 ? total : 0));
  let given = 0;
  return weights.map((weight, index) => {
    if (index === weights.length - 1) return total - given;
    const share = Math.round((total * weight) / sum);
    given += share;
    return share;
  });
}

/** Unit cost per variant: the average landed cost of goods received by `until`. */
async function receivedCosts(until: Date) {
  const orders = await prisma.purchaseOrder.findMany({
    where: { status: { not: PurchaseOrderStatus.cancelled } },
    include: { items: { include: { receiptItems: { include: { receipt: true } } } } },
  });
  const totals = new Map<string, { units: number; paisa: number }>();
  for (const order of orders) {
    const figures = orderFigures({
      status: order.status,
      freightCost: order.freightCost,
      dutyCost: order.dutyCost,
      otherCost: order.otherCost,
      items: order.items.map((item) => ({ id: item.id, orderedQty: item.orderedQty, unitCost: item.unitCost, receipts: [], returns: [] })),
    });
    const landed = new Map(figures.items.map((item) => [item.id, item.landedUnitCost === null ? null : toPaisa(item.landedUnitCost)]));
    for (const item of order.items) {
      const cost = landed.get(item.id) ?? null;
      // No cost entered: the variant falls back to its typed cost price, or counts as missing.
      if (cost === null) continue;
      for (const entry of item.receiptItems) {
        if (entry.receipt.voidedAt || entry.receipt.receivedAt >= until || entry.acceptedQty <= 0) continue;
        const current = totals.get(item.variantId) ?? { units: 0, paisa: 0 };
        current.units += entry.acceptedQty;
        current.paisa += entry.acceptedQty * cost;
        totals.set(item.variantId, current);
      }
    }
  }
  return { orders, costs: new Map([...totals].filter(([, value]) => value.units > 0).map(([id, value]) => [id, Math.round(value.paisa / value.units)])) };
}

export async function gatherPeriod(from: string, to: string, now = new Date()) {
  const { start, end } = periodBounds(from, to);
  const [webOrders, posSales, variants, logs, purchasing, supplierPayments, refunds, cancelled, newCustomers] = await Promise.all([
    prisma.order.findMany({
      where: { payments: { some: { status: PaymentStatus.success, paidAt: { gte: start, lt: end } } } },
      include: {
        items: true,
        payments: { where: { status: PaymentStatus.success }, orderBy: { paidAt: 'asc' } },
        customerProfile: { select: { id: true, fullName: true, normalizedPhone: true } },
      },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.posSale.findMany({
      where: { createdAt: { gte: start, lt: end } },
      include: { items: true, customerProfile: { select: { id: true, fullName: true, normalizedPhone: true } }, delivery: { select: { orderNumber: true, status: true, shippingDeliveryFee: true, shippingPickupFee: true } } },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.productVariant.findMany({
      include: { product: { select: { id: true, name: true, status: true, category: { select: { name: true, parent: { select: { name: true } } } } } } },
    }),
    prisma.inventoryLog.findMany({ where: { createdAt: { gte: start } }, orderBy: { createdAt: 'asc' } }),
    receivedCosts(end),
    prisma.supplierPayment.findMany({
      where: { paidAt: { gte: start, lt: end } },
      include: { supplier: { select: { name: true } }, purchaseOrder: { select: { poNumber: true } } },
      orderBy: { paidAt: 'asc' },
    }),
    prisma.order.findMany({ where: { refundCompletedAt: { gte: start, lt: end } }, select: { orderNumber: true, refundAmount: true, refundReason: true, refundCompletedAt: true, refundReference: true, total: true } }),
    prisma.order.findMany({ where: { status: OrderStatus.cancelled, posSaleId: null, createdAt: { gte: start, lt: end } }, select: { orderNumber: true, total: true, createdAt: true, paymentStatus: true, refundStatus: true, refundAmount: true, guestName: true, customerProfile: { select: { fullName: true } } } }),
    prisma.customerProfile.count({ where: { createdAt: { gte: start, lt: end } } }),
  ]);

  const variantById = new Map(variants.map((variant) => [variant.id, variant]));
  const categoryOf = (variantId: string) => variantById.get(variantId)?.product.category.name ?? 'Unknown';
  const manualCost = new Map(variants.filter((variant) => variant.costPrice).map((variant) => [variant.id, toPaisa(variant.costPrice!)]));
  const costOf = (variantId: string): { unitCost: number | null; source: CostSource } => {
    const received = purchasing.costs.get(variantId);
    if (received !== undefined) return { unitCost: received, source: 'purchases' };
    const typed = manualCost.get(variantId);
    if (typed !== undefined) return { unitCost: typed, source: 'cost price' };
    return { unitCost: null, source: 'missing' };
  };

  const lines: SaleLine[] = [];
  const giveaways: GiveawayLine[] = [];
  const webOrderRows: Array<{ at: Date; orderNumber: string; source: string; handle: string; status: string; customer: string; phone: string; city: string; paymentMethod: string; items: number; units: number; merchandise: number; memberDiscount: number; manualDiscount: number; manualReason: string; net: number; shipping: number; total: number; advance: number; codToCollect: number; cancelled: boolean }> = [];
  for (const order of webOrders) {
    const paidAt = order.payments[0]?.paidAt;
    // Counted once, on the day its first payment was verified.
    if (!paidAt || paidAt < start || paidAt >= end) continue;
    const customer = order.customerProfile?.fullName ?? order.guestName ?? 'Guest';
    const isCancelled = order.status === OrderStatus.cancelled;
    const merchandise = order.items.reduce((sum, item) => sum + toPaisa(item.price) * item.qty, 0);
    const memberDiscount = toPaisa(order.merchandiseDiscount);
    const manualDiscount = toPaisa(order.manualDiscountAmount);
    webOrderRows.push({
      at: paidAt, orderNumber: order.orderNumber, source: ORDER_SOURCES[order.source], handle: order.sourceHandle ?? '', status: order.status, customer, phone: order.customerProfile?.normalizedPhone ?? order.guestPhone ?? '', city: order.guestCity ?? '',
      paymentMethod: order.paymentMethod === 'cod' ? 'Cash on delivery' : 'QR (prepaid)',
      items: order.items.length, units: order.items.reduce((sum, item) => sum + item.qty, 0),
      merchandise, memberDiscount, manualDiscount, manualReason: order.manualDiscountReason ?? '', net: merchandise - memberDiscount - manualDiscount, shipping: toPaisa(order.shippingFee), total: toPaisa(order.total),
      advance: toPaisa(order.advancePaymentAmount), codToCollect: toPaisa(order.codCollectionAmount), cancelled: isCancelled,
    });
    if (isCancelled) continue;
    const memberShares = order.items.map((item) => toPaisa(item.discountAmount));
    // Line discounts should add up to the order's; if not, spread the order's figure.
    const lineMember = memberShares.reduce((a, b) => a + b, 0) === memberDiscount ? memberShares : allocate(memberDiscount, order.items.map((item) => toPaisa(item.price) * item.qty));
    const afterMember = order.items.map((item, index) => toPaisa(item.price) * item.qty - lineMember[index]!);
    const manualShares = allocate(manualDiscount, afterMember);
    order.items.forEach((item, index) => {
      const listPrice = item.originalPrice && item.originalPrice.gt(item.price) ? toPaisa(item.originalPrice) : toPaisa(item.price);
      const net = afterMember[index]! - manualShares[index]!;
      const cost = costOf(item.variantId);
      const totalCost = cost.unitCost === null ? null : cost.unitCost * item.qty;
      lines.push({
        at: paidAt, channel: 'Website', reference: order.orderNumber, referenceId: order.id, variantId: item.variantId, productId: variantById.get(item.variantId)?.productId ?? null,
        productName: item.productName, category: categoryOf(item.variantId), sku: item.variantSku, color: item.variantColor, size: item.variantSize, qty: item.qty,
        unitPrice: toPaisa(item.price), offerDiscount: (listPrice - toPaisa(item.price)) * item.qty, memberDiscount: lineMember[index]!, manualDiscount: manualShares[index]!, net,
        unitCost: cost.unitCost, cost: totalCost, costSource: cost.source, profit: totalCost === null ? null : net - totalCost,
        customer, staff: 'Website', paymentMethod: order.paymentMethod === 'cod' ? 'Cash on delivery' : 'QR (prepaid)',
      });
    });
  }

  const posRows: Array<{ at: Date; saleNumber: string; cashier: string; customer: string; phone: string; paymentMethod: string; items: number; units: number; subtotal: number; memberDiscount: number; manualDiscount: number; manualReason: string; total: number; cash: number; qr: number; pr: boolean; prCancelled: boolean; prRecipient: string; needsReview: boolean }> = [];
  for (const sale of posSales) {
    const pr = sale.manualDiscountKind === 'pr';
    // A PR parcel that was cancelled or came back put its items back in stock.
    const prCancelled = pr && sale.delivery?.status === OrderStatus.cancelled;
    const customer = sale.customerProfile?.fullName ?? 'Walk-in';
    const paymentMethod = pr ? 'PR giveaway' : sale.paymentMethod === 'split' ? 'Cash + QR' : sale.paymentMethod === 'qr' ? 'QR' : 'Cash';
    posRows.push({
      at: sale.createdAt, saleNumber: sale.saleNumber, cashier: sale.cashierName, customer, phone: sale.customerProfile?.normalizedPhone ?? '', paymentMethod,
      items: sale.items.length, units: sale.items.reduce((sum, item) => sum + item.qty, 0), subtotal: toPaisa(sale.subtotal), memberDiscount: toPaisa(sale.merchandiseDiscount),
      manualDiscount: toPaisa(sale.manualDiscountAmount), manualReason: sale.manualDiscountReason ?? '', total: toPaisa(sale.total), cash: toPaisa(sale.cashAmount), qr: toPaisa(sale.qrAmount),
      pr, prCancelled, prRecipient: sale.prRecipient ?? '', needsReview: sale.needsReview,
    });
    const afterMember = sale.items.map((item) => toPaisa(item.price) * item.qty - toPaisa(item.discountAmount));
    const manualShares = allocate(toPaisa(sale.manualDiscountAmount), afterMember);
    sale.items.forEach((item, index) => {
      const listPrice = item.originalPrice && item.originalPrice.gt(item.price) ? toPaisa(item.originalPrice) : toPaisa(item.price);
      const net = afterMember[index]! - manualShares[index]!;
      const cost = costOf(item.variantId);
      const totalCost = cost.unitCost === null ? null : cost.unitCost * item.qty;
      const base = {
        at: sale.createdAt, channel: 'POS' as const, reference: sale.saleNumber, referenceId: sale.id, variantId: item.variantId, productId: variantById.get(item.variantId)?.productId ?? null,
        productName: item.productName, category: categoryOf(item.variantId), sku: item.variantSku, color: item.variantColor, size: item.variantSize, qty: item.qty,
        unitPrice: toPaisa(item.price), offerDiscount: (listPrice - toPaisa(item.price)) * item.qty, memberDiscount: toPaisa(item.discountAmount), manualDiscount: manualShares[index]!, net,
        unitCost: cost.unitCost, cost: totalCost, costSource: cost.source, customer, staff: sale.cashierName,
      };
      if (prCancelled) return;
      if (pr) giveaways.push({
        ...base, recipient: sale.prRecipient ?? '', reason: sale.manualDiscountReason ?? '',
        sentBy: sale.delivery ? `Courier (${sale.delivery.orderNumber})` : 'Handed over',
        // One fee per parcel, on its first line, so the column adds up.
        deliveryFee: sale.delivery && index === 0 ? toPaisa(sale.delivery.shippingDeliveryFee.plus(sale.delivery.shippingPickupFee)) : 0,
      });
      else lines.push({ ...base, profit: totalCost === null ? null : net - totalCost, paymentMethod });
    });
  }

  // Stock at the start and end of the period, worked back from today's count.
  const afterEnd = new Map<string, number>();
  const during = new Map<string, { change: number; received: number; adjusted: number; returned: number; other: number }>();
  for (const log of logs) {
    if (log.createdAt >= end) { afterEnd.set(log.variantId, (afterEnd.get(log.variantId) ?? 0) + log.changeQty); continue; }
    const row = during.get(log.variantId) ?? { change: 0, received: 0, adjusted: 0, returned: 0, other: 0 };
    row.change += log.changeQty;
    if (log.reason === InventoryReason.purchase_receipt || log.reason === InventoryReason.restock || log.reason === InventoryReason.initial_stock) row.received += log.changeQty;
    else if (log.reason === InventoryReason.adjustment) row.adjusted += log.changeQty;
    else if (log.reason === InventoryReason.supplier_return) row.returned += log.changeQty;
    else row.other += log.changeQty;
    during.set(log.variantId, row);
  }

  const purchaseLines: Array<{ at: Date; receiptNumber: string; poNumber: string; supplierId: string; variantId: string; accepted: number; rejected: number; rejectReason: string; unitCost: number | null; landedUnitCost: number | null }> = [];
  for (const order of purchasing.orders) {
    const figures = orderFigures({ status: order.status, freightCost: order.freightCost, dutyCost: order.dutyCost, otherCost: order.otherCost, items: order.items.map((item) => ({ id: item.id, orderedQty: item.orderedQty, unitCost: item.unitCost, receipts: [], returns: [] })) });
    const landed = new Map(figures.items.map((item) => [item.id, item.landedUnitCost === null ? null : toPaisa(item.landedUnitCost)]));
    for (const item of order.items) for (const entry of item.receiptItems) {
      if (entry.receipt.voidedAt || entry.receipt.receivedAt < start || entry.receipt.receivedAt >= end) continue;
      purchaseLines.push({ at: entry.receipt.receivedAt, receiptNumber: entry.receipt.receiptNumber, poNumber: order.poNumber, supplierId: order.supplierId, variantId: item.variantId, accepted: entry.acceptedQty, rejected: entry.rejectedQty, rejectReason: entry.rejectReason ?? '', unitCost: item.unitCost === null ? null : toPaisa(item.unitCost), landedUnitCost: landed.get(item.id) ?? null });
    }
  }
  const supplierNames = purchaseLines.length ? new Map((await prisma.supplier.findMany({ select: { id: true, name: true } })).map((supplier) => [supplier.id, supplier.name])) : new Map<string, string>();

  return {
    from, to, start, end, now,
    days: isoDays(from, to),
    // Days that have happened so far, for "per day" paces (a period can end in the future).
    elapsedDays: Math.max(1, Math.min(isoDays(from, to), Math.ceil((Math.min(end.getTime(), now.getTime()) - start.getTime()) / 86_400_000))),
    lines, giveaways, webOrderRows, posRows, variants, variantById, costOf, afterEnd, during, logs: logs.filter((log) => log.createdAt < end),
    purchaseLines: purchaseLines.map((line) => ({ ...line, supplier: supplierNames.get(line.supplierId) ?? '' })),
    supplierPayments: supplierPayments.map((payment) => ({ at: payment.paidAt, supplier: payment.supplier.name, poNumber: payment.purchaseOrder?.poNumber ?? '', kind: payment.kind, method: payment.method, amount: toPaisa(payment.amount), reference: payment.reference ?? '', notes: payment.notes ?? '' })),
    refunds: refunds.map((order) => ({ orderNumber: order.orderNumber, at: order.refundCompletedAt!, amount: toPaisa(order.refundAmount ?? 0), reason: order.refundReason ?? '', reference: order.refundReference ?? '', orderTotal: toPaisa(order.total) })),
    cancelled: cancelled.map((order) => ({ orderNumber: order.orderNumber, at: order.createdAt, total: toPaisa(order.total), customer: order.customerProfile?.fullName ?? order.guestName ?? 'Guest', paid: order.paymentStatus === 'paid', refundStatus: order.refundStatus ?? '', refundAmount: toPaisa(order.refundAmount ?? 0) })),
    newCustomers,
  };
}

export type PeriodData = Awaited<ReturnType<typeof gatherPeriod>>;
