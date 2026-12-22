import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';
import { ProductStatus, UserRole } from '@prisma/client';
import { app } from '../../src/app.js';
import { randomUUID } from 'node:crypto';
import { prisma } from '../../src/configs/database.config.js';

let server: Server;
let baseUrl: string;
let cashierCookie: string;
let cashierId: string;
let adminCookie: string;
let customerId: string;
let tee: string;
let hoodie: string;

async function api(path: string, options: { method?: string; body?: unknown; cookie?: string | null } = {}) {
  const cookie = options.cookie === undefined ? cashierCookie : options.cookie;
  const response = await fetch(`${baseUrl}/api/v1${path}`, {
    method: options.method ?? 'GET',
    headers: { Origin: 'http://localhost:5173', ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined, cookie: response.headers.get('set-cookie')?.split(';', 1)[0] };
}

async function signUp(email: string, role: UserRole) {
  const credentials = { email, password: 'StrongPassword123!' };
  const signup = await api('/auth/sign-up/email', { method: 'POST', body: { name: email.split('@')[0], ...credentials }, cookie: null });
  await prisma.user.update({ where: { id: signup.body.user.id }, data: { role, emailVerified: true } });
  return { id: signup.body.user.id as string, cookie: (await api('/auth/sign-in/email', { method: 'POST', body: credentials, cookie: null })).cookie! };
}

async function truncate() {
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "membership_accruals", "customer_membership_years", "email_outbox", "pos_sale_items", "pos_sales", "customer_profiles", "inventory_logs", "product_variants", "products", "categories", "sessions", "accounts", "verifications", "users" RESTART IDENTITY CASCADE');
}

const stock = async (id: string) => (await prisma.productVariant.findUniqueOrThrow({ where: { id } })).stockQty;
const sell = (body: Record<string, unknown>) => api('/pos/sales', { method: 'POST', body: { paymentMethod: 'cash', ...body } });

before(async () => {
  await truncate();
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => { resolve(); }); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server has no TCP address');
  baseUrl = `http://127.0.0.1:${address.port}`;
  const till = await signUp('till@example.com', UserRole.cashier);
  cashierCookie = till.cookie;
  cashierId = till.id;
  adminCookie = (await signUp('owner@example.com', UserRole.admin)).cookie;
  customerId = (await prisma.customerProfile.create({ data: { fullName: 'Asha Rai', normalizedPhone: '9800000001', normalizedEmail: 'walkin@example.com', birthDate: new Date('2000-01-01'), preferredCalendar: 'AD' } })).id;
  const category = await prisma.category.create({ data: { name: 'Tops', slug: 'tops' } });
  const product = await prisma.product.create({
    data: { categoryId: category.id, name: 'Logo Tee', slug: 'logo-tee', description: 'Tee', images: [], status: ProductStatus.active,
      variants: { create: [{ sku: 'TEE-M', size: 'M', color: 'Black', price: '2000.00', stockQty: 20 }, { sku: 'HOOD-M', size: 'M', color: 'Grey', price: '5000.00', stockQty: 5 }] } },
    include: { variants: true },
  });
  tee = product.variants.find((variant) => variant.sku === 'TEE-M')!.id;
  hoodie = product.variants.find((variant) => variant.sku === 'HOOD-M')!.id;
});

after(async () => {
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  await truncate();
  await prisma.$disconnect();
});


const DAY = 86_400_000;
/** A day on the shop's clock, some days ago. */
const daysAgo = (days: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kathmandu', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() - days * DAY));
const past = (body: Record<string, unknown>, path = '/admin/pos-sales/past', cookie = adminCookie) => api(path, { method: 'POST', cookie, body: { date: daysAgo(1), time: '14:30', ...(path.endsWith('preview') ? {} : { requestId: randomUUID(), paymentMethod: 'cash' }), ...body } });
const preview = (body: Record<string, unknown>) => past(body, '/admin/pos-sales/past/preview');
const attach = (id: string, body: unknown, cookie = adminCookie, area = 'admin/pos-sales') => api(`/${area}/${id}/customer`, { method: 'PATCH', cookie, body });

test('a past sale lands on its own day, takes the stock once and is marked as added later', async () => {
  const before = await stock(tee);
  const body = { requestId: randomUUID(), items: [{ variantId: tee, qty: 2 }], expectedTotal: '4000.00', soldById: cashierId, note: 'Forgot to enter' };
  const saved = await past(body);
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  // 14:30 in Nepal is 08:45 UTC.
  assert.equal(saved.body.data.createdAt, `${daysAgo(1)}T08:45:00.000Z`);
  assert.equal(saved.body.data.staffId, cashierId);
  assert.equal(saved.body.data.recordedByName, 'owner');
  assert.ok(saved.body.data.recordedAt);
  assert.equal(await stock(tee), before - 2);
  const again = await past(body);
  assert.equal(again.body.data.id, saved.body.data.id);
  assert.equal(await stock(tee), before - 2);
  assert.equal(await prisma.emailOutbox.count({ where: { kind: 'pos_receipt' } }), 0);
  const report = await api(`/admin/reports?from=${daysAgo(1)}&to=${daysAgo(1)}`, { cookie: adminCookie });
  assert.equal(report.status, 200);
  assert.equal(Number(report.body.data.summary.posSales), 4000);
  const listed = await api('/admin/pos-sales?entry=past', { cookie: adminCookie });
  assert.equal(listed.body.data.length, 1);
});

test('the preview shows the total, saves nothing, and names a sale that looks the same', async () => {
  const before = await stock(tee);
  const sales = await prisma.posSale.count();
  const seen = await preview({ items: [{ variantId: tee, qty: 2 }] });
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  assert.equal(seen.body.data.total, '4000.00');
  assert.equal(seen.body.data.lines[0].stockAfter, before - 2);
  assert.deepEqual(seen.body.data.warnings.map((item: { code: string }) => item.code), ['POSSIBLE_DUPLICATE']);
  assert.equal(await stock(tee), before);
  assert.equal(await prisma.posSale.count(), sales);
  const refused = await past({ items: [{ variantId: tee, qty: 2 }], expectedTotal: '4000.00' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, 'PAST_SALE_NEEDS_CONFIRMATION');
  assert.equal(await stock(tee), before);
  assert.equal((await past({ items: [{ variantId: tee, qty: 2 }], expectedTotal: '4000.00', confirmed: ['POSSIBLE_DUPLICATE'] })).status, 201);
});

test('stock never goes below zero, unless the items were already taken off', async () => {
  const items = [{ variantId: hoodie, qty: 6 }];
  assert.equal((await preview({ items })).body.data.problems[0].code, 'INSUFFICIENT_STOCK');
  const refused = await past({ items, expectedTotal: '30000.00' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, 'INSUFFICIENT_STOCK');
  const recordOnly = await past({ items, expectedTotal: '30000.00', reduceStock: false });
  assert.equal(recordOnly.status, 201, JSON.stringify(recordOnly.body));
  assert.equal(recordOnly.body.data.stockReduced, false);
  assert.equal(await stock(hoodie), 5);
  assert.equal(await prisma.inventoryLog.count({ where: { referenceId: recordOnly.body.data.id } }), 0);
});

test('a hand correction after the sale asks first', async () => {
  await api(`/admin/stock/${hoodie}/adjust`, { method: 'PATCH', cookie: adminCookie, body: { adjustment: -1 } });
  const items = [{ variantId: hoodie, qty: 1 }];
  assert.ok((await preview({ items })).body.data.warnings.some((item: { code: string }) => item.code === 'STOCK_COUNTED_LATER'));
  assert.equal((await past({ items, expectedTotal: '5000.00' })).body.error.code, 'PAST_SALE_NEEDS_CONFIRMATION');
  assert.ok(!(await preview({ items, reduceStock: false })).body.data.warnings.length);
});

test('dates, prices, payment and access are checked', async () => {
  const items = [{ variantId: tee, qty: 1 }];
  assert.equal((await past({ items, date: daysAgo(-1), expectedTotal: '2000.00' })).body.error.code, 'PAST_SALE_IN_FUTURE');
  assert.equal((await past({ items, date: daysAgo(3000), expectedTotal: '2000.00' })).body.error.code, 'PAST_SALE_TOO_OLD');
  assert.equal((await preview({ items, date: daysAgo(60) })).body.data.warnings[0].code, 'OLD_DATE');
  assert.equal((await past({ items, date: '2026-02-31', expectedTotal: '2000.00' })).status, 400);
  assert.equal((await past({ items, expectedTotal: '1999.00' })).body.error.code, 'PRICES_CHANGED');
  assert.equal((await past({ items: [{ ...items[0], price: '0' }], expectedTotal: '0' })).status, 400);
  assert.equal((await past({ items: [{ ...items[0], price: '1800' }], expectedTotal: '1800.00' })).body.error.code, 'PAST_SALE_NOTE_REQUIRED');
  const cheaper = await past({ items: [{ ...items[0], price: '1800' }], expectedTotal: '1800.00', note: 'Sold with a small stain' });
  assert.equal(cheaper.status, 201, JSON.stringify(cheaper.body));
  assert.equal(cheaper.body.data.items[0].originalPrice, '2000.00');
  assert.equal((await past({ items, date: daysAgo(2), expectedTotal: '2000.00', paymentMethod: 'split', split: { cashAmount: '500', qrAmount: '500' } })).body.error.code, 'POS_SPLIT_TOTAL_MISMATCH');
  const split = await past({ items, date: daysAgo(2), expectedTotal: '2000.00', paymentMethod: 'split', split: { cashAmount: '500', qrAmount: '1500' } });
  assert.equal(split.body.data.qrAmount, '1500.00');
  assert.equal((await past({ items, expectedTotal: '2000.00' }, '/admin/pos-sales/past', cashierCookie)).status, 403);
});

test('a customer who gives no details is sold to, and an admin adds them later', async () => {
  const items = [{ variantId: tee, qty: 1 }];
  assert.equal((await sell({ items })).status, 400, 'a till that forgot to ask is still refused');
  assert.equal((await sell({ items, walkIn: true, customerProfileId: customerId })).status, 400);
  assert.equal((await sell({ items, walkIn: true, walkInPhone: '12345' })).status, 422);
  const sale = await sell({ items, walkIn: true, walkInName: 'Blue jacket', walkInPhone: '9811111111' });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  const id = sale.body.data.id as string;
  assert.equal(sale.body.data.customerProfileId, null);
  assert.equal(sale.body.data.walkInPhone, '+9779811111111');
  assert.equal((await api(`/pos/receipts/${id}`)).body.data.customer.name, 'Blue jacket');

  assert.ok((await api('/pos/sales?customer=unknown')).body.data.some((item: { id: string }) => item.id === id));
  assert.ok((await api('/pos/sales?customer=unknown', { cookie: adminCookie })).body.data.some((item: { id: string }) => item.id === id), 'an admin sees every cashier');
  assert.ok(!(await api('/pos/sales', { cookie: adminCookie })).body.data.some((item: { id: string }) => item.id === id));
  assert.equal((await attach(id, { customerProfileId: customerId }, cashierCookie, 'pos/sales')).status, 403);

  const noted = await attach(id, { walkInName: 'Bina', walkInPhone: '' }, adminCookie, 'pos/sales');
  assert.equal(noted.status, 200, JSON.stringify(noted.body));
  const linked = await Promise.all([attach(id, { customerProfileId: customerId }), attach(id, { customerProfileId: customerId })]);
  assert.deepEqual(linked.map((item) => item.status).sort(), [200, 409]);
  const stored = await api(`/admin/pos-sales/${id}`, { cookie: adminCookie });
  assert.equal(stored.body.data.customerProfile.fullName, 'Asha Rai');
  assert.equal(stored.body.data.walkInName, null);
  assert.equal(stored.body.data.total, '2000');
  const year = await prisma.customerMembershipYear.findFirstOrThrow({ where: { customerProfileId: customerId } });
  assert.equal(year.eligibleNetSpend.toFixed(2), '2000.00');
  assert.ok(!(await api('/admin/pos-sales?customer=unknown', { cookie: adminCookie })).body.data.some((item: { id: string }) => item.id === id));
});

test('spend of an old sale counts in the year it happened', async () => {
  const lastYear = `${Number(daysAgo(0).slice(0, 4)) - 1}-06-15`;
  const saved = await past({ items: [{ variantId: tee, qty: 1 }], date: lastYear, customerProfileId: customerId, expectedTotal: '2000.00', confirmed: ['OLD_DATE'] });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const year = await prisma.customerMembershipYear.findFirstOrThrow({ where: { customerProfileId: customerId, year: Number(lastYear.slice(0, 4)) } });
  assert.equal(year.eligibleNetSpend.toFixed(2), '2000.00');
});

test('a PR giveaway keeps its receiver, and offline sales may carry a name', async () => {
  const pr = await sell({ items: [{ variantId: tee, qty: 1 }], manualDiscount: { kind: 'pr', recipient: '@asha', reason: 'Seeding' } });
  assert.equal(pr.status, 201);
  assert.equal((await attach(pr.body.data.id, { customerProfileId: customerId })).status, 422);
  const synced = await api('/pos/sync', { method: 'POST', body: { sales: [{ clientSaleId: randomUUID(), occurredAt: new Date().toISOString(), items: [{ variantId: tee, qty: 1 }], paymentMethod: 'cash', walkInName: 'Ram', walkInPhone: '12345' }] } });
  assert.equal(synced.body.data.results[0].status, 'synced', JSON.stringify(synced.body));
  assert.equal(synced.body.data.results[0].sale.walkInPhone, '12345');
});

test('an admin registers a customer', async () => {
  const created = await api('/admin/customers', { method: 'POST', cookie: adminCookie, body: { fullName: 'Bina Lama', phone: '9822222222', email: 'bina@example.com', dobCalendar: 'AD', dob: { year: 1999, month: 5, day: 2 } } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
});
