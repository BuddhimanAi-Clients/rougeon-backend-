import { addDays, isoDays, periodBounds } from '../reports/report.data.js';
import * as visitRepository from './visit.repository.js';
import type { VisitReportQuery } from './visit.schemas.js';

/**
 * What visits did in a period, with one audience followed to its orders. The
 * audience's figures are under `ad` for both, so one page can show either.
 */
export async function visitReport({ from, to, audience, campaign }: VisitReportQuery) {
  const period = periodBounds(from, to);
  const followed = { audience, campaign };
  const [days, sources, steps, products, audienceOrders, campaigns, firstVisit] = await Promise.all([
    visitRepository.visitsPerDay(period, followed),
    visitRepository.visitsBySource(period),
    visitRepository.audienceSteps(period, followed),
    visitRepository.audienceProducts(period, followed),
    visitRepository.audienceOrders(period, audience),
    visitRepository.campaignSteps(period, audience),
    visitRepository.firstVisit(),
  ]);
  const campaignOf = (order: (typeof audienceOrders)[number]) => order.visitEvent?.visit.campaign ?? null;
  const orders = campaign ? audienceOrders.filter((order) => campaignOf(order) === campaign) : audienceOrders;
  const byDay = new Map(days.map((day) => [day.day, day]));
  const series = Array.from({ length: isoDays(from, to) }, (_, index) => {
    const key = addDays(from, index);
    return { key, ad: byDay.get(key)?.ad ?? 0, other: byDay.get(key)?.other ?? 0 };
  });
  const step = (type: string) => steps.find((item) => item.type === type)?.visits ?? 0;
  const paisa = (order: (typeof orders)[number]) => Math.round(Number(order.subtotal) * 100) - Math.round(Number(order.merchandiseDiscount) * 100);
  const sum = (list: typeof audienceOrders) => list.reduce((total, order) => total + paisa(order), 0) / 100;
  const paid = orders.filter((order) => order.payments.length > 0);
  const sold = new Map<string, number>();
  for (const order of orders) for (const item of order.items) sold.set(item.variant.productId, (sold.get(item.variant.productId) ?? 0) + item.qty);

  return {
    period: { from, to },
    firstVisit,
    visits: { total: series.reduce((total, day) => total + day.ad + day.other, 0), ad: series.reduce((total, day) => total + day.ad, 0) },
    ad: {
      productViews: step('product_view'),
      addToBag: step('add_to_cart'),
      checkout: step('checkout'),
      orders: orders.length,
      orderValue: sum(orders),
      paidOrders: paid.length,
      paidValue: sum(paid),
    },
    series,
    sources: sources.map((item) => ({ source: item.source, visits: item._count })).sort((a, b) => b.visits - a.visits),
    campaign: campaign ?? null,
    /** Every campaign of the audience in the period, whichever one is chosen. */
    campaigns: campaigns.map((row) => {
      const own = audienceOrders.filter((order) => campaignOf(order) === row.campaign);
      return { ...row, orders: own.length, orderValue: sum(own) };
    }),
    products: products.map((product) => ({ ...product, sold: sold.get(product.productId) ?? 0 })),
    orders: orders.slice(0, 50).map((order) => ({
      id: order.id, orderNumber: order.orderNumber, createdAt: order.createdAt, value: paisa(order) / 100, paid: order.payments.length > 0,
      items: order.items.map((item) => `${item.qty} × ${item.productName}`),
    })),
  };
}
