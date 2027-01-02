import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { after, before, beforeEach, mock, test } from 'node:test';
import { ProductStatus, SaleScope, UserRole } from '@prisma/client';
import { app } from '../../src/app.js';
import { prisma } from '../../src/configs/database.config.js';
import { localDateParts } from '../../src/shared/calendar/calendar.service.js';

const realFetch = globalThis.fetch;
let server: Server;
let baseUrl: string;
let adminCookie: string;
let cashierCookie: string;
let adminId: string;
let productId: string;
let tee: string;
let hoodie: string;
let bookings: Array<Record<string, unknown>> = [];
let courierDown = false;

async function api(path: string, options: { method?: string; body?: unknown; cookie?: string | null } = {}) {
  const cookie = options.cookie === undefined ? adminCookie : options.cookie;
  const response = await realFetch(`${baseUrl}/api/v1${path}`, {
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
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "email_outbox", "sale_campaigns", "payments", "order_items", "orders", "pos_sales", "inventory_logs", "payment_qr_configurations", "product_variants", "products", "categories", "customer_profiles", "sessions", "accounts", "verifications", "users" RESTART IDENTITY CASCADE');
}

const stock = async (id: string) => (await prisma.productVariant.findUniqueOrThrow({ where: { id } })).stockQty;
const preview = (body: Record<string, unknown> = {}) => api('/admin/orders/preview', { method: 'POST', body: { items: [{ variantId: tee, qty: 2 }], paymentMethod: 'cod', branch: 'ITAHARI', ...body } });
const form = (extra: Record<string, unknown> = {}) => ({
  requestId: randomUUID(), source: 'instagram', sourceHandle: '@ram.styles', items: [{ variantId: tee, qty: 2 }],
  customer: { name: 'Ram Thapa', phone: '98 1234 5678', address: 'Main Road, Itahari-3' }, branch: 'ITAHARI', paymentMethod: 'cod', paymentReceived: true, ...extra,
});
async function create(extra: Record<string, unknown> = {}) {
  const body = form(extra);
  const { reason: _reason, ...discount } = (extra.discount ?? {}) as Record<string, unknown>;
  const quoted = await preview({ items: body.items, paymentMethod: body.paymentMethod, ...(extra.discount ? { discount } : {}) });
  return api('/admin/orders', { method: 'POST', body: { expectedTotal: quoted.body.data?.delivery.total ?? '1', ...body } });
}

before(async () => {
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== 'ncm.test') return realFetch(input, init);
    if (courierDown) return new Response('down', { status: 503 });
    bookings.push(JSON.parse(String(init?.body)));
    return Response.json({ orderid: 7000 + bookings.length });
  });
  await truncate();
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => { resolve(); }); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server has no TCP address');
  baseUrl = `http://127.0.0.1:${address.port}`;
  ({ id: adminId, cookie: adminCookie } = await signUp('owner@example.com', UserRole.admin));
  cashierCookie = (await signUp('till@example.com', UserRole.cashier)).cookie;
  const category = await prisma.category.create({ data: { name: 'Tops', slug: 'tops' } });
  const product = await prisma.product.create({
    data: { categoryId: category.id, name: 'Logo Tee', slug: 'logo-tee', description: 'Tee', images: [], status: ProductStatus.active,
      variants: { create: [{ sku: 'TEE-M', size: 'M', color: 'Black', price: '2000.00', stockQty: 20 }, { sku: 'HOOD-M', size: 'M', color: 'Grey', price: '5000.00', stockQty: 1 }] } },
    include: { variants: true },
  });
  productId = product.id;
  tee = product.variants.find((variant) => variant.sku === 'TEE-M')!.id;
  hoodie = product.variants.find((variant) => variant.sku === 'HOOD-M')!.id;
  await prisma.paymentQrConfiguration.create({
    data: { objectKey: 'qr/test.png', publicUrl: 'https://cdn.example.com/qr.png', detectedMimeType: 'image/png', byteSize: 10, providerName: 'Test Bank', accountName: 'ROGUEON', accountIdentifier: '123', instructions: 'Pay the exact amount.', isActive: true, activatedAt: new Date(), codMerchandiseAdvancePercent: 10, uploadedById: adminId },
  });
});

beforeEach(async () => {
  bookings = [];
  courierDown = false;
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "email_outbox", "sale_campaigns", "orders", "inventory_logs" CASCADE');
  await prisma.product.update({ where: { id: productId }, data: { status: ProductStatus.active } });
  await prisma.productVariant.update({ where: { id: tee }, data: { stockQty: 20 } });
  await prisma.productVariant.update({ where: { id: hoodie }, data: { stockQty: 1 } });
});

after(async () => {
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  mock.restoreAll();
  await truncate();
  await prisma.$disconnect();
});

test('the preview shows the website price, the delivery fee and the advance, and saves nothing', async () => {
  const cod = (await preview()).body.data;
  const fee = Number(cod.delivery.fee);
  assert.ok(fee > 0);
  assert.equal(cod.subtotal, '4000.00');
  assert.equal(Number(cod.delivery.total), 4000 + fee);
  assert.equal(Number(cod.delivery.payNow), fee + 400, 'delivery plus 10% of the goods, like the website');
  assert.equal(cod.delivery.payCourier, '3600.00');
  const full = (await preview({ paymentMethod: 'qr' })).body.data;
  assert.equal(Number(full.delivery.payNow), 4000 + fee);
  assert.equal(full.delivery.payCourier, '0.00');
  assert.equal((await preview({ branch: undefined })).body.data.delivery, null);
  assert.match((await preview({ items: [{ variantId: hoodie, qty: 2 }] })).body.data.problems[0].message, /only 1 in stock/);
  assert.equal(await prisma.order.count(), 0);
  assert.equal(await stock(tee), 20);
});

test('website checkout and a social order ask for the same amounts', async () => {
  const cart = await api('/cart/items', { method: 'POST', cookie: null, body: { variantId: tee, qty: 2 } });
  assert.ok(cart.status < 300, JSON.stringify(cart.body));
  const web = await api('/checkout', { method: 'POST', cookie: cart.cookie!, body: { guest: { name: 'Ram', phone: '9812345678', fullAddress: 'Main Road', city: 'Itahari', ncmBranch: 'ITAHARI' }, paymentMethod: 'cod' } });
  assert.equal(web.status, 201, JSON.stringify(web.body));
  const social = (await create()).body.data;
  const placed = web.body.data.order;
  for (const key of ['subtotal', 'shippingFee', 'total', 'advancePaymentAmount', 'codCollectionAmount']) assert.equal(Number(social[key]), Number(placed[key]), key);
});

test('a cash on delivery order is confirmed, takes stock and can be found by where it came from', async () => {
  const made = await create({ staffNote: 'Call after 5pm' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const order = made.body.data;
  assert.match(order.orderNumber, /^SOC-\d{8}-[0-9A-F]{10}$/);
  assert.deepEqual([order.status, order.paymentStatus, order.source, order.sourceHandle, order.staffNote, order.createdByStaff.id, order.guestPhone], ['confirmed', 'paid', 'instagram', '@ram.styles', 'Call after 5pm', adminId, '+9779812345678']);
  assert.equal(order.payments[0].status, 'success');
  assert.equal(await stock(tee), 18);
  const log = await prisma.inventoryLog.findFirstOrThrow();
  assert.deepEqual([log.changeQty, log.source, log.referenceId], [-2, 'admin', order.id]);
  const count = async (query: string) => (await api(`/admin/orders?${query}`)).body.data.length;
  assert.deepEqual([await count('kind=social'), await count('source=instagram'), await count('source=whatsapp'), await count('kind=web'), await count('kind=pr'), await count('search=ram.styles')], [1, 1, 0, 0, 0, 1]);
  assert.equal(await prisma.emailOutbox.count(), 0, 'no email address, no email');
});

test('an email address gets one confirmation', async () => {
  assert.equal((await create({ paymentMethod: 'qr', customer: { name: 'Ram Thapa', phone: '9812345678', address: 'Main Road', email: 'Ram@Example.com' } })).status, 201);
  assert.equal(await prisma.emailOutbox.count(), 1);
});

test('a running offer is used, and a changed price stops the order', async () => {
  const before = (await preview()).body.data.delivery.total;
  await prisma.saleCampaign.create({ data: { name: 'Winter', percent: 20, scope: SaleScope.all, startsAt: new Date(Date.now() - 60_000) } });
  const stale = await api('/admin/orders', { method: 'POST', body: { ...form(), expectedTotal: before } });
  assert.deepEqual([stale.status, stale.body.error?.code ?? stale.body.code], [409, 'PRICES_CHANGED']);
  assert.equal(await stock(tee), 20);
  const order = (await create()).body.data;
  assert.equal(Number(order.subtotal), 3200);
  assert.equal(order.items[0].saleName, 'Winter');
});

test('sending the same form twice makes one order', async () => {
  const requestId = randomUUID();
  const both = await Promise.all([create({ requestId }), create({ requestId })]);
  assert.deepEqual(both.map((entry) => entry.status), [201, 201], JSON.stringify(both.map((entry) => entry.body)));
  assert.equal(both[0]!.body.data.id, both[1]!.body.data.id);
  assert.equal((await create({ requestId })).body.data.id, both[0]!.body.data.id);
  assert.equal(await prisma.order.count(), 1);
  assert.equal(await stock(tee), 18);
});

test('the last piece is sold once, and wrong forms change nothing', async () => {
  const last = await Promise.all([1, 2].map(() => create({ items: [{ variantId: hoodie, qty: 1 }] })));
  assert.deepEqual(last.map((entry) => entry.status).sort(), [201, 409]);
  assert.equal(await stock(hoodie), 0);
  assert.equal((await create({ paymentReceived: false })).status, 400);
  assert.equal((await create({ source: 'website' })).status, 400);
  assert.equal((await create({ customer: { name: 'Ram', phone: '12345678', address: 'Main Road' } })).status, 422);
  assert.equal((await create({ items: [{ variantId: tee, qty: 1 }, { variantId: tee, qty: 1 }] })).status, 400);
  await prisma.product.update({ where: { id: productId }, data: { status: ProductStatus.draft } });
  assert.equal((await create()).status, 409);
  assert.equal((await api('/admin/orders', { method: 'POST', body: form(), cookie: cashierCookie })).status, 403);
  assert.equal((await api('/admin/orders', { method: 'POST', body: form(), cookie: null })).status, 401);
  assert.equal(await prisma.order.count(), 1);
  assert.equal(await stock(tee), 20);
});

test('create and book sends the parcel with the right amount to collect', async () => {
  const cod = await create({ bookNow: true });
  assert.equal(cod.body.bookingError, null);
  assert.equal(cod.body.data.status, 'shipped');
  assert.equal(cod.body.data.shipment.carrierOrderId, '7001');
  assert.equal(bookings[0]!.cod_charge, '3600');
  assert.equal(bookings[0]!.branch, 'ITAHARI');
  assert.equal((await create({ bookNow: true, paymentMethod: 'qr' })).body.data.status, 'shipped');
  assert.equal(bookings[1]!.cod_charge, '0', 'nothing is collected for a paid order');
});

test('the Admin types what the customer paid and the courier collects the rest', async () => {
  const total = Number((await preview()).body.data.delivery.total);
  const part = await create({ amountReceived: '1500', bookNow: true });
  assert.equal(part.status, 201, JSON.stringify(part.body));
  const order = part.body.data;
  assert.deepEqual([order.paymentMethod, Number(order.advancePaymentAmount), Number(order.codCollectionAmount), Number(order.payments[0].amount), order.paymentStatus], ['cod', 1500, total - 1500, 1500, 'paid']);
  assert.equal(bookings[0]!.cod_charge, String(total - 1500));
  const low = (await create({ amountReceived: '50.50' })).body.data;
  assert.equal(Number(low.codCollectionAmount), total - 50.5, 'less than the usual advance is allowed');
  const all = (await create({ amountReceived: String(total) })).body.data;
  assert.deepEqual([all.paymentMethod, Number(all.advancePaymentAmount), Number(all.codCollectionAmount)], ['qr', total, 0], 'everything paid is a full payment');

  const before = await stock(tee);
  const refused = async (extra: Record<string, unknown>) => { const { status, body } = await create(extra); return [status, body.error?.code ?? body.code]; };
  assert.deepEqual(await refused({ amountReceived: String(total + 1) }), [422, 'PAYMENT_TOO_HIGH']);
  assert.deepEqual(await refused({ paymentMethod: 'qr', amountReceived: '100' }), [422, 'PAYMENT_INCOMPLETE']);
  for (const amountReceived of ['0', '-5', 'abc', '1.234']) assert.equal((await create({ amountReceived })).status, 400, amountReceived);
  assert.equal(await stock(tee), before);
});

test('when the courier is down the order stands and can be booked later', async () => {
  courierDown = true;
  const made = await create({ bookNow: true });
  assert.equal(made.status, 201);
  assert.ok(made.body.bookingError);
  assert.equal(made.body.data.status, 'packed');
  assert.equal(await stock(tee), 18);
  courierDown = false;
  assert.equal((await api(`/admin/orders/${made.body.data.id}/shipment/ncm`, { method: 'POST', body: {} })).status, 201);
});

const pickup = (extra: Record<string, unknown> = {}) => api('/admin/orders', { method: 'POST', body: { ...form(), branch: undefined, customer: { name: 'Ram Thapa', phone: '9812345678' }, deliveryType: 'SelfPickup', paymentMethod: 'qr', expectedTotal: '4000.00', ...extra } });

test('a pickup order costs only the products and never goes to the courier', async () => {
  const quoted = (await preview({ branch: undefined, deliveryType: 'SelfPickup', paymentMethod: 'qr' })).body.data.delivery;
  assert.deepEqual(quoted, { fee: '0.00', deliveryType: 'SelfPickup', total: '4000.00', payNow: '4000.00', payCourier: '0.00' });
  const made = await pickup({ customer: { name: 'Ram Thapa', phone: '9812345678', email: 'ram@example.com' } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const order = made.body.data;
  assert.deepEqual([order.status, order.paymentStatus, order.shippingDeliveryType, order.shippingBranch, Number(order.shippingFee), Number(order.total), Number(order.codCollectionAmount)], ['confirmed', 'paid', 'SelfPickup', null, 0, 4000, 0]);
  assert.deepEqual(order.nextStatuses, ['packed', 'delivered'], 'an urgent order can be handed over at once');
  assert.equal(await stock(tee), 18);
  const email = JSON.stringify((await prisma.emailOutbox.findFirstOrThrow()).payload);
  assert.match(email, /Collect from: ROGUEON Test Store, Test Store Address/);
  assert.doesNotMatch(email, /Nepal Can Move/);

  const move = (status: string) => api(`/admin/orders/${order.id}/status`, { method: 'PATCH', body: { status } });
  assert.equal((await move('packed')).status, 200);
  assert.equal((await move('shipped')).status, 409);
  const booked = await api(`/admin/orders/${order.id}/shipment/ncm`, { method: 'POST', body: { destinationBranch: 'ITAHARI' } });
  assert.deepEqual([booked.status, booked.body.error?.code ?? booked.body.code], [409, 'ORDER_IS_PICKUP']);
  assert.equal(bookings.length, 0);
  assert.equal((await move('delivered')).status, 200);
  assert.equal(await stock(tee), 18, 'stock leaves once');
});

test('a pickup order is paid in full, and courier orders still need an area and address', async () => {
  assert.equal((await pickup({ paymentMethod: 'cod' })).status, 400);
  assert.equal((await pickup({ bookNow: true })).status, 400);
  assert.equal((await pickup({ amountReceived: '100' })).status, 422);
  assert.equal((await pickup({ deliveryType: 'Door2Door', branch: 'ITAHARI' })).status, 400, 'no address');
  assert.equal((await pickup({ deliveryType: 'Door2Door', customer: form().customer })).status, 400, 'no area');
  assert.equal(await prisma.order.count(), 0);
  const order = (await pickup()).body.data;
  assert.equal((await api(`/admin/orders/${order.id}/refund`, { method: 'PATCH', body: { action: 'request' } })).status, 200);
  assert.equal(await stock(tee), 20);
  const courier = (await create()).body.data;
  assert.deepEqual(courier.nextStatuses, ['packed'], 'a courier order cannot skip the courier');
});

test('a mistake can be cancelled, whichever way it was paid', async () => {
  for (const paymentMethod of ['qr', 'cod']) {
    const order = (await create({ paymentMethod })).body.data;
    assert.equal(await stock(tee), 18);
    const cancelled = await api(`/admin/orders/${order.id}/refund`, { method: 'PATCH', body: { action: 'request' } });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.deepEqual([cancelled.body.data.status, cancelled.body.data.refundStatus, Number(cancelled.body.data.refundAmount)], ['cancelled', 'pending', Number(order.advancePaymentAmount)]);
    assert.equal(await stock(tee), 20);
    assert.equal((await api(`/admin/orders/${order.id}/refund`, { method: 'PATCH', body: { action: 'complete' } })).body.data.refundStatus, 'completed');
  }
});

test('an Admin can take a percentage or an amount off the products, never off delivery', async () => {
  const fee = Number((await preview()).body.data.delivery.fee);
  const cod = (await preview({ discount: { percent: '15' } })).body.data;
  assert.deepEqual(cod.discount, { percent: '15.00', amount: '600.00', problem: null });
  assert.equal(cod.subtotal, '4000.00');
  assert.deepEqual([Number(cod.delivery.total), Number(cod.delivery.payNow), cod.delivery.payCourier], [3400 + fee, fee + 340, '3060.00'], 'the advance is a part of the lower price');

  const made = await create({ discount: { percent: '15', reason: 'Loyal customer' }, customer: { name: 'Sita Rai', phone: '9800000015', address: 'Main Road', email: 'sita@example.com' }, bookNow: true });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const order = made.body.data;
  assert.deepEqual([Number(order.subtotal), Number(order.manualDiscountPercent), Number(order.manualDiscountAmount), order.manualDiscountReason, Number(order.total), Number(order.codCollectionAmount), order.createdByStaff.id], [4000, 15, 600, 'Loyal customer', 3400 + fee, 3060, adminId]);
  assert.equal(bookings[0]!.cod_charge, '3060', 'the courier collects the lower amount');
  const accrual = await prisma.membershipAccrual.findUniqueOrThrow({ where: { orderId: order.id } });
  assert.equal(Number(accrual.netMerchandiseAmount), 3400, 'membership counts what was really paid');
  const email = JSON.stringify((await prisma.emailOutbox.findFirstOrThrow()).payload);
  assert.match(email, /-NPR 600\.00/);
  assert.doesNotMatch(email, /Loyal customer/, 'the reason is only for the team');

  const fixed = (await create({ paymentMethod: 'qr', discount: { amount: '333.50', reason: 'Price match' } })).body.data;
  assert.deepEqual([Number(fixed.manualDiscountAmount), Number(fixed.manualDiscountPercent), Number(fixed.total), Number(fixed.payments[0].amount)], [333.5, 8.34, 3666.5 + fee, 3666.5 + fee]);
});

test('a discount comes after a running offer and can make the products free', async () => {
  await prisma.saleCampaign.create({ data: { name: 'Winter', percent: 20, scope: SaleScope.all, startsAt: new Date(Date.now() - 60_000) } });
  const onOffer = (await preview({ discount: { percent: '10' } })).body.data;
  assert.deepEqual([onOffer.subtotal, onOffer.discount.amount], ['3200.00', '320.00']);
  const free = await pickup({ discount: { percent: '100', reason: 'Replacement' }, expectedTotal: '0.00' });
  assert.equal(free.status, 201, JSON.stringify(free.body));
  assert.deepEqual([free.body.data.status, Number(free.body.data.total)], ['confirmed', 0]);
});

test('a wrong discount is refused and changes nothing', async () => {
  const wrong = [{ percent: '10' }, { percent: '10', reason: 'no' }, { percent: '0', reason: 'Loyal customer' }, { percent: '101', reason: 'Loyal customer' }, { amount: '0', reason: 'Loyal customer' }, { amount: '-5', reason: 'Loyal customer' }, { reason: 'Loyal customer' }, { percent: '5', amount: '5', reason: 'Loyal customer' }];
  for (const discount of wrong) assert.equal((await pickup({ discount })).status, 400, JSON.stringify(discount));
  const large = (await preview({ discount: { amount: '4000.01' } })).body.data;
  assert.match(large.discount.problem, /more than the products cost/);
  const refused = await pickup({ discount: { amount: '4000.01', reason: 'Loyal customer' } });
  assert.deepEqual([refused.status, refused.body.error?.code ?? refused.body.code], [422, 'DISCOUNT_TOO_LARGE']);
  const stale = await pickup({ discount: { percent: '10', reason: 'Loyal customer' } });
  assert.deepEqual([stale.status, stale.body.error?.code ?? stale.body.code], [409, 'PRICES_CHANGED'], 'the total must include the discount');
  assert.equal(await prisma.order.count(), 0);
  assert.equal(await stock(tee), 20);
});

test('the dashboard and the report count a discount once', async () => {
  const given = (await create({ discount: { amount: '400', reason: 'Bulk purchase' } })).body.data;
  const cancelled = (await create({ discount: { amount: '100', reason: 'Bulk purchase' } })).body.data;
  assert.equal((await api(`/admin/orders/${cancelled.id}/refund`, { method: 'PATCH', body: { action: 'request' } })).status, 200);
  const overview = (await api('/admin/dashboards/sales?range=today')).body;
  const { discounts, webSales } = overview.data ?? overview;
  assert.deepEqual([discounts.manualOrders, discounts.manualSales, discounts.manual, webSales], [1, 0, 400, 3600]);
  const { year, month, day } = localDateParts();
  const today = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const report = (await api(`/admin/reports?from=${today}&to=${today}`)).body.data;
  assert.equal(report.summary.discounts.manual, 400);
  assert.equal(report.summary.netSales, 3600);
  assert.deepEqual(report.orderSources, [{ source: 'Instagram', orders: 1, units: 2, netSales: 3600 }]);
  assert.equal(Number(given.total), 3600 + Number(given.shippingFee));
});

test('reports say where online orders came from', async () => {
  await create();
  await create({ source: 'whatsapp', items: [{ variantId: tee, qty: 1 }] });
  const { year, month, day } = localDateParts();
  const today = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const report = (await api(`/admin/reports?from=${today}&to=${today}`)).body.data;
  assert.deepEqual(report.orderSources, [{ source: 'Instagram', orders: 1, units: 2, netSales: 4000 }, { source: 'WhatsApp', orders: 1, units: 1, netSales: 2000 }]);
});
