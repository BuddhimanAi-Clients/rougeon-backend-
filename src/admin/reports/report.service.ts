import { toPaisa } from '../purchasing/purchasing.calc.js';
import { addDays, gatherPeriod, isoDays, wallClock, type PeriodData, type SaleLine } from './report.data.js';
import type { ReportQuery } from './report.schemas.js';

/** Days of stock to plan for when suggesting how much to order again. */
export const COVER_TARGET_DAYS = 60;
/** Stock that lasts fewer days than this at the current pace is running out. */
export const RUNNING_OUT_DAYS = 14;

const rupees = (paisa: number) => Math.round(paisa) / 100;
const ratio = (part: number, whole: number) => (whole > 0 ? part / whole : null);
const sum = <T>(rows: T[], pick: (row: T) => number) => rows.reduce((total, row) => total + pick(row), 0);

type Totals = { net: number; units: number; cost: number; costedNet: number; profit: number; lines: number };
const emptyTotals = (): Totals => ({ net: 0, units: 0, cost: 0, costedNet: 0, profit: 0, lines: 0 });
function addLine(totals: Totals, line: SaleLine) {
  totals.net += line.net; totals.units += line.qty; totals.lines += 1;
  if (line.cost !== null) { totals.cost += line.cost; totals.costedNet += line.net; totals.profit += line.profit ?? 0; }
}
const money = (totals: Totals) => ({
  netSales: rupees(totals.net),
  units: totals.units,
  cost: rupees(totals.cost),
  grossProfit: rupees(totals.profit),
  // Margin on the sales whose cost is known.
  margin: ratio(totals.profit, totals.costedNet),
});

/** Turns a period's raw data into every figure the screen and the Excel file show. */
export function computeReport(data: PeriodData) {
  const { lines } = data;
  const web = lines.filter((line) => line.channel === 'Website');
  const pos = lines.filter((line) => line.channel === 'POS');
  const all = emptyTotals(); lines.forEach((line) => addLine(all, line));
  const webOrders = data.webOrderRows.filter((row) => !row.cancelled);
  const posTickets = data.posRows.filter((row) => !row.pr);
  const transactions = webOrders.length + posTickets.length;

  // Day by day (and month by month for long periods), with every day present.
  const dayMap = new Map<string, { web: number; pos: number; profit: number; units: number; transactions: number; costed: number }>();
  for (let index = 0; index < data.days; index += 1) dayMap.set(addDays(data.from, index), { web: 0, pos: 0, profit: 0, units: 0, transactions: 0, costed: 0 });
  const weekdays = Array.from({ length: 7 }, () => ({ net: 0, transactions: 0 }));
  const hours = Array.from({ length: 24 }, () => ({ net: 0, transactions: 0 }));
  for (const line of lines) {
    const clock = wallClock(line.at);
    const day = dayMap.get(clock.day);
    if (day) { if (line.channel === 'Website') day.web += line.net; else day.pos += line.net; day.units += line.qty; if (line.profit !== null) { day.profit += line.profit; day.costed += line.net; } }
    weekdays[clock.weekday]!.net += line.net;
    hours[clock.hour]!.net += line.net;
  }
  for (const row of [...webOrders, ...posTickets]) {
    const clock = wallClock(row.at);
    const day = dayMap.get(clock.day);
    if (day) day.transactions += 1;
    weekdays[clock.weekday]!.transactions += 1;
    hours[clock.hour]!.transactions += 1;
  }
  const daily = [...dayMap.entries()].map(([day, row]) => ({ key: day, web: rupees(row.web), pos: rupees(row.pos), total: rupees(row.web + row.pos), profit: rupees(row.profit), units: row.units, transactions: row.transactions }));
  const monthMap = new Map<string, { web: number; pos: number; profit: number; units: number; transactions: number }>();
  for (const [day, row] of dayMap) {
    const key = day.slice(0, 7);
    const month = monthMap.get(key) ?? { web: 0, pos: 0, profit: 0, units: 0, transactions: 0 };
    month.web += row.web; month.pos += row.pos; month.profit += row.profit; month.units += row.units; month.transactions += row.transactions;
    monthMap.set(key, month);
  }
  const monthly = [...monthMap.entries()].map(([key, row]) => ({ key, web: rupees(row.web), pos: rupees(row.pos), total: rupees(row.web + row.pos), profit: rupees(row.profit), units: row.units, transactions: row.transactions }));

  // Per variant: sales, stock at the start and end, pace and what to do next.
  const variantSales = new Map<string, Totals & { web: number; pos: number; lastSold: Date | null; discounts: number }>();
  for (const line of lines) {
    const row = variantSales.get(line.variantId) ?? { ...emptyTotals(), web: 0, pos: 0, lastSold: null, discounts: 0 };
    addLine(row, line);
    if (line.channel === 'Website') row.web += line.qty; else row.pos += line.qty;
    row.discounts += line.offerDiscount + line.memberDiscount + line.manualDiscount;
    if (line.qty > 0 && (!row.lastSold || line.at > row.lastSold)) row.lastSold = line.at;
    variantSales.set(line.variantId, row);
  }
  const prUnits = new Map<string, number>();
  for (const line of data.giveaways) prUnits.set(line.variantId, (prUnits.get(line.variantId) ?? 0) + line.qty);
  const variants = data.variants
    .filter((variant) => variant.archivedAt === null || variantSales.has(variant.id) || data.during.has(variant.id))
    .map((variant) => {
      const sales = variantSales.get(variant.id) ?? { ...emptyTotals(), web: 0, pos: 0, lastSold: null, discounts: 0 };
      const moves = data.during.get(variant.id) ?? { change: 0, received: 0, adjusted: 0, returned: 0, other: 0 };
      const closing = variant.stockQty - (data.afterEnd.get(variant.id) ?? 0);
      const opening = closing - moves.change;
      const available = Math.max(0, opening) + Math.max(0, moves.received);
      const perDay = sales.units / data.elapsedDays;
      const cost = data.costOf(variant.id);
      const live = variant.product.status === 'active' && variant.archivedAt === null;
      const coverDays = perDay > 0 && variant.stockQty > 0 ? variant.stockQty / perDay : null;
      const reorder = live && perDay > 0 ? Math.max(0, Math.ceil(perDay * COVER_TARGET_DAYS) - Math.max(0, variant.stockQty)) : 0;
      return {
        variantId: variant.id,
        productId: variant.productId,
        product: variant.product.name,
        category: variant.product.category.name,
        status: variant.archivedAt ? 'archived' : variant.product.status,
        sku: variant.sku, color: variant.color, size: variant.size,
        price: rupees(toPaisa(variant.price)),
        unitCost: cost.unitCost === null ? null : rupees(cost.unitCost),
        costSource: cost.source,
        opening, received: moves.received, adjusted: moves.adjusted, returnedToSupplier: moves.returned,
        sold: sales.units, soldWeb: sales.web, soldPos: sales.pos, prUnits: prUnits.get(variant.id) ?? 0,
        closing, stockNow: variant.stockQty,
        netSales: rupees(sales.net), cost: rupees(sales.cost), grossProfit: rupees(sales.profit), margin: ratio(sales.profit, sales.costedNet), discounts: rupees(sales.discounts),
        sellThrough: ratio(sales.units, available),
        perDay,
        coverDays,
        runsOutOn: coverDays === null ? null : addDays(wallClock(data.now).day, Math.floor(coverDays)),
        reorder,
        stockCostValue: cost.unitCost === null ? null : rupees(Math.max(0, variant.stockQty) * cost.unitCost),
        stockRetailValue: rupees(Math.max(0, variant.stockQty) * toPaisa(variant.price)),
        lastSold: sales.lastSold,
        live,
      };
    });

  // Per product and per category, from the variants.
  type Group = { name: string; category: string; status: string; units: number; web: number; pos: number; net: number; cost: number; profit: number; costedNet: number; stockNow: number; received: number; available: number; perDay: number; variants: number; costMissing: number; lastSold: Date | null; productId: string | null };
  const products = new Map<string, Group>();
  const categories = new Map<string, Group>();
  for (const variant of variants) {
    const sales = variantSales.get(variant.variantId);
    for (const [map, key, name] of [[products, variant.productId, variant.product], [categories, variant.category, variant.category]] as const) {
      const group = map.get(key) ?? { name, category: variant.category, status: variant.status === 'archived' ? 'archived' : variant.status, units: 0, web: 0, pos: 0, net: 0, cost: 0, profit: 0, costedNet: 0, stockNow: 0, received: 0, available: 0, perDay: 0, variants: 0, costMissing: 0, lastSold: null, productId: map === products ? key : null };
      group.units += variant.sold; group.web += variant.soldWeb; group.pos += variant.soldPos;
      group.net += sales?.net ?? 0; group.cost += sales?.cost ?? 0; group.profit += sales?.profit ?? 0; group.costedNet += sales?.costedNet ?? 0;
      if (variant.status !== 'archived') { group.stockNow += Math.max(0, variant.stockNow); group.variants += 1; }
      group.received += Math.max(0, variant.received);
      group.available += Math.max(0, variant.opening) + Math.max(0, variant.received);
      group.perDay += variant.perDay;
      if (variant.costSource === 'missing' && (variant.sold > 0 || variant.stockNow > 0)) group.costMissing += 1;
      if (variant.lastSold && (!group.lastSold || variant.lastSold > group.lastSold)) group.lastSold = variant.lastSold;
      map.set(key, group);
    }
  }
  const finishGroup = (group: Group) => ({
    productId: group.productId,
    name: group.name, category: group.category, status: group.status,
    units: group.units, soldWeb: group.web, soldPos: group.pos,
    netSales: rupees(group.net), cost: rupees(group.cost), grossProfit: rupees(group.profit), margin: ratio(group.profit, group.costedNet),
    share: ratio(group.net, all.net),
    stockNow: group.stockNow, received: group.received, variants: group.variants, costMissing: group.costMissing,
    sellThrough: ratio(group.units, group.available),
    coverDays: group.perDay > 0 && group.stockNow > 0 ? group.stockNow / group.perDay : null,
    lastSold: group.lastSold,
  });
  const productRows = [...products.values()].map(finishGroup).sort((a, b) => b.netSales - a.netSales || b.units - a.units || a.name.localeCompare(b.name));
  const categoryRows = [...categories.values()].map(finishGroup).sort((a, b) => b.netSales - a.netSales || a.name.localeCompare(b.name));

  // Cashiers.
  const staff = new Map<string, { tickets: number; units: number; net: number; discounts: number; pr: number; prUnits: number }>();
  for (const row of data.posRows) {
    const entry = staff.get(row.cashier) ?? { tickets: 0, units: 0, net: 0, discounts: 0, pr: 0, prUnits: 0 };
    if (row.prCancelled) continue;
    if (row.pr) { entry.pr += 1; entry.prUnits += row.units; } else { entry.tickets += 1; entry.units += row.units; entry.net += row.total; entry.discounts += row.manualDiscount + row.memberDiscount; }
    staff.set(row.cashier, entry);
  }
  for (const row of data.returnRows.filter((entry) => entry.channel === 'POS' && entry.staff !== 'Website')) {
    const entry = staff.get(row.staff) ?? { tickets: 0, units: 0, net: 0, discounts: 0, pr: 0, prUnits: 0 };
    entry.units += row.newUnits - row.units; entry.net += row.goods - row.credit;
    staff.set(row.staff, entry);
  }
  const staffRows = [...staff.entries()].map(([name, row]) => ({ name, tickets: row.tickets, units: row.units, netSales: rupees(row.net), averageTicket: row.tickets ? rupees(row.net / row.tickets) : 0, discounts: rupees(row.discounts), prTickets: row.pr, prUnits: row.prUnits })).sort((a, b) => b.netSales - a.netSales);

  // Customers who bought (named ones; walk-ins and guests are grouped).
  const customers = new Map<string, { name: string; phone: string; orders: number; units: number; net: number; channels: Set<string>; last: Date }>();
  const buyerKey = (channel: string, customer: string, phone: string) => (customer === 'Walk-in' || customer === 'Guest' ? `${channel}:${customer}` : `${customer}|${phone}`);
  for (const row of webOrders) {
    const key = buyerKey('Website', row.customer, row.phone);
    const entry = customers.get(key) ?? { name: row.customer === 'Guest' ? 'Website guests' : row.customer, phone: row.customer === 'Guest' ? '' : row.phone, orders: 0, units: 0, net: 0, channels: new Set<string>(), last: row.at };
    entry.orders += 1; entry.units += row.units; entry.net += row.net; entry.channels.add('Website'); if (row.at > entry.last) entry.last = row.at;
    customers.set(key, entry);
  }
  for (const row of posTickets) {
    const key = buyerKey('POS', row.customer, row.phone);
    const entry = customers.get(key) ?? { name: row.customer === 'Walk-in' ? 'Walk-in customers' : row.customer, phone: row.phone, orders: 0, units: 0, net: 0, channels: new Set<string>(), last: row.at };
    entry.orders += 1; entry.units += row.units; entry.net += row.total; entry.channels.add('POS'); if (row.at > entry.last) entry.last = row.at;
    customers.set(key, entry);
  }
  for (const row of data.returnRows) {
    const key = buyerKey(row.channel, row.customer, row.phone);
    const entry = customers.get(key) ?? { name: row.customer === 'Walk-in' ? 'Walk-in customers' : row.customer === 'Guest' ? 'Website guests' : row.customer, phone: row.customer === 'Guest' ? '' : row.phone, orders: 0, units: 0, net: 0, channels: new Set<string>(), last: row.at };
    entry.units += row.newUnits - row.units; entry.net += row.goods - row.credit; entry.channels.add(row.channel);
    customers.set(key, entry);
  }
  const customerRows = [...customers.values()].map((row) => ({ name: row.name, phone: row.phone, orders: row.orders, units: row.units, netSales: rupees(row.net), channels: [...row.channels].join(' + '), lastPurchase: row.last })).sort((a, b) => b.netSales - a.netSales);
  // Someone who only returned something in this period did not buy.
  const namedBuyers = customerRows.filter((row) => row.orders > 0 && row.name !== 'Walk-in customers' && row.name !== 'Website guests');

  // Money in, by how it was paid.
  const payments = [
    { label: 'POS cash', amount: rupees(sum(posTickets, (row) => row.cash)) },
    { label: 'POS QR', amount: rupees(sum(posTickets, (row) => row.qr)) },
    { label: 'Website QR (prepaid)', amount: rupees(sum(webOrders.filter((row) => row.paymentMethod !== 'Cash on delivery'), (row) => row.total)) },
    { label: 'Cash on delivery: advance paid', amount: rupees(sum(webOrders.filter((row) => row.paymentMethod === 'Cash on delivery'), (row) => row.advance)) },
    { label: 'Cash on delivery: collected by courier', amount: rupees(sum(webOrders.filter((row) => row.paymentMethod === 'Cash on delivery'), (row) => row.codToCollect)) },
    ...(data.returnRows.length || data.refunds.length ? [
      { label: 'Extra paid for replacements', amount: rupees(sum(data.returnRows.filter((row) => row.balance > 0 && (row.paid || row.byCourier)), (row) => row.balance)) },
      { label: 'Paid back to customers', amount: -rupees(sum(data.refunds, (row) => row.amount)) },
    ] : []),
  ];

  // Where online orders were agreed: the website, or a chat an Admin typed in.
  const sources = new Map<string, { orders: number; units: number; net: number }>();
  for (const row of webOrders) {
    const entry = sources.get(row.source) ?? { orders: 0, units: 0, net: 0 };
    entry.orders += 1; entry.units += row.units; entry.net += row.net;
    sources.set(row.source, entry);
  }
  for (const row of data.returnRows.filter((entry) => entry.source && entry.channel === 'Website')) {
    const entry = sources.get(row.source) ?? { orders: 0, units: 0, net: 0 };
    entry.units += row.newUnits - row.units; entry.net += row.goods - row.credit;
    sources.set(row.source, entry);
  }
  const orderSources = [...sources].map(([source, row]) => ({ source, orders: row.orders, units: row.units, netSales: rupees(row.net) })).sort((a, b) => b.netSales - a.netSales);

  const discounts = {
    offers: rupees(sum(lines, (line) => line.offerDiscount)),
    member: rupees(sum(lines, (line) => line.memberDiscount)),
    manual: rupees(sum(lines, (line) => line.manualDiscount)),
  };
  const giveawayCost = data.giveaways.filter((line) => line.cost !== null);
  const purchases = {
    units: sum(data.purchaseLines, (line) => line.accepted),
    rejected: sum(data.purchaseLines, (line) => line.rejected),
    value: rupees(sum(data.purchaseLines, (line) => line.accepted * (line.landedUnitCost ?? 0))),
    unitsWithoutCost: sum(data.purchaseLines.filter((line) => line.landedUnitCost === null), (line) => line.accepted),
    paidToSuppliers: rupees(sum(data.supplierPayments, (payment) => (payment.kind === 'refund' ? -payment.amount : payment.amount))),
  };
  const liveVariants = variants.filter((variant) => variant.status !== 'archived');
  const stock = {
    units: sum(liveVariants, (variant) => Math.max(0, variant.stockNow)),
    retailValue: rupees(sum(liveVariants, (variant) => variant.stockRetailValue * 100)),
    costValue: rupees(sum(liveVariants, (variant) => (variant.stockCostValue ?? 0) * 100)),
    unitsWithoutCost: sum(liveVariants.filter((variant) => variant.unitCost === null), (variant) => Math.max(0, variant.stockNow)),
  };
  const costMissingSales = sum(lines.filter((line) => line.cost === null), (line) => line.net);

  const attention = {
    runningOut: variants.filter((variant) => variant.live && variant.coverDays !== null && variant.coverDays <= RUNNING_OUT_DAYS).sort((a, b) => (a.coverDays ?? 0) - (b.coverDays ?? 0)),
    soldOut: variants.filter((variant) => variant.live && variant.stockNow <= 0 && variant.sold > 0).sort((a, b) => b.sold - a.sold),
    notSelling: variants.filter((variant) => variant.live && variant.stockNow > 0 && variant.sold <= 0).sort((a, b) => b.stockRetailValue - a.stockRetailValue),
    costMissing: variants.filter((variant) => variant.status !== 'archived' && variant.unitCost === null && (variant.sold > 0 || variant.stockNow > 0)).sort((a, b) => b.netSales - a.netSales || b.stockNow - a.stockNow),
  };

  return {
    period: { from: data.from, to: data.to, days: data.days, elapsedDays: data.elapsedDays },
    summary: {
      ...money(all),
      webSales: rupees(sum(web, (line) => line.net)),
      posSales: rupees(sum(pos, (line) => line.net)),
      webUnits: sum(web, (line) => line.qty),
      posUnits: sum(pos, (line) => line.qty),
      webOrders: webOrders.length,
      posTickets: posTickets.length,
      transactions,
      averageOrder: transactions ? rupees(all.net / transactions) : 0,
      unitsPerTransaction: transactions ? all.units / transactions : 0,
      averagePerDay: rupees(all.net / data.elapsedDays),
      shippingCharged: rupees(sum(webOrders, (row) => row.shipping) + sum(data.returnRows, (row) => row.deliveryCharge)),
      costCoverage: ratio(all.costedNet, all.net),
      salesWithoutCost: rupees(costMissingSales),
      discounts: { ...discounts, total: Math.round((discounts.offers + discounts.member + discounts.manual) * 100) / 100 },
      giveaways: { tickets: data.posRows.filter((row) => row.pr && !row.prCancelled).length, units: sum(data.giveaways, (line) => line.qty), retailValue: rupees(sum(data.giveaways, (line) => line.unitPrice * line.qty)), cost: rupees(sum(giveawayCost, (line) => line.cost ?? 0)), deliveryFee: rupees(sum(data.giveaways, (line) => line.deliveryFee)) },
      purchases,
      stock,
      refunds: { count: data.refunds.length, amount: rupees(sum(data.refunds, (row) => row.amount)) },
      returns: {
        count: data.returnRows.length,
        units: sum(data.returnRows, (row) => row.units),
        value: rupees(sum(data.returnRows, (row) => row.credit)),
        replacements: data.returnRows.filter((row) => row.newUnits > 0).length,
        replacedValue: rupees(sum(data.returnRows, (row) => row.goods)),
        // Courier money the store paid itself. Not taken off the profit.
        courierCost: rupees(sum(data.returnRows, (row) => row.storeDelivery + row.courierRefund)),
      },
      cancelled: { count: data.cancelled.length, value: rupees(sum(data.cancelled, (row) => row.total)) },
      customers: { buyers: namedBuyers.length, newProfiles: data.newCustomers },
      bestDay: daily.reduce<(typeof daily)[number] | null>((best, day) => (day.total > 0 && (!best || day.total > best.total) ? day : best), null),
    },
    daily,
    monthly,
    weekdays: weekdays.map((row, index) => ({ day: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][index]!, netSales: rupees(row.net), transactions: row.transactions })),
    hours: hours.map((row, hour) => ({ hour, netSales: rupees(row.net), transactions: row.transactions })),
    payments,
    orderSources,
    products: productRows,
    categories: categoryRows,
    variants,
    staff: staffRows,
    customers: customerRows,
    attention,
  };
}

export type Report = ReturnType<typeof computeReport>;

/** The same number of days just before, to compare with. */
const lastDayOf = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();
const dayKey = (year: number, month: number, day: number) => `${year}-${String(month).padStart(2, '0')}-${String(Math.min(day, lastDayOf(year, month))).padStart(2, '0')}`;

/**
 * The period to compare with. A whole or part calendar year (from 1 January) is
 * compared with the same dates a year earlier, a whole or part month (from the
 * 1st) with the same dates of the month before; any other period with the same
 * number of days just before it.
 */
export function previousPeriod(from: string, to: string) {
  const [fromYear, fromMonth, fromDay] = from.split('-').map(Number) as [number, number, number];
  const [toYear, toMonth, toDay] = to.split('-').map(Number) as [number, number, number];
  if (fromDay === 1 && fromMonth === 1 && toYear === fromYear && isoDays(from, to) > 31) {
    return { from: dayKey(fromYear - 1, 1, 1), to: dayKey(toYear - 1, toMonth, toDay) };
  }
  if (fromDay === 1 && toYear === fromYear && toMonth === fromMonth) {
    const year = fromMonth === 1 ? fromYear - 1 : fromYear;
    const month = fromMonth === 1 ? 12 : fromMonth - 1;
    const end = toDay === lastDayOf(toYear, toMonth) ? lastDayOf(year, month) : toDay;
    return { from: dayKey(year, month, 1), to: dayKey(year, month, end) };
  }
  const days = isoDays(from, to);
  const previousTo = addDays(from, -1);
  return { from: addDays(previousTo, -(days - 1)), to: previousTo };
}

export async function buildReport(query: ReportQuery, now = new Date()) {
  const data = await gatherPeriod(query.from, query.to, now);
  return { data, report: computeReport(data) };
}

const LIST_LIMIT = 12;
const trimVariant = (variant: Report['variants'][number]) => ({
  variantId: variant.variantId, productId: variant.productId, product: variant.product, category: variant.category, sku: variant.sku, color: variant.color, size: variant.size,
  stockNow: variant.stockNow, sold: variant.sold, perDay: Math.round(variant.perDay * 100) / 100, coverDays: variant.coverDays === null ? null : Math.floor(variant.coverDays), runsOutOn: variant.runsOutOn,
  reorder: variant.reorder, netSales: variant.netSales, stockRetailValue: variant.stockRetailValue,
});

/** What the Reports page shows: the period, the one before it, and short lists. */
export async function reportOverview(query: ReportQuery) {
  const now = new Date();
  const previous = previousPeriod(query.from, query.to);
  const [{ report }, before] = await Promise.all([buildReport(query, now), gatherPeriod(previous.from, previous.to, now).then(computeReport)]);
  const daily = report.period.days <= 92;
  return {
    period: report.period,
    previousPeriod: { ...previous, summary: { netSales: before.summary.netSales, grossProfit: before.summary.grossProfit, margin: before.summary.margin, units: before.summary.units, transactions: before.summary.transactions, averageOrder: before.summary.averageOrder, costCoverage: before.summary.costCoverage } },
    summary: report.summary,
    series: { unit: daily ? 'day' : 'month', points: daily ? report.daily : report.monthly },
    weekdays: report.weekdays,
    payments: report.payments,
    orderSources: report.orderSources,
    products: report.products.filter((row) => row.units > 0).slice(0, 15),
    categories: report.categories.filter((row) => row.units > 0 || row.stockNow > 0),
    staff: report.staff,
    customers: report.customers.slice(0, 10),
    attention: {
      runningOut: { count: report.attention.runningOut.length, items: report.attention.runningOut.slice(0, LIST_LIMIT).map(trimVariant) },
      soldOut: { count: report.attention.soldOut.length, items: report.attention.soldOut.slice(0, LIST_LIMIT).map(trimVariant) },
      notSelling: { count: report.attention.notSelling.length, items: report.attention.notSelling.slice(0, LIST_LIMIT).map(trimVariant) },
      costMissing: { count: report.attention.costMissing.length, items: report.attention.costMissing.slice(0, LIST_LIMIT).map(trimVariant) },
    },
    settings: { coverTargetDays: COVER_TARGET_DAYS, runningOutDays: RUNNING_OUT_DAYS },
  };
}
