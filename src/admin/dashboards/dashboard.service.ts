import type { DashboardSalesQuery } from './dashboard.schemas.js';
import { OrderSource, OrderStatus, Prisma } from '@prisma/client';
import * as dashboardRepository from './dashboard.repository.js';
import { localDateParts, localDayBounds } from '../../shared/calendar/calendar.service.js';

function dateParts(date: string) {
  const [year, month, day] = date.split('-').map(Number);
  return { year: year!, month: month!, day: day! };
}

function boundaries(query: DashboardSalesQuery) {
  const now = localDateParts();
  if (query.date) {
    return { label: query.date, ...localDayBounds(dateParts(query.date)) };
  }
  if (query.from && query.to) {
    const start = localDayBounds(dateParts(query.from)).start;
    const end = localDayBounds(dateParts(query.to)).end;
    return { label: `${query.from}:${query.to}`, start, end };
  }

  const range = query.range ?? 'today';
  const startParts = { ...now };
  if (range === 'week') {
    const weekday = new Date(Date.UTC(now.year, now.month - 1, now.day)).getUTCDay();
    const mondayOffset = (weekday + 6) % 7;
    const base = new Date(Date.UTC(now.year, now.month - 1, now.day - mondayOffset));
    startParts.year = base.getUTCFullYear(); startParts.month = base.getUTCMonth() + 1; startParts.day = base.getUTCDate();
  } else if (range === 'month') {
    startParts.day = 1;
  } else if (range === 'year') {
    startParts.month = 1; startParts.day = 1;
  }
  const start = localDayBounds(startParts).start;
  const endBase = new Date(Date.UTC(startParts.year, startParts.month - 1, startParts.day + (range === 'today' ? 1 : range === 'week' ? 7 : range === 'month' ? 32 : 366)));
  const monthEnd = range === 'month' ? { year: startParts.year + (startParts.month === 12 ? 1 : 0), month: startParts.month === 12 ? 1 : startParts.month + 1, day: 1 } : range === 'year' ? { year: startParts.year + 1, month: 1, day: 1 } : { year: endBase.getUTCFullYear(), month: endBase.getUTCMonth() + 1, day: endBase.getUTCDate() };
  return { label: range, start, end: localDayBounds(monthEnd).start };
}

/**
 * What returns change in the figures of the day they were recorded: the old
 * items come off, what was sent instead is added, on the channel it was bought on.
 */
function returnTotals(rows: Awaited<ReturnType<typeof dashboardRepository.findReturns>>) {
  const zero = new Prisma.Decimal(0);
  const totals = { web: zero, pos: zero, social: zero, delivery: zero, deliveryOrders: 0, received: zero, toCollect: zero, units: 0, value: zero };
  const items: Array<{ source: 'web' | 'pos'; productName: string; productImageUrl: string | null; units: number; revenue: Prisma.Decimal }> = [];
  for (const row of rows) {
    const source = row.rootPosSaleId ? 'pos' : 'web';
    // A replacement the customer refused is back in stock and was never a sale.
    const sent = row.replacementOrder?.status === OrderStatus.cancelled ? null : row.replacementOrder;
    const change = (sent ? row.goodsAmount : zero).minus(row.creditAmount);
    totals[source] = totals[source].plus(change);
    if (source === 'web' && row.order && row.order.source !== OrderSource.website) totals.social = totals.social.plus(change);
    if (sent && row.deliveryCharge.gt(0)) { totals.delivery = totals.delivery.plus(row.deliveryCharge); totals.deliveryOrders += 1; }
    if (source === 'web') {
      if (row.collectByCourier && sent && sent.status !== OrderStatus.delivered) totals.toCollect = totals.toCollect.plus(row.balance);
      else if (row.settledAt || (row.collectByCourier && sent)) totals.received = totals.received.plus(row.balance);
    }
    for (const item of row.items) items.push({ source, productName: item.productName, productImageUrl: item.productImageUrl, units: -item.qty, revenue: item.price.mul(-item.qty) });
    for (const item of sent?.items ?? []) items.push({ source, productName: item.productName, productImageUrl: item.productImageUrl, units: item.qty, revenue: item.price.mul(item.qty) });
    totals.units += row.items.reduce((sum, item) => sum + item.qty, 0);
    totals.value = totals.value.plus(row.creditAmount);
  }
  return { ...totals, items };
}

export async function sales(query: DashboardSalesQuery) {
  const { label, start, end } = boundaries(query);
  const [aggregate, products, giveaways, discounts, giveawayDelivery, orderDiscounts, returns] = await Promise.all([
    dashboardRepository.aggregateSales(start, end),
    dashboardRepository.aggregateProductSales(start, end),
    dashboardRepository.aggregateGiveaways(start, end),
    dashboardRepository.aggregateDiscounts(start, end),
    dashboardRepository.aggregateGiveawayDelivery(start, end),
    dashboardRepository.aggregateOrderDiscounts(start, end),
    dashboardRepository.findReturns(start, end),
  ]);
  // Delivery charges pass through to the courier, so sales count only what the clothes sold for.
  const back = returnTotals(returns);
  const webSales = aggregate.webTotal.minus(aggregate.webDelivery).plus(back.web);
  const posSales = aggregate.posTotal.plus(back.pos);
  const total = webSales.plus(posSales);
  const byName = new Map<string, { productName: string; productImageUrl: string | null; posUnits: number; webUnits: number; posRevenue: Prisma.Decimal; webRevenue: Prisma.Decimal }>();
  for (const [source, rows] of [['web', products.web], ['pos', products.pos], ['web', back.items.filter((item) => item.source === 'web')], ['pos', back.items.filter((item) => item.source === 'pos')]] as const) for (const row of rows) {
    const current = byName.get(row.productName) ?? { productName: row.productName, productImageUrl: row.productImageUrl, posUnits: 0, webUnits: 0, posRevenue: new Prisma.Decimal(0), webRevenue: new Prisma.Decimal(0) };
    if (!current.productImageUrl) current.productImageUrl = row.productImageUrl;
    if (source === 'web') { current.webUnits += Number(row.units); current.webRevenue = current.webRevenue.plus(row.revenue); } else { current.posUnits += Number(row.units); current.posRevenue = current.posRevenue.plus(row.revenue); }
    byName.set(row.productName, current);
  }
  const topProducts = [...byName.values()].filter((row) => row.posUnits + row.webUnits > 0).map((row) => ({ ...row, units: row.posUnits + row.webUnits, revenue: Number(row.posRevenue.plus(row.webRevenue).toFixed(2)), posRevenue: Number(row.posRevenue.toFixed(2)), webRevenue: Number(row.webRevenue.toFixed(2)) })).sort((a, b) => b.units - a.units || b.revenue - a.revenue).slice(0, 10);
  return {
    range: label,
    totalSales: Number(total.toFixed(2)),
    webSales: Number(webSales.toFixed(2)),
    // Money from customers, delivery included: the advance or full payment, plus what the courier collected on delivery.
    webReceived: Number(aggregate.webTotal.minus(aggregate.webToCollect).plus(back.received).toFixed(2)),
    webToCollect: Number(aggregate.webToCollect.plus(back.toCollect).toFixed(2)),
    // Delivery charges customers paid on these orders: money for the courier, not sales.
    deliveryCharged: { orders: aggregate.webDeliveryCount + back.deliveryOrders, amount: Number(aggregate.webDelivery.plus(back.delivery).toFixed(2)) },
    // The part of webSales agreed in chat or by phone.
    socialSales: Number(aggregate.webSocial.minus(aggregate.webSocialDelivery).plus(back.social).toFixed(2)),
    socialOrderCount: aggregate.webSocialCount,
    posSales: Number(posSales.toFixed(2)),
    // Already taken off the sales above.
    returns: { count: returns.length, units: back.units, value: Number(back.value.toFixed(2)) },
    orderCount: aggregate.webCount,
    saleCount: aggregate.posCount,
    unitsSold: [...byName.values()].reduce((sum, row) => sum + row.posUnits + row.webUnits, 0),
    topProducts,
    // PR giveaways: free at the till, so not in sales or units sold.
    prGiveaways: { sales: giveaways.sales, units: giveaways.units, value: Number(giveaways.value.toFixed(2)), parcels: giveawayDelivery.parcels, deliveryFee: Number(giveawayDelivery.fee.toFixed(2)) },
    // `manual` is the POS and social orders together.
    discounts: { manualSales: discounts.sales, manualOrders: orderDiscounts.orders, manual: Number(discounts.manual.plus(orderDiscounts.manual).toFixed(2)), member: Number(discounts.member.toFixed(2)) },
  };
}

export async function lowStock(threshold: number, includeDrafts = false) {
  const variants = await dashboardRepository.findLowStock(threshold, includeDrafts);
  return { threshold, count: variants.length, data: variants };
}

/** What the stock on hand is worth at today's selling prices. */
export async function stockValue() {
  const rows = await dashboardRepository.stockValue();
  const pick = (status: string) => rows.find((row) => row.status === status);
  const part = (row: (typeof rows)[number] | undefined) => ({ units: Number(row?.units ?? 0n), value: Number((row?.value ?? new Prisma.Decimal(0)).toFixed(2)), variants: Number(row?.variants ?? 0n) });
  const live = part(pick('active'));
  const draft = part(pick('draft'));
  return { value: Number((live.value + draft.value).toFixed(2)), units: live.units + draft.units, live, draft };
}
