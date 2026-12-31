import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';
import ExcelJS from 'exceljs';
import { OrderPaymentStatus, OrderStatus, PaymentStatus, ProductStatus, PurchaseOrderStatus, UserRole, WebPaymentMethod } from '@prisma/client';
import { app } from '../../src/app.js';
import { prisma } from '../../src/configs/database.config.js';
import { localDateParts } from '../../src/shared/calendar/calendar.service.js';

let server: Server;
let baseUrl: string;
let adminCookie: string;
let cashierCookie: string;
const today = (() => { const { year, month, day } = localDateParts(); return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`; })();

async function api(path: string, cookie: string | null = adminCookie) {
  const response = await fetch(`${baseUrl}/api/v1${path}`, { headers: { Origin: 'http://localhost:5174', ...(cookie ? { Cookie: cookie } : {}) } });
  return response;
}

async function signIn(email: string, role: UserRole) {
  const body = { name: email.split('@')[0], email, password: 'StrongPassword123!' };
  const signup = await fetch(`${baseUrl}/api/v1/auth/sign-up/email`, { method: 'POST', headers: { Origin: 'http://localhost:5174', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const user = (await signup.json()).user;
  await prisma.user.update({ where: { id: user.id }, data: { role, emailVerified: true } });
  const login = await fetch(`${baseUrl}/api/v1/auth/sign-in/email`, { method: 'POST', headers: { Origin: 'http://localhost:5174', 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: body.password }) });
  return { id: user.id as string, cookie: login.headers.get('set-cookie')!.split(';', 1)[0]! };
}

const TABLES = ['payments', 'order_items', 'orders', 'pos_sale_items', 'pos_sales', 'goods_receipt_items', 'goods_receipts', 'purchase_order_items', 'purchase_orders', 'suppliers', 'inventory_logs', 'product_variants', 'products', 'categories', 'customer_profiles', 'sessions', 'accounts', 'verifications', 'users'];

before(async () => {
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${TABLES.map((table) => `"${table}"`).join(', ')} RESTART IDENTITY CASCADE`);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => { resolve(); }); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server has no TCP address');
  baseUrl = `http://127.0.0.1:${address.port}`;
  const admin = await signIn('reports-admin@example.com', UserRole.admin);
  adminCookie = admin.cookie;
  cashierCookie = (await signIn('reports-cashier@example.com', UserRole.cashier)).cookie;

  const category = await prisma.category.create({ data: { name: 'T-Shirts', slug: 't-shirts' } });
  const product = await prisma.product.create({
    data: {
      categoryId: category.id, name: 'Report Tee', slug: 'report-tee', description: 'Tee', images: [], status: ProductStatus.active,
      variants: {
        create: [
          { sku: 'RT-BLK-M', size: 'M', color: 'Black', price: '2000.00', costPrice: '800.00', stockQty: 10 },
          { sku: 'RT-BLK-L', size: 'L', color: 'Black', price: '2000.00', stockQty: 0 },
          { sku: 'RT-WHT-M', size: 'M', color: 'White', price: '2000.00', costPrice: '900.00', stockQty: 5 },
        ],
      },
    },
    include: { variants: true },
  });
  const [blackM, blackL, whiteM] = ['RT-BLK-M', 'RT-BLK-L', 'RT-WHT-M'].map((sku) => product.variants.find((variant) => variant.sku === sku)!);
  const item = (variant: NonNullable<typeof blackM>, qty: number, extra: Record<string, unknown> = {}) => ({ variantId: variant.id, productName: 'Report Tee', variantSku: variant.sku, variantSize: variant.size, variantColor: variant.color, qty, price: '2000.00', ...extra });

  // Black L came from the factory: 4 at Rs 1000 plus Rs 400 freight, so Rs 1100 landed each.
  const supplier = await prisma.supplier.create({ data: { name: 'Test Factory' } });
  const order = await prisma.purchaseOrder.create({ data: { poNumber: 'PO-1', supplierId: supplier.id, status: PurchaseOrderStatus.received, orderDate: new Date(), freightCost: '400.00', items: { create: [{ variantId: blackL!.id, orderedQty: 4, unitCost: '1000.00' }] } }, include: { items: true } });
  await prisma.goodsReceipt.create({ data: { receiptNumber: 'GRN-1', purchaseOrderId: order.id, receivedAt: new Date(), items: { create: [{ purchaseOrderItemId: order.items[0]!.id, acceptedQty: 4, rejectedQty: 1 }] } } });
  // Black M was delivered with no cost entered: its typed cost price still counts.
  const unpriced = await prisma.purchaseOrder.create({ data: { poNumber: 'PO-2', supplierId: supplier.id, status: PurchaseOrderStatus.received, orderDate: new Date(), items: { create: [{ variantId: blackM!.id, orderedQty: 3 }] } }, include: { items: true } });
  await prisma.goodsReceipt.create({ data: { receiptNumber: 'GRN-2', purchaseOrderId: unpriced.id, receivedAt: new Date(), items: { create: [{ purchaseOrderItemId: unpriced.items[0]!.id, acceptedQty: 3, rejectedQty: 0 }] } } });

  // POS: two Black M with a Rs 400 till discount, and a White M given away for PR.
  await prisma.posSale.create({ data: { saleNumber: 'POS-1', staffId: admin.id, cashierName: 'Asha', subtotal: '4000.00', manualDiscountKind: 'discount', manualDiscountPercent: '10.00', manualDiscountAmount: '400.00', total: '3600.00', paymentMethod: 'cash', cashAmount: '3600.00', items: { create: [item(blackM!, 2)] } } });
  await prisma.posSale.create({ data: { saleNumber: 'POS-2', staffId: admin.id, cashierName: 'Asha', subtotal: '2000.00', manualDiscountKind: 'pr', manualDiscountPercent: '100.00', manualDiscountAmount: '2000.00', total: '0.00', paymentMethod: 'cash', prRecipient: 'Influencer', items: { create: [item(whiteM!, 1)] } } });

  // Website: one Black L with a Rs 200 member discount and Rs 150 delivery; one paid then cancelled.
  await prisma.order.create({ data: { orderNumber: 'WEB-1', status: OrderStatus.confirmed, subtotal: '2000.00', merchandiseDiscount: '200.00', shippingFee: '150.00', total: '1950.00', paymentMethod: WebPaymentMethod.qr, paymentStatus: OrderPaymentStatus.paid, guestName: 'Sita', items: { create: [item(blackL!, 1, { discountAmount: '200.00' })] }, payments: { create: [{ method: WebPaymentMethod.qr, status: PaymentStatus.success, amount: '1950.00', paidAt: new Date() }] } } });
  await prisma.order.create({ data: { orderNumber: 'WEB-2', status: OrderStatus.cancelled, subtotal: '2000.00', shippingFee: '150.00', total: '2150.00', paymentMethod: WebPaymentMethod.qr, paymentStatus: OrderPaymentStatus.paid, guestName: 'Ram', items: { create: [item(blackM!, 1)] }, payments: { create: [{ method: WebPaymentMethod.qr, status: PaymentStatus.success, amount: '2150.00', paidAt: new Date() }] } } });
});

after(async () => {
  await new Promise<void>((resolve, reject) => { server.close((error) => (error ? reject(error) : resolve())); });
});

test('the report adds up sales, profit, discounts and giveaways', async () => {
  const response = await api(`/admin/reports?from=${today}&to=${today}`);
  assert.equal(response.status, 200);
  const { data } = await response.json();
  const summary = data.summary;
  assert.equal(summary.netSales, 5400, 'Rs 3600 at the till plus Rs 1800 online; the cancelled order is left out');
  assert.equal(summary.posSales, 3600);
  assert.equal(summary.webSales, 1800);
  assert.equal(summary.units, 3);
  assert.equal(summary.transactions, 2);
  assert.equal(summary.averageOrder, 2700);
  assert.equal(summary.cost, 2700, '2 × Rs 800 typed cost plus 1 × Rs 1100 landed cost');
  assert.equal(summary.grossProfit, 2700);
  assert.equal(summary.margin, 0.5);
  assert.equal(summary.costCoverage, 1);
  assert.equal(summary.shippingCharged, 150);
  assert.deepEqual(summary.discounts, { offers: 0, member: 200, manual: 400, total: 600 });
  assert.deepEqual(summary.giveaways, { tickets: 1, units: 1, retailValue: 2000, cost: 900, deliveryFee: 0 });
  assert.equal(summary.purchases.units, 7);
  assert.equal(summary.purchases.rejected, 1);
  assert.equal(summary.purchases.value, 4400);
  assert.equal(summary.purchases.unitsWithoutCost, 3);
  assert.equal(summary.cancelled.count, 1);
  assert.equal(data.payments.find((row: { label: string }) => row.label === 'POS cash').amount, 3600);
  assert.equal(data.payments.find((row: { label: string }) => row.label === 'Website QR (prepaid)').amount, 1950);
  assert.equal(data.series.unit, 'day');
  assert.equal(data.series.points.length, 1);
  assert.equal(data.series.points[0].total, 5400);
  assert.equal(data.previousPeriod.summary.netSales, 0);
  assert.equal(data.products[0].name, 'Report Tee');
  assert.equal(data.products[0].units, 3);
  assert.equal(data.staff[0].name, 'Asha');
  assert.equal(data.staff[0].prTickets, 1);
  assert.deepEqual(data.attention.soldOut.items.map((row: { sku: string }) => row.sku), ['RT-BLK-L'], 'sold online and now at zero');
  assert.deepEqual(data.attention.notSelling.items.map((row: { sku: string }) => row.sku), ['RT-WHT-M'], 'a giveaway is not a sale');
  assert.equal(data.attention.costMissing.count, 0);
});

test('a period with no sales still has every day and no division errors', async () => {
  const response = await api('/admin/reports?from=2020-01-01&to=2020-03-31');
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.equal(data.summary.netSales, 0);
  assert.equal(data.summary.margin, null);
  assert.equal(data.summary.averageOrder, 0);
  assert.equal(data.series.unit, 'day');
  assert.equal(data.series.points.length, 91);
  const long = await (await api('/admin/reports?from=2020-01-01&to=2020-12-31')).json();
  assert.equal(long.data.series.unit, 'month');
  assert.equal(long.data.series.points.length, 12);
});

test('the Excel report has every sheet and the sale lines', async () => {
  const response = await api(`/admin/reports/export?from=${today}&to=${today}`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /spreadsheetml/);
  assert.match(response.headers.get('content-disposition') ?? '', new RegExp(`rogueon-report-${today}\\.xlsx`));
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(await response.arrayBuffer()) as unknown as ArrayBuffer);
  const names = workbook.worksheets.map((sheet) => sheet.name);
  for (const name of ['Summary', 'By day', 'Products', 'Stock and reorder', 'Sales lines', 'Website orders', 'POS sales', 'Factory deliveries', 'PR giveaways', 'Stock log', 'How to read this']) assert.ok(names.includes(name), name);
  const lines = workbook.getWorksheet('Sales lines')!;
  // Intro row, header row, then the 2 sale lines (3 pieces).
  assert.equal(lines.rowCount, 4);
  const header = lines.getRow(2).values as unknown[];
  const netColumn = header.indexOf('Net sale (Rs)');
  const nets = [3, 4].map((row) => Number(lines.getRow(row).getCell(netColumn).value));
  assert.equal(nets.reduce((a, b) => a + b, 0), 5400);
});

test('reports check their dates and are for admins only', async () => {
  assert.equal((await api('/admin/reports?from=2025-02-01&to=2025-01-01')).status, 400);
  assert.equal((await api('/admin/reports?from=2020-01-01&to=2023-12-31')).status, 400, 'more than 1100 days');
  assert.equal((await api('/admin/reports?from=2025-01-01')).status, 400);
  assert.equal((await api(`/admin/reports?from=${today}&to=${today}`, cashierCookie)).status, 403);
  assert.equal((await api(`/admin/reports/export?from=${today}&to=${today}`, null)).status, 401);
});
