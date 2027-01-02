import ExcelJS from 'exceljs';
import { wallClock, type PeriodData } from './report.data.js';
import { COVER_TARGET_DAYS, RUNNING_OUT_DAYS, type Report } from './report.service.js';

/*
 * The Excel report: a summary first, then one sheet per subject. Every sheet is
 * a plain table (frozen header, filters, number formats) so the shop can sort,
 * filter and pivot it, or open it in Google Sheets.
 */

const MONEY = '#,##0.00';
const WHOLE = '#,##0';
const PERCENT = '0.0%';
const DATE_TIME = 'yyyy-mm-dd h:mm AM/PM';
const DATE = 'yyyy-mm-dd';
const INK = 'FF101114';
const SOFT = 'FFF1F1EC';

type Column = { header: string; key: string; width?: number; format?: string; note?: string };
const rupees = (paisa: number) => Math.round(paisa) / 100;
/** An hour of the day on the 12-hour clock: 15 → "3 PM–4 PM". */
const twelve = (hour: number) => `${hour % 12 || 12} ${hour < 12 || hour === 24 ? 'AM' : 'PM'}`;
const hourRange = (hour: number) => `${twelve(hour)}–${twelve(hour + 1)}`;
const local = (date: Date | null | undefined) => (date ? wallClock(date).excel : null);
const reasonLabels: Record<string, string> = {
  web_order: 'Website order', pos_sale: 'POS sale', restock: 'Restock', adjustment: 'Stock count correction', initial_stock: 'Opening stock',
  purchase_receipt: 'Factory delivery', supplier_return: 'Sent back to factory', pr_giveaway: 'PR giveaway',
};
const costLabel = (source: string) => (source === 'purchases' ? 'Factory deliveries (average landed)' : source === 'cost price' ? 'Cost price typed in admin' : 'Missing');

function table(workbook: ExcelJS.Workbook, name: string, columns: Column[], rows: Array<Record<string, unknown>>, intro?: string) {
  const sheet = workbook.addWorksheet(name, { views: [{ state: 'frozen', ySplit: intro ? 2 : 1 }] });
  if (intro) {
    sheet.addRow([intro]);
    sheet.getRow(1).font = { italic: true, color: { argb: 'FF555555' } };
    sheet.mergeCells(1, 1, 1, Math.max(1, columns.length));
  }
  const headerRow = sheet.addRow(columns.map((column) => column.header));
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: INK } };
  headerRow.alignment = { vertical: 'middle', wrapText: true };
  headerRow.height = 30;
  columns.forEach((column, index) => {
    sheet.getColumn(index + 1).width = column.width ?? Math.max(10, Math.min(40, column.header.length + 4));
    if (column.format) sheet.getColumn(index + 1).numFmt = column.format;
    if (column.note) headerRow.getCell(index + 1).note = column.note;
  });
  for (const row of rows) sheet.addRow(columns.map((column) => row[column.key] ?? null));
  if (!rows.length) {
    sheet.addRow(['Nothing in this period.']);
    sheet.getRow(sheet.rowCount).font = { italic: true, color: { argb: 'FF888888' } };
  } else {
    const headerIndex = headerRow.number;
    sheet.autoFilter = { from: { row: headerIndex, column: 1 }, to: { row: headerIndex, column: columns.length } };
  }
  return sheet;
}

export async function reportWorkbook(report: Report, data: PeriodData, previous: Report) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'ROGUEON Admin';
  workbook.created = new Date();
  const s = report.summary;
  const p = previous.summary;
  const label = report.period.from === report.period.to ? report.period.from : `${report.period.from} to ${report.period.to}`;

  // 1. Summary
  const summary = workbook.addWorksheet('Summary', { views: [{ showGridLines: false }] });
  summary.columns = [{ width: 44 }, { width: 20 }, { width: 20 }, { width: 14 }, { width: 70 }];
  summary.addRow(['ROGUEON business report']).font = { bold: true, size: 18 };
  summary.addRow([`Period: ${label} (${report.period.days} day${report.period.days === 1 ? '' : 's'}, Nepal time)`]).font = { color: { argb: 'FF555555' } };
  summary.addRow([`Compared with: ${previous.period.from} to ${previous.period.to}`]).font = { color: { argb: 'FF555555' } };
  summary.addRow([`Made: ${wallClock(new Date()).excel.toISOString().slice(0, 16).replace('T', ' ')}`]).font = { color: { argb: 'FF555555' } };
  summary.addRow([]);
  const section = (title: string) => {
    const row = summary.addRow([title, 'This period', 'Before', 'Change']);
    row.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: INK } };
  };
  const line = (name: string, value: number | null, before: number | null, format: string, note = '') => {
    const change = value !== null && before !== null && before !== 0 ? (value - before) / Math.abs(before) : null;
    const row = summary.addRow([name, value, before, change, note]);
    row.getCell(2).numFmt = format; row.getCell(3).numFmt = format; row.getCell(4).numFmt = '+0.0%;-0.0%;0.0%';
    row.getCell(5).font = { color: { argb: 'FF666666' }, size: 10 };
    row.getCell(5).alignment = { wrapText: true, vertical: 'top' };
  };
  const plain = (name: string, value: number | string | null, format = WHOLE, note = '') => {
    const row = summary.addRow([name, value, null, null, note]);
    row.getCell(2).numFmt = format;
    row.getCell(5).font = { color: { argb: 'FF666666' }, size: 10 };
    row.getCell(5).alignment = { wrapText: true, vertical: 'top' };
  };
  section('Sales');
  line('Net sales (Rs)', s.netSales, p.netSales, MONEY, 'What customers paid for goods, after offers and discounts. Delivery charges and PR giveaways are not included.');
  line('Website sales (Rs)', s.webSales, p.webSales, MONEY, 'Counted on the day the payment was verified. Cancelled orders are left out.');
  line('POS sales (Rs)', s.posSales, p.posSales, MONEY);
  line('Orders and tickets', s.transactions, p.transactions, WHOLE, `${s.webOrders} website orders, ${s.posTickets} POS tickets.`);
  line('Pieces sold', s.units, p.units, WHOLE, `${s.webUnits} on the website, ${s.posUnits} in the shop.`);
  line('Average order (Rs)', s.averageOrder, p.averageOrder, MONEY, 'Net sales divided by orders and tickets.');
  line('Pieces per order', s.unitsPerTransaction, p.unitsPerTransaction, '0.00');
  line('Average sales per day (Rs)', s.averagePerDay, p.averagePerDay, MONEY, `Over ${report.period.elapsedDays} day${report.period.elapsedDays === 1 ? '' : 's'} so far.`);
  plain('Delivery charged to customers (Rs)', s.shippingCharged, MONEY, 'Collected for the courier; not part of net sales.');
  plain('Best day', s.bestDay ? `${s.bestDay.key}: Rs ${s.bestDay.total.toLocaleString('en-IN')}` : 'No sales', '@');
  summary.addRow([]);
  section('Profit');
  line('Cost of goods sold (Rs)', s.cost, p.cost, MONEY, 'What the pieces sold cost the brand, for pieces with a known cost.');
  line('Gross profit (Rs)', s.grossProfit, p.grossProfit, MONEY, 'Net sales minus cost, on sales with a known cost. Rent, salaries and other running costs are not included.');
  line('Gross margin', s.margin, p.margin, PERCENT, 'Gross profit as a share of the sales it was worked out on.');
  line('Sales with a known cost', s.costCoverage, p.costCoverage, PERCENT, s.costCoverage !== null && s.costCoverage < 1 ? `Rs ${s.salesWithoutCost.toLocaleString('en-IN')} of sales had no cost. Record factory deliveries in Purchasing, or type a cost price on each product, to complete the profit.` : 'Every sale had a cost.');
  summary.addRow([]);
  section('Discounts and giveaways');
  line('Offer markdowns (Rs)', s.discounts.offers, p.discounts.offers, MONEY, 'Normal price minus offer price, for pieces sold on offer.');
  line('Member discounts (Rs)', s.discounts.member, p.discounts.member, MONEY);
  line('Manual discounts (Rs)', s.discounts.manual, p.discounts.manual, MONEY, 'Discounts given by hand: at the POS, or by an Admin on a social order.');
  line('PR giveaway pieces', s.giveaways.units, p.giveaways.units, WHOLE, `${s.giveaways.tickets} giveaway tickets, worth Rs ${s.giveaways.retailValue.toLocaleString('en-IN')} at normal price, costing Rs ${s.giveaways.cost.toLocaleString('en-IN')} (known costs).`);
  line('PR delivery fees (Rs)', s.giveaways.deliveryFee, p.giveaways.deliveryFee, MONEY, 'Courier fees the store pays for PR parcels, at the rate quoted when they were made. Not taken off the profit above.');
  summary.addRow([]);
  section('Buying and stock');
  line('Pieces received from the factory', s.purchases.units, p.purchases.units, WHOLE, `${s.purchases.rejected} pieces rejected at delivery.`);
  line('Value received from the factory (Rs)', s.purchases.value, p.purchases.value, MONEY, s.purchases.unitsWithoutCost > 0 ? `Landed cost. Leaves out ${s.purchases.unitsWithoutCost} piece(s) with no factory price entered.` : 'Landed cost: factory price plus freight, duty and other costs.');
  line('Paid to suppliers (Rs)', s.purchases.paidToSuppliers, p.purchases.paidToSuppliers, MONEY, 'Supplier payments recorded in Purchasing, less refunds.');
  plain('Pieces in stock now', s.stock.units, WHOLE, 'Today, not at the end of the period. Live and draft products.');
  plain('Stock value at selling price (Rs)', s.stock.retailValue, MONEY);
  plain('Stock value at cost (Rs)', s.stock.costValue, MONEY, s.stock.unitsWithoutCost ? `${s.stock.unitsWithoutCost} pieces have no cost yet and are not counted here.` : '');
  summary.addRow([]);
  section('Customers and returns');
  line('Named customers who bought', s.customers.buyers, p.customers.buyers, WHOLE, 'Walk-ins and website guests are not counted.');
  line('New customer profiles', s.customers.newProfiles, p.customers.newProfiles, WHOLE);
  line('Cancelled website orders', s.cancelled.count, p.cancelled.count, WHOLE, `Worth Rs ${s.cancelled.value.toLocaleString('en-IN')}.`);
  line('Returns and replacements', s.returns.count, p.returns.count, WHOLE, `${s.returns.units} piece${s.returns.units === 1 ? '' : 's'} given back; ${s.returns.replacements} return${s.returns.replacements === 1 ? '' : 's'} with something sent instead.`);
  line('Value of returned goods (Rs)', s.returns.value, p.returns.value, MONEY, `Already taken off net sales. New goods worth Rs ${s.returns.replacedValue.toLocaleString('en-IN')} were sent instead and are counted in net sales.`);
  line('Courier cost of returns paid by the store (Rs)', s.returns.courierCost, p.returns.courierCost, MONEY, 'Not taken off the profit above.');
  line('Refunds paid back (Rs)', s.refunds.amount, p.refunds.amount, MONEY, `${s.refunds.count} refund${s.refunds.count === 1 ? '' : 's'} completed.`);
  summary.addRow([]);
  section('Needs attention');
  plain('Running out (under ' + RUNNING_OUT_DAYS + ' days of stock)', report.attention.runningOut.length, WHOLE, 'See the Stock and reorder sheet.');
  plain('Sold out but selling', report.attention.soldOut.length, WHOLE);
  plain('In stock but not one sold', report.attention.notSelling.length, WHOLE);
  plain('Variants without a cost', report.attention.costMissing.length, WHOLE);
  summary.eachRow((row) => { row.alignment = { ...row.alignment, vertical: 'top' }; });

  // 2. Days and months
  const timeColumns: Column[] = [
    { header: 'Website sales (Rs)', key: 'web', format: MONEY, width: 16 }, { header: 'POS sales (Rs)', key: 'pos', format: MONEY, width: 16 },
    { header: 'Net sales (Rs)', key: 'total', format: MONEY, width: 16 }, { header: 'Gross profit (Rs)', key: 'profit', format: MONEY, width: 16, note: 'On sales with a known cost' },
    { header: 'Orders and tickets', key: 'transactions', format: WHOLE, width: 12 }, { header: 'Pieces sold', key: 'units', format: WHOLE, width: 12 },
  ];
  table(workbook, 'By day', [{ header: 'Date', key: 'key', width: 12 }, { header: 'Day', key: 'weekday', width: 8 }, ...timeColumns], report.daily.map((row) => ({ ...row, weekday: new Date(`${row.key}T00:00:00Z`).toUTCString().slice(0, 3) })));
  table(workbook, 'By month', [{ header: 'Month', key: 'key', width: 10 }, ...timeColumns], report.monthly);
  table(workbook, 'Weekdays and hours', [{ header: 'Weekday or hour', key: 'name', width: 16 }, { header: 'Net sales (Rs)', key: 'netSales', format: MONEY, width: 16 }, { header: 'Orders and tickets', key: 'transactions', format: WHOLE, width: 14 }],
    [...report.weekdays.map((row) => ({ name: row.day, netSales: row.netSales, transactions: row.transactions })), ...report.hours.filter((row) => row.transactions > 0).map((row) => ({ name: hourRange(row.hour), netSales: row.netSales, transactions: row.transactions }))],
    'Which days and hours sell most. Hours with no sales are left out.');

  // 3. Products, categories, variants
  const groupColumns: Column[] = [
    { header: 'Pieces sold', key: 'units', format: WHOLE, width: 11 }, { header: 'Website', key: 'soldWeb', format: WHOLE, width: 10 }, { header: 'POS', key: 'soldPos', format: WHOLE, width: 9 },
    { header: 'Net sales (Rs)', key: 'netSales', format: MONEY, width: 15 }, { header: 'Share of sales', key: 'share', format: PERCENT, width: 11 },
    { header: 'Cost (Rs)', key: 'cost', format: MONEY, width: 14 }, { header: 'Gross profit (Rs)', key: 'grossProfit', format: MONEY, width: 15 }, { header: 'Margin', key: 'margin', format: PERCENT, width: 10 },
    { header: 'Received in period', key: 'received', format: WHOLE, width: 11 }, { header: 'Stock now', key: 'stockNow', format: WHOLE, width: 10 },
    { header: 'Sell-through', key: 'sellThrough', format: PERCENT, width: 11, note: 'Pieces sold divided by pieces available (stock at the start plus pieces received).' },
    { header: 'Days of stock left', key: 'coverDays', format: WHOLE, width: 11, note: 'Stock now divided by pieces sold per day in this period.' },
    { header: 'Variants without cost', key: 'costMissing', format: WHOLE, width: 11 }, { header: 'Last sold', key: 'lastSold', format: DATE_TIME, width: 16 },
  ];
  table(workbook, 'Products', [{ header: 'Product', key: 'name', width: 30 }, { header: 'Category', key: 'category', width: 14 }, { header: 'Status', key: 'status', width: 10 }, ...groupColumns], report.products.map((row) => ({ ...row, lastSold: local(row.lastSold) })), 'Every product with sales, stock or stock movement in the period, best sellers first.');
  table(workbook, 'Categories', [{ header: 'Category', key: 'name', width: 20 }, { header: 'Variants', key: 'variants', format: WHOLE, width: 10 }, ...groupColumns], report.categories.map((row) => ({ ...row, lastSold: local(row.lastSold) })));
  table(workbook, 'Stock and reorder', [
    { header: 'Product', key: 'product', width: 28 }, { header: 'Category', key: 'category', width: 14 }, { header: 'Colour', key: 'color', width: 12 }, { header: 'Size', key: 'size', width: 9 }, { header: 'SKU', key: 'sku', width: 24 }, { header: 'Status', key: 'status', width: 10 },
    { header: 'Price (Rs)', key: 'price', format: MONEY, width: 12 }, { header: 'Unit cost (Rs)', key: 'unitCost', format: MONEY, width: 12 }, { header: 'Cost from', key: 'costSource', width: 22 },
    { header: 'Stock at start', key: 'opening', format: WHOLE, width: 10 }, { header: 'Received', key: 'received', format: WHOLE, width: 10 }, { header: 'Sold', key: 'sold', format: WHOLE, width: 8 }, { header: 'PR giveaway', key: 'prUnits', format: WHOLE, width: 9 },
    { header: 'Corrections', key: 'adjusted', format: WHOLE, width: 11 }, { header: 'Sent back', key: 'returnedToSupplier', format: WHOLE, width: 9 }, { header: 'Stock at end', key: 'closing', format: WHOLE, width: 10 }, { header: 'Stock now', key: 'stockNow', format: WHOLE, width: 10 },
    { header: 'Net sales (Rs)', key: 'netSales', format: MONEY, width: 13 }, { header: 'Gross profit (Rs)', key: 'grossProfit', format: MONEY, width: 13 }, { header: 'Margin', key: 'margin', format: PERCENT, width: 9 },
    { header: 'Sell-through', key: 'sellThrough', format: PERCENT, width: 10 }, { header: 'Sold per day', key: 'perDay', format: '0.00', width: 10 },
    { header: 'Days of stock left', key: 'coverDays', format: WHOLE, width: 11 }, { header: 'Runs out around', key: 'runsOutOn', width: 13 },
    { header: `Order to last ${COVER_TARGET_DAYS} days`, key: 'reorder', format: WHOLE, width: 12, note: `At this period's pace, how many more pieces cover the next ${COVER_TARGET_DAYS} days. Live products only.` },
    { header: 'Stock value at cost (Rs)', key: 'stockCostValue', format: MONEY, width: 14 }, { header: 'Stock value at price (Rs)', key: 'stockRetailValue', format: MONEY, width: 14 },
    { header: 'Advice', key: 'advice', width: 30 },
  ], [...report.variants].sort((a, b) => a.product.localeCompare(b.product) || a.color.localeCompare(b.color) || a.size.localeCompare(b.size)).map((row) => ({
    ...row,
    costSource: costLabel(row.costSource),
    coverDays: row.coverDays === null ? null : Math.floor(row.coverDays),
    advice: !row.live ? '' : row.stockNow <= 0 && row.sold > 0 ? 'Sold out: restock' : row.coverDays !== null && row.coverDays <= RUNNING_OUT_DAYS ? 'Running out: reorder soon' : row.stockNow > 0 && row.sold === 0 ? 'Not selling: promote or discount' : row.unitCost === null ? 'Add a cost price' : '',
  })), 'One line per colour and size. "Stock at start/end" is worked back from the stock log; "Stock now" is today.');

  // 4. Every sale line, orders and tickets
  table(workbook, 'Sales lines', [
    { header: 'Date and time', key: 'at', format: DATE_TIME, width: 16 }, { header: 'Channel', key: 'channel', width: 9 }, { header: 'Order / ticket', key: 'reference', width: 16 },
    { header: 'Product', key: 'productName', width: 26 }, { header: 'Category', key: 'category', width: 13 }, { header: 'Colour', key: 'color', width: 11 }, { header: 'Size', key: 'size', width: 8 }, { header: 'SKU', key: 'sku', width: 22 },
    { header: 'Pieces', key: 'qty', format: WHOLE, width: 8 }, { header: 'Unit price (Rs)', key: 'unitPrice', format: MONEY, width: 12 },
    { header: 'Offer markdown (Rs)', key: 'offerDiscount', format: MONEY, width: 12 }, { header: 'Member discount (Rs)', key: 'memberDiscount', format: MONEY, width: 12 }, { header: 'Manual discount (Rs)', key: 'manualDiscount', format: MONEY, width: 12 },
    { header: 'Net sale (Rs)', key: 'net', format: MONEY, width: 12 }, { header: 'Cost (Rs)', key: 'cost', format: MONEY, width: 12 }, { header: 'Gross profit (Rs)', key: 'profit', format: MONEY, width: 12 }, { header: 'Cost from', key: 'costSource', width: 22 },
    { header: 'Customer', key: 'customer', width: 20 }, { header: 'Cashier', key: 'staff', width: 14 }, { header: 'Paid by', key: 'paymentMethod', width: 16 },
  ], data.lines.map((row) => ({ ...row, at: local(row.at), unitPrice: rupees(row.unitPrice), offerDiscount: rupees(row.offerDiscount), memberDiscount: rupees(row.memberDiscount), manualDiscount: rupees(row.manualDiscount), net: rupees(row.net), cost: row.cost === null ? null : rupees(row.cost), profit: row.profit === null ? null : rupees(row.profit), costSource: costLabel(row.costSource) })),
  'Every piece sold, website and POS. Pivot this sheet for any other view.');
  table(workbook, 'Website orders', [
    { header: 'Paid on', key: 'at', format: DATE_TIME, width: 16 }, { header: 'Order', key: 'orderNumber', width: 16 }, { header: 'Ordered on', key: 'source', width: 12 }, { header: 'Username', key: 'handle', width: 16 }, { header: 'Status now', key: 'status', width: 11 }, { header: 'Customer', key: 'customer', width: 20 }, { header: 'Phone', key: 'phone', width: 14 }, { header: 'City', key: 'city', width: 12 },
    { header: 'Payment', key: 'paymentMethod', width: 16 }, { header: 'Lines', key: 'items', format: WHOLE, width: 7 }, { header: 'Pieces', key: 'units', format: WHOLE, width: 8 },
    { header: 'Goods (Rs)', key: 'merchandise', format: MONEY, width: 12 }, { header: 'Member discount (Rs)', key: 'memberDiscount', format: MONEY, width: 12 }, { header: 'Manual discount (Rs)', key: 'manualDiscount', format: MONEY, width: 12 }, { header: 'Discount reason', key: 'manualReason', width: 18 }, { header: 'Net goods (Rs)', key: 'net', format: MONEY, width: 12 },
    { header: 'Delivery (Rs)', key: 'shipping', format: MONEY, width: 11 }, { header: 'Order total (Rs)', key: 'total', format: MONEY, width: 12 }, { header: 'Advance paid (Rs)', key: 'advance', format: MONEY, width: 12 }, { header: 'COD to collect (Rs)', key: 'codToCollect', format: MONEY, width: 12 },
  ], data.webOrderRows.map((row) => ({ ...row, at: local(row.at), merchandise: rupees(row.merchandise), memberDiscount: rupees(row.memberDiscount), manualDiscount: rupees(row.manualDiscount), net: rupees(row.net), shipping: rupees(row.shipping), total: rupees(row.total), advance: rupees(row.advance), codToCollect: rupees(row.codToCollect) })),
  'Website orders, and orders agreed in chat or by phone, whose payment was verified in the period. Orders cancelled since are listed with status "cancelled" and left out of sales.');
  table(workbook, 'POS sales', [
    { header: 'Date and time', key: 'at', format: DATE_TIME, width: 16 }, { header: 'Ticket', key: 'saleNumber', width: 16 }, { header: 'Cashier', key: 'cashier', width: 14 }, { header: 'Customer', key: 'customer', width: 18 }, { header: 'Phone', key: 'phone', width: 14 },
    { header: 'Paid by', key: 'paymentMethod', width: 12 }, { header: 'Pieces', key: 'units', format: WHOLE, width: 8 }, { header: 'Subtotal (Rs)', key: 'subtotal', format: MONEY, width: 12 },
    { header: 'Member discount (Rs)', key: 'memberDiscount', format: MONEY, width: 12 }, { header: 'Manual discount (Rs)', key: 'manualDiscount', format: MONEY, width: 12 }, { header: 'Discount reason', key: 'manualReason', width: 18 },
    { header: 'Total (Rs)', key: 'total', format: MONEY, width: 12 }, { header: 'Cash (Rs)', key: 'cash', format: MONEY, width: 11 }, { header: 'QR (Rs)', key: 'qr', format: MONEY, width: 11 },
    { header: 'PR giveaway', key: 'pr', width: 9 }, { header: 'PR given to', key: 'prRecipient', width: 16 }, { header: 'Needs review', key: 'needsReview', width: 9 },
  ], data.posRows.map((row) => ({ ...row, at: local(row.at), subtotal: rupees(row.subtotal), memberDiscount: rupees(row.memberDiscount), manualDiscount: rupees(row.manualDiscount), total: rupees(row.total), cash: rupees(row.cash), qr: rupees(row.qr), pr: row.prCancelled ? 'Cancelled' : row.pr ? 'Yes' : '', needsReview: row.needsReview ? 'Yes' : '' })));
  table(workbook, 'Payments', [{ header: 'How it was paid', key: 'label', width: 36 }, { header: 'Amount (Rs)', key: 'amount', format: MONEY, width: 16 }], report.payments, 'Money in by payment type. Website amounts include delivery charges.');

  // 5. People
  table(workbook, 'Staff', [
    { header: 'Cashier', key: 'name', width: 20 }, { header: 'Tickets', key: 'tickets', format: WHOLE, width: 9 }, { header: 'Pieces', key: 'units', format: WHOLE, width: 9 },
    { header: 'Net sales (Rs)', key: 'netSales', format: MONEY, width: 14 }, { header: 'Average ticket (Rs)', key: 'averageTicket', format: MONEY, width: 14 }, { header: 'Discounts given (Rs)', key: 'discounts', format: MONEY, width: 14 },
    { header: 'PR tickets', key: 'prTickets', format: WHOLE, width: 9 }, { header: 'PR pieces', key: 'prUnits', format: WHOLE, width: 9 },
  ], report.staff);
  table(workbook, 'Customers', [
    { header: 'Customer', key: 'name', width: 24 }, { header: 'Phone', key: 'phone', width: 14 }, { header: 'Orders and tickets', key: 'orders', format: WHOLE, width: 11 }, { header: 'Pieces', key: 'units', format: WHOLE, width: 9 },
    { header: 'Net sales (Rs)', key: 'netSales', format: MONEY, width: 14 }, { header: 'Bought on', key: 'channels', width: 14 }, { header: 'Last purchase', key: 'lastPurchase', format: DATE_TIME, width: 16 },
  ], report.customers.map((row) => ({ ...row, lastPurchase: local(row.lastPurchase) })), 'Best customers first. Walk-ins and website guests are one line each.');

  // 6. Buying, giveaways and the stock log
  table(workbook, 'Factory deliveries', [
    { header: 'Received', key: 'at', format: DATE_TIME, width: 16 }, { header: 'Delivery note', key: 'receiptNumber', width: 14 }, { header: 'Purchase order', key: 'poNumber', width: 14 }, { header: 'Supplier', key: 'supplier', width: 18 },
    { header: 'Product', key: 'product', width: 26 }, { header: 'Colour', key: 'color', width: 11 }, { header: 'Size', key: 'size', width: 8 }, { header: 'SKU', key: 'sku', width: 22 },
    { header: 'Accepted', key: 'accepted', format: WHOLE, width: 9 }, { header: 'Rejected', key: 'rejected', format: WHOLE, width: 9 }, { header: 'Reject reason', key: 'rejectReason', width: 16 },
    { header: 'Factory price (Rs)', key: 'unitCost', format: MONEY, width: 12 }, { header: 'Landed cost (Rs)', key: 'landedUnitCost', format: MONEY, width: 12, note: 'Factory price plus a share of freight, duty and other costs' }, { header: 'Value (Rs)', key: 'value', format: MONEY, width: 13 },
  ], data.purchaseLines.map((row) => { const variant = data.variantById.get(row.variantId); return { ...row, at: local(row.at), product: variant?.product.name ?? '', color: variant?.color ?? '', size: variant?.size ?? '', sku: variant?.sku ?? '', unitCost: row.unitCost === null ? null : rupees(row.unitCost), landedUnitCost: row.landedUnitCost === null ? null : rupees(row.landedUnitCost), value: row.landedUnitCost === null ? null : rupees(row.accepted * row.landedUnitCost) }; }));
  table(workbook, 'Supplier payments', [
    { header: 'Paid on', key: 'at', format: DATE, width: 12 }, { header: 'Supplier', key: 'supplier', width: 20 }, { header: 'Purchase order', key: 'poNumber', width: 14 }, { header: 'Type', key: 'kind', width: 10 },
    { header: 'Method', key: 'method', width: 14 }, { header: 'Amount (Rs)', key: 'amount', format: MONEY, width: 14 }, { header: 'Reference', key: 'reference', width: 16 }, { header: 'Notes', key: 'notes', width: 30 },
  ], data.supplierPayments.map((row) => ({ ...row, at: local(row.at), amount: rupees(row.amount) })));
  table(workbook, 'PR giveaways', [
    { header: 'Date and time', key: 'at', format: DATE_TIME, width: 16 }, { header: 'Ticket', key: 'reference', width: 16 }, { header: 'Given to', key: 'recipient', width: 18 }, { header: 'Reason', key: 'reason', width: 20 },
    { header: 'Product', key: 'productName', width: 26 }, { header: 'Colour', key: 'color', width: 11 }, { header: 'Size', key: 'size', width: 8 }, { header: 'Pieces', key: 'qty', format: WHOLE, width: 8 },
    { header: 'Normal price (Rs)', key: 'value', format: MONEY, width: 12 }, { header: 'Cost (Rs)', key: 'cost', format: MONEY, width: 12 }, { header: 'Cashier', key: 'staff', width: 14 },
    { header: 'How it was sent', key: 'sentBy', width: 28 }, { header: 'Delivery fee (Rs)', key: 'deliveryFee', format: MONEY, width: 12 },
  ], data.giveaways.map((row) => ({ ...row, at: local(row.at), value: rupees(row.unitPrice * row.qty), cost: row.cost === null ? null : rupees(row.cost), deliveryFee: row.deliveryFee ? rupees(row.deliveryFee) : null })));
  table(workbook, 'Stock log', [
    { header: 'Date and time', key: 'at', format: DATE_TIME, width: 16 }, { header: 'Product', key: 'product', width: 26 }, { header: 'Colour', key: 'color', width: 11 }, { header: 'Size', key: 'size', width: 8 }, { header: 'SKU', key: 'sku', width: 22 },
    { header: 'Change', key: 'changeQty', format: '+#,##0;-#,##0;0', width: 9 }, { header: 'Why', key: 'reason', width: 22 }, { header: 'Where', key: 'source', width: 10 }, { header: 'Reference', key: 'referenceId', width: 28 },
  ], data.logs.map((log) => { const variant = data.variantById.get(log.variantId); return { at: local(log.createdAt), product: variant?.product.name ?? '', color: variant?.color ?? '', size: variant?.size ?? '', sku: variant?.sku ?? '', changeQty: log.changeQty, reason: log.reason === 'web_order' && log.source === 'admin' ? 'Social order' : reasonLabels[log.reason] ?? log.reason, source: log.source, referenceId: log.referenceId }; }), 'Every stock change in the period.');
  table(workbook, 'Returns and replacements', [
    { header: 'Recorded', key: 'at', format: DATE_TIME, width: 16 }, { header: 'Return', key: 'returnNumber', width: 24 }, { header: 'Order / ticket', key: 'reference', width: 24 }, { header: 'Bought on', key: 'channel', width: 10 }, { header: 'Customer', key: 'customer', width: 20 }, { header: 'Phone', key: 'phone', width: 14 },
    { header: 'Reason', key: 'reason', width: 14 }, { header: 'Whose mistake', key: 'fault', width: 10 }, { header: 'Pieces back', key: 'units', format: WHOLE, width: 8 }, { header: 'Returned value (Rs)', key: 'credit', format: MONEY, width: 13 },
    { header: 'New pieces', key: 'newUnits', format: WHOLE, width: 8 }, { header: 'New goods (Rs)', key: 'goods', format: MONEY, width: 13 }, { header: 'Replacement order', key: 'replacement', width: 24 },
    { header: 'Delivery paid by customer (Rs)', key: 'deliveryCharge', format: MONEY, width: 14 }, { header: 'Delivery paid by store (Rs)', key: 'storeDelivery', format: MONEY, width: 14 }, { header: 'Courier money given back (Rs)', key: 'courierRefund', format: MONEY, width: 14 },
    { header: 'Customer pays (+) or gets back (-) (Rs)', key: 'balance', format: MONEY, width: 16 }, { header: 'Money', key: 'money', width: 18 }, { header: 'Recorded by', key: 'recordedBy', width: 14 },
  ], data.returnRows.map((row) => ({ ...row, at: local(row.at), credit: rupees(row.credit), goods: rupees(row.goods), deliveryCharge: rupees(row.deliveryCharge), storeDelivery: rupees(row.storeDelivery), courierRefund: rupees(row.courierRefund), balance: rupees(row.balance), money: row.balance === 0 ? '' : row.paid ? 'Settled' : row.byCourier ? 'Courier collects' : 'Still open' })),
  'Every return recorded in the period. Cancelled returns are left out.');
  table(workbook, 'Cancellations and refunds', [
    { header: 'Type', key: 'type', width: 12 }, { header: 'Date', key: 'at', format: DATE_TIME, width: 16 }, { header: 'Order', key: 'orderNumber', width: 16 }, { header: 'Customer', key: 'customer', width: 20 },
    { header: 'Order total (Rs)', key: 'total', format: MONEY, width: 13 }, { header: 'Refund (Rs)', key: 'amount', format: MONEY, width: 13 }, { header: 'Paid before cancelling', key: 'paid', width: 12 }, { header: 'Refund status', key: 'refundStatus', width: 12 }, { header: 'Reason or reference', key: 'reason', width: 30 },
  ], [
    ...data.cancelled.map((row) => ({ type: 'Cancelled', at: local(row.at), orderNumber: row.orderNumber, customer: row.customer, total: rupees(row.total), amount: row.refundAmount ? rupees(row.refundAmount) : null, paid: row.paid ? 'Yes' : 'No', refundStatus: row.refundStatus, reason: '' })),
    ...data.refunds.map((row) => ({ type: 'Refund paid', at: local(row.at), orderNumber: row.orderNumber, customer: '', total: rupees(row.orderTotal), amount: rupees(row.amount), paid: 'Yes', refundStatus: 'completed', reason: [row.reason, row.reference].filter(Boolean).join(' · ') })),
  ], 'Website orders cancelled in the period (by order date) and refunds completed in the period.');

  // 7. How the numbers are worked out
  const notes = workbook.addWorksheet('How to read this', { views: [{ showGridLines: false }] });
  notes.getColumn(1).width = 110;
  [
    'How the numbers are worked out',
    '',
    '• Dates and times are Nepal time. A day runs from midnight to midnight.',
    '• A website order counts on the day its payment was verified (when stock left the shelf). A POS sale counts when it was rung up.',
    '• Net sales are what customers paid for goods after offers, member discounts and discounts given by hand. Delivery charges are not included.',
    '• Cancelled website orders are not counted as sales. PR giveaways are not sales: they are listed on their own sheet with their cost.',
    '• A return counts on the day it is recorded: the returned goods come off net sales and the goods sent instead are added. The original sale stays as it was.',
    '• Cost of a piece: the average landed cost of the factory deliveries recorded in Purchasing (factory price plus freight, duty and other costs).',
    '  If a variant has no delivery recorded, the cost price typed on the product page is used. If neither exists, the cost is "missing" and the',
    '  sale is left out of the profit, so the profit is never guessed. The Summary sheet shows how much of the sales had a known cost.',
    '• Gross profit = net sales − cost of goods sold. Running costs (rent, salaries, ads, packaging, courier) are not included.',
    '• Sell-through = pieces sold ÷ pieces available (stock at the start + pieces received). Higher means stock is moving.',
    `• Days of stock left = stock now ÷ pieces sold per day in this period. Under ${RUNNING_OUT_DAYS} days counts as running out.`,
    `• "Order to last ${COVER_TARGET_DAYS} days" = pieces needed so that, at this period's pace, stock lasts ${COVER_TARGET_DAYS} days. A guide, not a rule: check the season and trends.`,
    '• Stock at the start and end of the period are worked back from today\'s stock and the stock log.',
  ].forEach((text, index) => { const row = notes.addRow([text]); if (index === 0) row.font = { bold: true, size: 14 }; });

  // Sheet tabs: summary first, a soft tint on the detail sheets.
  workbook.worksheets.forEach((sheet, index) => { if (index > 0) sheet.properties.tabColor = { argb: SOFT }; });
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
