import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { PaymentStatus, ProductStatus, UserRole } from '@prisma/client';
import { app } from '../../src/app.js';
import { prisma } from '../../src/configs/database.config.js';
import { wallClock } from '../../src/admin/reports/report.data.js';
import { pushWaitingNotifications } from '../../src/shared/notifications/notification.service.js';

let server: Server;
let baseUrl: string;
let ownerCookie: string;
let cashierCookie: string;
let teeId: string;
let teeVariant: string;
let capId: string;

const PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Instagram 400.0.0';
const AD = { utmSource: 'ig', utmMedium: 'paid', utmCampaign: 'reign-hoodie' };
const today = () => wallClock(new Date()).day;

async function api(path: string, options: { method?: string; body?: unknown; cookie?: string; agent?: string } = {}) {
  const response = await fetch(`${baseUrl}/api/v1${path}`, {
    method: options.method ?? 'GET',
    headers: { Origin: 'http://localhost:5173', 'User-Agent': options.agent ?? PHONE, ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(options.cookie ? { Cookie: options.cookie } : {}) },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined, cookie: response.headers.get('set-cookie')?.split(';', 1)[0] };
}

async function signUp(email: string, role: UserRole) {
  const credentials = { email, password: 'StrongPassword123!' };
  const signup = await api('/auth/sign-up/email', { method: 'POST', body: { name: email.split('@')[0], ...credentials } });
  await prisma.user.update({ where: { id: signup.body.user.id }, data: { role, emailVerified: true } });
  return { id: signup.body.user.id as string, cookie: (await api('/auth/sign-in/email', { method: 'POST', body: credentials })).cookie! };
}

async function visit(body: object = {}, agent?: string) {
  const id = randomUUID();
  assert.equal((await api('/visits', { method: 'POST', body: { id, path: '/products/logo-tee', ...body }, ...(agent ? { agent } : {}) })).status, 204);
  return id;
}
const event = async (id: string, body: object) => (await api(`/visits/${id}/events`, { method: 'POST', body })).status;
const report = async (from = today(), to = today(), audience = '', campaign = '') => (await api(`/admin/visits?from=${from}&to=${to}${audience && `&audience=${audience}`}${campaign && `&campaign=${encodeURIComponent(campaign)}`}`, { cookie: ownerCookie })).body.data;

async function buy(qty = 2) {
  const added = await api('/cart/items', { method: 'POST', body: { variantId: teeVariant, qty } });
  const checkout = await api('/checkout', { method: 'POST', cookie: added.cookie!, body: { guest: { name: 'Asha Rai', phone: '9822222222', fullAddress: 'Main road 3', city: 'Itahari', ncmBranch: 'ITAHARI' } } });
  assert.equal(checkout.status, 201, JSON.stringify(checkout.body));
  return checkout.body.data.order.id as string;
}
const truncate = () => prisma.$executeRawUnsafe('TRUNCATE TABLE "site_visit_events", "site_visits", "payments", "order_items", "orders", "pos_sale_items", "pos_sales", "carts", "inventory_logs", "product_variants", "products", "categories", "payment_qr_configurations", "sessions", "accounts", "verifications", "users" RESTART IDENTITY CASCADE');

before(async () => {
  await truncate();
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => { resolve(); }); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server has no TCP address');
  baseUrl = `http://127.0.0.1:${address.port}`;
  const owner = await signUp('owner@example.com', UserRole.admin);
  ownerCookie = owner.cookie;
  cashierCookie = (await signUp('till@example.com', UserRole.cashier)).cookie;
  const category = await prisma.category.create({ data: { name: 'Tops', slug: 'tops' } });
  const make = (name: string, slug: string) => prisma.product.create({
    data: { categoryId: category.id, name, slug, description: name, images: [], status: ProductStatus.active, variants: { create: { sku: slug, size: 'M', color: 'Black', price: '1250.00', stockQty: 100 } } },
    include: { variants: true },
  });
  const tee = await make('Logo Tee', 'logo-tee');
  teeId = tee.id;
  teeVariant = tee.variants[0]!.id;
  capId = (await make('Cap', 'cap')).id;
  await prisma.paymentQrConfiguration.create({ data: {
    objectKey: 'test-qr', publicUrl: 'https://cdn.example.com/qr.png', detectedMimeType: 'image/png', byteSize: 100, providerName: 'Test Bank',
    accountName: 'ROGUEON', accountIdentifier: 'TEST', instructions: 'Pay the exact amount.', isActive: true, uploadedById: owner.id, activatedById: owner.id, activatedAt: new Date(),
  } });
});

beforeEach(async () => {
  await prisma.siteVisit.deleteMany();
  await pushWaitingNotifications();
  await prisma.order.deleteMany();
});

after(async () => {
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  await pushWaitingNotifications();
  await truncate();
  await prisma.$disconnect();
});

test('an ad visitor is followed from the first page to the paid order', async () => {
  const id = await visit(AD);
  assert.equal(await event(id, { type: 'product_view', productId: teeId }), 204);
  assert.equal(await event(id, { type: 'product_view', productId: teeId }), 204, 'looking again counts once');
  assert.equal(await event(id, { type: 'product_view', productId: capId }), 204);
  assert.equal(await event(id, { type: 'add_to_cart', productId: teeId }), 204);
  assert.equal(await event(id, { type: 'checkout' }), 204);
  const orderId = await buy(2);
  assert.equal(await event(id, { type: 'order', orderId }), 204);
  assert.equal(await event(id, { type: 'order', orderId }), 204, 'an order counts once');

  let data = await report();
  assert.deepEqual(data.visits, { total: 1, ad: 1 });
  assert.deepEqual(data.ad, { productViews: 1, addToBag: 1, checkout: 1, orders: 1, orderValue: 2500, paidOrders: 0, paidValue: 0 });
  assert.deepEqual(data.products.map((row: { name: string; views: number; bags: number; sold: number }) => [row.name, row.views, row.bags, row.sold]), [['Logo Tee', 1, 1, 2], ['Cap', 1, 0, 0]]);
  assert.deepEqual(data.orders[0].items, ['2 × Logo Tee']);

  await prisma.payment.updateMany({ where: { orderId }, data: { status: PaymentStatus.success, paidAt: new Date() } });
  data = await report();
  assert.equal(data.ad.paidOrders, 1);
  assert.equal(data.ad.paidValue, 2500);

  await prisma.order.update({ where: { id: orderId }, data: { status: 'cancelled' } });
  data = await report();
  assert.equal(data.ad.orders, 0, 'a cancelled order is not a sale');
});

test('other visitors are counted but kept out of the ad figures', async () => {
  const direct = await visit();
  await event(direct, { type: 'product_view', productId: teeId });
  await visit({ referrer: 'l.instagram.com' });
  await visit({ recentAd: true });
  const data = await report();
  assert.deepEqual(data.visits, { total: 3, ad: 1 }, 'coming back within a week of the ad still counts for it');
  assert.equal(data.ad.productViews, 0);
  assert.deepEqual(data.sources.map((row: { source: string; visits: number }) => [row.source, row.visits]).sort(), [['direct', 2], ['instagram', 1]]);
});

test('Instagram message visits have their own figures, apart from the ads', async () => {
  const dm = await visit({ path: '/sale', utmSource: 'instagram', utmMedium: 'dm', utmCampaign: 'dm-winback-sale' });
  await event(dm, { type: 'product_view', productId: teeId });
  await event(dm, { type: 'add_to_cart', productId: teeId });
  await event(dm, { type: 'checkout' });
  await event(dm, { type: 'order', orderId: await buy(2) });
  await visit({ path: '/new', utmSource: 'instagram', utmMedium: 'dm', utmCampaign: 'dm-winback' });
  const ad = await visit(AD);
  await event(ad, { type: 'product_view', productId: capId });
  await visit();

  const messages = await report(today(), today(), 'dm');
  assert.deepEqual(messages.visits, { total: 4, ad: 2 }, 'a visit without a campaign is still counted in the total');
  assert.deepEqual(messages.ad, { productViews: 1, addToBag: 1, checkout: 1, orders: 1, orderValue: 2500, paidOrders: 0, paidValue: 0 });
  assert.deepEqual(messages.products.map((row: { name: string }) => row.name), ['Logo Tee']);
  assert.equal(messages.orders.length, 1);

  const ads = await report();
  assert.deepEqual([ads.visits, ads.ad.productViews, ads.ad.orders], [{ total: 4, ad: 1 }, 1, 0]);
  assert.equal((await api(`/admin/visits?from=${today()}&to=${today()}&audience=all`, { cookie: ownerCookie })).status, 400);
});

test('each ad campaign has its own figures, and a visitor coming back stays with their ad', async () => {
  const catalog = await visit({ ...AD, utmCampaign: 'reign-catalog-dec' });
  await event(catalog, { type: 'product_view', productId: teeId });
  await event(catalog, { type: 'add_to_cart', productId: teeId });
  const back = await visit({ recentAd: true, adCampaign: 'reign-catalog-dec' });
  await event(back, { type: 'checkout' });
  await event(back, { type: 'order', orderId: await buy(2) });
  const hoodie = await visit(AD);
  await event(hoodie, { type: 'product_view', productId: capId });
  await visit({ recentAd: true });
  await visit({ adCampaign: 'reign-catalog-dec' });

  const all = await report();
  assert.deepEqual(all.visits, { total: 5, ad: 4 }, 'a campaign sent without an ad behind it is ignored');
  assert.equal(all.campaign, null);
  assert.deepEqual(all.campaigns.map((row: { campaign: string | null; visits: number; productViews: number; addToBag: number; checkout: number; orders: number; orderValue: number }) => [row.campaign, row.visits, row.productViews, row.addToBag, row.checkout, row.orders, row.orderValue]), [
    ['reign-catalog-dec', 2, 1, 1, 1, 1, 2500],
    ['reign-hoodie', 1, 1, 0, 0, 0, 0],
    [null, 1, 0, 0, 0, 0, 0],
  ]);

  const one = await report(today(), today(), '', 'reign-catalog-dec');
  assert.equal(one.campaign, 'reign-catalog-dec');
  assert.deepEqual(one.visits, { total: 5, ad: 2 });
  assert.deepEqual(one.ad, { productViews: 1, addToBag: 1, checkout: 1, orders: 1, orderValue: 2500, paidOrders: 0, paidValue: 0 });
  assert.deepEqual(one.products.map((row: { name: string }) => row.name), ['Logo Tee']);
  assert.equal(one.series[0].ad, 2);
  assert.equal(one.campaigns.length, 3, 'the table keeps every campaign');

  const other = await report(today(), today(), '', 'reign-hoodie');
  assert.deepEqual([other.visits.ad, other.ad.productViews, other.ad.orders, other.orders.length], [1, 1, 0, 0]);
  assert.equal((await report(today(), today(), 'dm', 'reign-catalog-dec')).visits.ad, 0, 'an ad campaign is not a message link');
});

test('days follow Nepal time and quiet days show as zero', async () => {
  // 18:20 UTC on the 1st is already 00:05 on the 2nd in Kathmandu.
  await prisma.siteVisit.createMany({ data: [
    { id: randomUUID(), source: 'meta_ad', fromAd: true, landingPath: '/', createdAt: new Date('2026-12-01T18:10:00Z') },
    { id: randomUUID(), source: 'direct', landingPath: '/', createdAt: new Date('2026-12-01T18:20:00Z') },
  ] });
  assert.deepEqual((await report('2026-12-01', '2026-12-03')).series, [{ key: '2026-12-01', ad: 1, other: 0 }, { key: '2026-12-02', ad: 0, other: 1 }, { key: '2026-12-03', ad: 0, other: 0 }]);
});

test('made-up, repeated and robot traffic adds nothing', async () => {
  await visit({}, 'facebookexternalhit/1.1');
  assert.equal((await report()).visits.total, 0);
  const id = await visit(AD);
  assert.equal((await api('/visits', { method: 'POST', body: { id, path: '/' } })).status, 204);
  assert.equal(await event(id, { type: 'product_view', productId: 'nope' }), 204);
  assert.equal(await event(randomUUID(), { type: 'product_view', productId: teeId }), 204);
  assert.equal(await event(id, { type: 'order', orderId: 'nope' }), 204);
  const old = await buy();
  await prisma.order.update({ where: { id: old }, data: { createdAt: new Date(Date.now() - 2 * 60 * 60_000) } });
  assert.equal(await event(id, { type: 'order', orderId: old }), 204);
  const data = await report();
  assert.deepEqual(data.visits, { total: 1, ad: 1 });
  assert.deepEqual([data.ad.productViews, data.ad.orders], [0, 0]);

  assert.equal((await api('/visits', { method: 'POST', body: { id: 'x', path: '/' } })).status, 400);
  assert.equal(await event(id, { type: 'order', orderId: old, total: 99999 }), 400, 'amounts are never taken from the browser');
});

test('only an admin can read the figures', async () => {
  const path = `/admin/visits?from=${today()}&to=${today()}`;
  assert.equal((await api(path)).status, 401);
  assert.equal((await api(path, { cookie: cashierCookie })).status, 403);
  assert.equal((await api(`/admin/visits?from=2026-12-05&to=2026-12-01`, { cookie: ownerCookie })).status, 400);
});
