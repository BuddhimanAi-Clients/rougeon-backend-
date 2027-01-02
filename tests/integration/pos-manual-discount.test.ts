import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';
import { ProductStatus, UserRole } from '@prisma/client';
import { app } from '../../src/app.js';
import { prisma } from '../../src/configs/database.config.js';

let server: Server;
let baseUrl: string;
let cashierCookie: string;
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
  cashierCookie = (await signUp('till@example.com', UserRole.cashier)).cookie;
  adminCookie = (await signUp('owner@example.com', UserRole.admin)).cookie;
  customerId = (await prisma.customerProfile.create({ data: { fullName: 'Walk In', normalizedPhone: '9800000001', normalizedEmail: 'walkin@example.com', birthDate: new Date('2000-01-01'), preferredCalendar: 'AD' } })).id;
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

test('a cashier gives a manual discount by percentage or amount, with a reason', async () => {
  const percent = await sell({ customerProfileId: customerId, items: [{ variantId: tee, qty: 2 }], manualDiscount: { kind: 'discount', percent: '15', reason: 'Loyal regular' } });
  assert.equal(percent.status, 201, JSON.stringify(percent.body));
  assert.equal(percent.body.data.subtotal, '4000.00');
  assert.equal(percent.body.data.manualDiscountAmount, '600.00');
  assert.equal(percent.body.data.manualDiscountKind, 'discount');
  assert.equal(percent.body.data.total, '3400.00');
  assert.equal(percent.body.data.cashAmount, '3400.00');
  assert.equal(await stock(tee), 18);
  const log = await prisma.inventoryLog.findFirstOrThrow({ where: { referenceId: percent.body.data.id } });
  assert.equal(log.reason, 'pos_sale');

  const amount = await sell({ customerProfileId: customerId, items: [{ variantId: tee, qty: 1 }], manualDiscount: { kind: 'discount', amount: '250', reason: 'Small stain' } });
  assert.equal(amount.status, 201);
  assert.equal(amount.body.data.total, '1750.00');
  assert.equal(amount.body.data.manualDiscountPercent, '12.50');

  const tooMuch = await sell({ customerProfileId: customerId, items: [{ variantId: tee, qty: 1 }], manualDiscount: { kind: 'discount', amount: '2500', reason: 'Too much' } });
  assert.equal(tooMuch.status, 422);
  assert.equal(tooMuch.body.error.code, 'POS_DISCOUNT_TOO_LARGE');
  for (const manualDiscount of [
    { kind: 'discount', reason: 'Neither given' },
    { kind: 'discount', percent: '10', amount: '100', reason: 'Both given' },
    { kind: 'discount', percent: '120', reason: 'Over 100' },
    { kind: 'discount', percent: '10', reason: 'x' },
  ]) assert.equal((await sell({ customerProfileId: customerId, items: [{ variantId: tee, qty: 1 }], manualDiscount })).status, 400, JSON.stringify(manualDiscount));
  assert.equal(await stock(tee), 17, 'refused sales leave stock alone');
});

test('a PR giveaway is free, needs a recipient, takes stock out as PR and earns no membership', async () => {
  assert.equal((await sell({ items: [{ variantId: tee, qty: 1 }] })).status, 400, 'a normal sale still needs a customer');
  assert.equal((await sell({ items: [{ variantId: hoodie, qty: 1 }], manualDiscount: { kind: 'pr', reason: 'Seeding' } })).status, 400, 'recipient required');
  assert.equal((await sell({ items: [{ variantId: hoodie, qty: 1 }], manualDiscount: { kind: 'pr', percent: '50', recipient: 'Someone', reason: 'Seeding' } })).status, 400);
  assert.equal((await sell({ paymentMethod: 'split', split: { cashAmount: '1', qrAmount: '1' }, items: [{ variantId: hoodie, qty: 1 }], manualDiscount: { kind: 'pr', recipient: 'Someone', reason: 'Seeding' } })).status, 400);

  const pr = await sell({ paymentMethod: 'qr', items: [{ variantId: hoodie, qty: 2 }, { variantId: tee, qty: 1 }], manualDiscount: { kind: 'pr', recipient: '@everest.styles', reason: 'Instagram seeding, winter drop' } });
  assert.equal(pr.status, 201, JSON.stringify(pr.body));
  assert.equal(pr.body.data.subtotal, '12000.00');
  assert.equal(pr.body.data.total, '0.00');
  assert.equal(pr.body.data.manualDiscountAmount, '12000.00');
  assert.equal(pr.body.data.manualDiscountPercent, '100.00');
  assert.equal(pr.body.data.prRecipient, '@everest.styles');
  assert.equal(pr.body.data.paymentMethod, 'cash');
  assert.equal(pr.body.data.qrAmount, '0.00');
  assert.equal(await stock(hoodie), 3);
  const logs = await prisma.inventoryLog.findMany({ where: { referenceId: pr.body.data.id } });
  assert.deepEqual(logs.map((row) => row.reason), ['pr_giveaway', 'pr_giveaway']);

  const toMember = await sell({ customerProfileId: customerId, items: [{ variantId: tee, qty: 1 }], manualDiscount: { kind: 'pr', recipient: 'Walk In', reason: 'Birthday gift' } });
  assert.equal(toMember.status, 201);
  assert.equal(await prisma.membershipAccrual.count({ where: { posSaleId: toMember.body.data.id } }), 0, 'gifts do not count towards membership');
  assert.equal(await prisma.membershipAccrual.count({ where: { posSaleId: { not: null } } }), 2, 'the two paid sales did');
  assert.equal(await prisma.emailOutbox.count({ where: { deduplicationKey: `pos-receipt:${toMember.body.data.id}` } }), 0, 'no receipt email for a gift');

  const receipt = await api(`/pos/receipts/${pr.body.data.id}`);
  assert.equal(receipt.status, 200);
  assert.equal(receipt.body.data.manualDiscount.kind, 'pr');
  assert.equal(receipt.body.data.manualDiscount.recipient, '@everest.styles');
});

test('the overview keeps PR out of sales, reports giveaways and discounts, and values the stock', async () => {
  assert.equal((await api('/admin/dashboards/sales?range=today')).status, 403, 'cashiers cannot read the overview');
  const overview = await api('/admin/dashboards/sales?range=today', { cookie: adminCookie });
  assert.equal(overview.status, 200);
  assert.equal(overview.body.posSales, 5150);
  assert.equal(overview.body.saleCount, 2, 'PR giveaways are not counted as sales');
  assert.equal(overview.body.unitsSold, 3, 'PR units are not sold units');
  assert.deepEqual(overview.body.prGiveaways, { sales: 2, units: 4, value: 14000, parcels: 0, deliveryFee: 0 });
  assert.deepEqual(overview.body.discounts, { manualSales: 2, manualOrders: 0, manual: 850, member: 0 });

  const value = await api('/admin/dashboards/stock-value', { cookie: adminCookie });
  assert.equal(value.status, 200);
  // tee 15 x 2000 + hoodie 3 x 5000
  assert.equal(value.body.units, 18);
  assert.equal(value.body.value, 45000);
  assert.equal(value.body.live.value, 45000);

  const prList = await api('/admin/pos-sales?kind=pr', { cookie: adminCookie });
  assert.equal(prList.body.data.length, 2);
  const discountList = await api('/admin/pos-sales?kind=discount', { cookie: adminCookie });
  assert.equal(discountList.body.data.length, 2);
});
