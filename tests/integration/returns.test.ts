import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { after, before, beforeEach, mock, test } from 'node:test';
import { OrderStatus, ProductStatus, UserRole } from '@prisma/client';
import { app } from '../../src/app.js';
import { prisma } from '../../src/configs/database.config.js';
import { localDateParts, membershipYear } from '../../src/shared/calendar/calendar.service.js';
import { syncNcmShipment } from '../../src/shared/shipping/shipping.service.js';
import { countPastOrders } from '../../src/scripts/past-membership.js';

const realFetch = globalThis.fetch;
let server: Server;
let baseUrl: string;
let adminCookie: string;
let cashierCookie: string;
let adminId: string;
// Black tee in M and L at Rs 2,000, a hoodie at Rs 2,500 and a cap at Rs 1,500.
let teeM: string, teeL: string, hoodie: string, cap: string, teeProduct: string;
let bookings: Array<Record<string, unknown>> = [];
let history: string[] = [];

async function api(path: string, options: { method?: string; body?: unknown; cookie?: string | null } = {}) {
  const cookie = options.cookie === undefined ? adminCookie : options.cookie;
  const response = await realFetch(`${baseUrl}/api/v1${path}`, {
    method: options.method ?? 'GET',
    headers: { Origin: 'http://localhost:5173', ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text && response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : undefined, cookie: response.headers.get('set-cookie')?.split(';', 1)[0] };
}
type Answer = Awaited<ReturnType<typeof api>>;
const post = (path: string, body: unknown = {}) => api(path, { method: 'POST', body });
const ok = (answer: Answer) => { assert.ok(answer.status < 300, JSON.stringify(answer.body)); return answer.body.data; };
const refused = (answer: Answer, status: number, code: string) => { assert.deepEqual([answer.status, answer.body.error?.code ?? answer.body.code], [status, code], JSON.stringify(answer.body)); };

async function signUp(email: string, role: UserRole) {
  const credentials = { email, password: 'StrongPassword123!' };
  const signup = await api('/auth/sign-up/email', { method: 'POST', body: { name: email.split('@')[0], ...credentials }, cookie: null });
  await prisma.user.update({ where: { id: signup.body.user.id }, data: { role, emailVerified: true } });
  return { id: signup.body.user.id as string, cookie: (await api('/auth/sign-in/email', { method: 'POST', body: credentials, cookie: null })).cookie! };
}
const truncate = () => prisma.$executeRawUnsafe('TRUNCATE TABLE "membership_tiers", "email_outbox", "sale_campaigns", "orders", "pos_sales", "inventory_logs", "payment_qr_configurations", "product_variants", "products", "categories", "customer_profiles", "sessions", "accounts", "verifications", "users" RESTART IDENTITY CASCADE');
const stock = async (id: string) => (await prisma.productVariant.findUniqueOrThrow({ where: { id } })).stockQty;
const spend = async () => Number((await prisma.customerMembershipYear.findFirst({ where: { year: membershipYear() } }))?.eligibleNetSpend ?? 0);

/** A social order the customer already has. */
async function delivered(items: Array<{ variantId: string; qty: number }> = [{ variantId: teeM, qty: 1 }], extra: Record<string, unknown> = {}) {
  const quoted = ok(await post('/admin/orders/preview', { items, paymentMethod: 'qr', deliveryType: 'SelfPickup', ...(extra.discount ? { discount: { amount: (extra.discount as { amount: string }).amount } } : {}) }));
  const order = ok(await post('/admin/orders', { requestId: randomUUID(), source: 'instagram', items, customer: { name: 'Ram Thapa', phone: '9812345678' }, deliveryType: 'SelfPickup', paymentMethod: 'qr', paymentReceived: true, expectedTotal: quoted.delivery.total, ...extra }));
  ok(await api(`/admin/orders/${order.id}/status`, { method: 'PATCH', body: { status: 'delivered' } }));
  return ok(await api(`/admin/orders/${order.id}`));
}
async function posSale(items: Array<{ variantId: string; qty: number }> = [{ variantId: teeM, qty: 1 }]) {
  const answer = await api('/pos/sales', { method: 'POST', cookie: cashierCookie, body: { items, paymentMethod: 'cash', walkIn: true } });
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  return (answer.body.data?.sale ?? answer.body.data ?? answer.body.sale ?? answer.body) as { id: string; saleNumber: string };
}
type Source = { orderId: string } | { posSaleId: string };
const sourceOf = async (source: Source) => ok(await api(`/admin/returns/source?${new URLSearchParams(source)}`));
const courier = { deliveryType: 'Door2Door', branch: 'ITAHARI', customer: { name: 'Ram Thapa', phone: '9812345678', address: 'Main Road, Itahari-3' } };

/** Previews, then saves with the result the preview gave, as the form does. */
async function giveBack(source: Source, body: { items?: Array<Record<string, unknown>>; newItems?: unknown[] } & Record<string, unknown> = {}) {
  const items = body.items ?? [{ itemId: (await sourceOf(source)).items[0].id, qty: 1 }];
  const { customer, reason, fault, money, method, note, ...rest } = body;
  const preview = ok(await post('/admin/returns/preview', { ...source, ...rest, items }));
  return post('/admin/returns', { ...source, ...rest, items, requestId: randomUUID(), reason: reason ?? 'wrong_size', fault: fault ?? 'customer', money: money ?? 'later', expectedBalance: preview.balance, ...(customer ? { customer } : {}), ...(method ? { method } : {}), ...(note ? { note } : {}) });
}
const today = () => { const { year, month, day } = localDateParts(); return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`; };
const dashboard = async () => (await api('/admin/dashboards/sales?range=today')).body;
const report = async () => (await api(`/admin/reports?from=${today()}&to=${today()}`)).body.data;

before(async () => {
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== 'ncm.test') return realFetch(input, init);
    if (url.pathname === '/api/v1/order/status') return Response.json(history.map((status) => ({ status, added_time: new Date().toISOString() })).reverse());
    if (url.pathname === '/api/v1/order/create') { bookings.push(JSON.parse(String(init?.body))); return Response.json({ orderid: 7000 + bookings.length }); }
    return Response.json({ orderid: 1 });
  });
  await truncate();
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => { resolve(); }); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server has no TCP address');
  baseUrl = `http://127.0.0.1:${address.port}`;
  ({ id: adminId, cookie: adminCookie } = await signUp('owner@example.com', UserRole.admin));
  cashierCookie = (await signUp('till@example.com', UserRole.cashier)).cookie;
  const category = await prisma.category.create({ data: { name: 'Tops', slug: 'tops' } });
  const product = (name: string, variants: Array<{ sku: string; size: string; price: string }>) => prisma.product.create({
    data: { categoryId: category.id, name, slug: name.toLowerCase(), description: name, images: [], status: ProductStatus.active, variants: { create: variants.map((variant) => ({ ...variant, color: 'Black', stockQty: 10, costPrice: '500.00' })) } }, include: { variants: { orderBy: { sku: 'asc' } } },
  });
  const tee = await product('Tee', [{ sku: 'TEE-L', size: 'L', price: '2000.00' }, { sku: 'TEE-M', size: 'M', price: '2000.00' }]);
  teeProduct = tee.id;
  [teeL, teeM] = tee.variants.map((variant) => variant.id) as [string, string];
  hoodie = (await product('Hoodie', [{ sku: 'HOOD', size: 'M', price: '2500.00' }])).variants[0]!.id;
  cap = (await product('Cap', [{ sku: 'CAP', size: 'One', price: '1500.00' }])).variants[0]!.id;
  await prisma.paymentQrConfiguration.create({ data: { objectKey: 'qr/test.png', publicUrl: 'https://cdn.example.com/qr.png', detectedMimeType: 'image/png', byteSize: 10, providerName: 'Test Bank', accountName: 'ROGUEON', accountIdentifier: '123', instructions: 'Pay.', isActive: true, activatedAt: new Date(), codMerchandiseAdvancePercent: 10, uploadedById: adminId } });
});

beforeEach(async () => {
  bookings = [];
  history = [];
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "email_outbox", "sale_campaigns", "orders", "pos_sales", "customer_profiles", "inventory_logs" CASCADE');
  await prisma.productVariant.updateMany({ data: { stockQty: 10 } });
  await prisma.productVariant.updateMany({ where: { productId: teeProduct }, data: { price: '2000.00' } });
});

after(async () => {
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  mock.restoreAll();
  await truncate();
  await prisma.$disconnect();
});

test('a dearer product sent by courier: the customer pays the difference and the delivery to Nepal Can Move', async () => {
  const order = await delivered();
  const fee = Number(ok(await post('/admin/orders/preview', { items: [{ variantId: teeM, qty: 1 }], paymentMethod: 'qr', branch: 'ITAHARI' })).delivery.fee);
  const done = ok(await giveBack({ orderId: order.id }, { reason: 'other_product', newItems: [{ variantId: hoodie, qty: 1 }], ...courier, money: 'courier' }));
  assert.equal(Number(done.balance), 500 + fee);
  assert.deepEqual([done.state.money, done.state.open, done.state.awaiting], ['courier', true, 1]);
  assert.deepEqual([await stock(teeM), await stock(hoodie)], [9, 9], 'the new item left stock, the old one is not here yet');
  const path = `/admin/orders/${done.replacementOrder.id}`;
  const replacement = ok(await api(path));
  assert.deepEqual([replacement.status, replacement.paymentMethod, Number(replacement.total), Number(replacement.codCollectionAmount), Number(replacement.advancePaymentAmount)], ['confirmed', 'cod', 2500 + fee, 500 + fee, 2000]);
  assert.equal(replacement.replacementFor.order.orderNumber, order.orderNumber);
  ok(await api(`${path}/status`, { method: 'PATCH', body: { status: 'packed' } }));
  ok(await post(`${path}/shipment/ncm`));
  assert.equal(Number(bookings[0]!.cod_charge), 500 + fee, 'the courier collects exactly the difference');
  refused(await post(`/admin/returns/${done.id}/cancel`), 409, 'REPLACEMENT_ALREADY_SENT');
  refused(await post(`/admin/returns/${done.id}/settle`, { method: 'qr' }), 409, 'RETURN_MONEY_STATE');
  await prisma.order.update({ where: { id: done.replacementOrder.id }, data: { status: OrderStatus.delivered } });
  assert.equal(ok(await api(`/admin/returns/${done.id}`)).state.money, 'done');
  assert.equal(Number((await api('/admin/courier-cash')).body.summary.due.amount), 500 + fee, 'it shows as cash the courier owes the store');
  ok(await post(`/admin/returns/${done.id}/items/${done.items[0].id}/place`, { place: 'good' }));
  assert.equal(await stock(teeM), 10);
  assert.equal(ok(await api(`/admin/returns/${done.id}`)).state.open, false);
  const original = ok(await api(`/admin/orders/${order.id}`));
  assert.deepEqual([Number(original.total), original.status, original.returns.length], [2000, 'delivered', 1], 'the original bill never changes');
});

test('a cheaper product: the store gives the difference back, less the delivery', async () => {
  const order = await delivered();
  const done = ok(await giveBack({ orderId: order.id }, { newItems: [{ variantId: cap, qty: 1 }], ...courier }));
  const fee = Number(done.deliveryCharge);
  assert.ok(fee > 0);
  assert.equal(Number(done.balance), -500 + fee);
  assert.equal(done.state.money, 'store_pays');
  refused(await post('/admin/returns/preview', { orderId: order.id, items: [{ itemId: order.items[0].id, qty: 1 }] }), 409, 'RETURN_QTY_TOO_HIGH');
  const settled = ok(await post(`/admin/returns/${done.id}/settle`, { method: 'qr', note: 'eSewa 991' }));
  assert.deepEqual([settled.state.money, settled.settledMethod, settled.settledByName], ['done', 'qr', 'owner']);
  refused(await post(`/admin/returns/${done.id}/settle`, { method: 'qr' }), 409, 'RETURN_MONEY_STATE');
  const overview = await report();
  assert.equal(overview.summary.refunds.amount, 500 - fee);
});

test('the store made the mistake: same product in another size costs nothing, even at a new price', async () => {
  const order = await delivered([{ variantId: teeM, qty: 1 }], { discount: { amount: '200', reason: 'Friend' } });
  await prisma.productVariant.update({ where: { id: teeL }, data: { price: '2600.00' } });
  const done = ok(await giveBack({ orderId: order.id }, { reason: 'wrong_item', fault: 'store', newItems: [{ variantId: teeL, qty: 1 }], ...courier, deliveryPaidBy: 'store' }));
  assert.deepEqual([Number(done.creditAmount), Number(done.goodsAmount), Number(done.deliveryCharge), Number(done.balance), done.state.money], [1800, 1800, 0, 0, 'none']);
  assert.ok(Number(done.deliveryCost) > 0, 'what the store pays is remembered');
  const withCourier = await delivered();
  const both = ok(await giveBack({ orderId: withCourier.id }, { fault: 'store', newItems: [{ variantId: teeL, qty: 1 }], ...courier, deliveryPaidBy: 'store', courierRefund: '120' }));
  assert.equal(Number(both.balance), -120, 'what the customer spent to send it back is returned');
  assert.equal((await report()).summary.returns.courierCost, Number(both.deliveryCost) * 2 + 120);
});

test('swapping several pieces of one product: each returned piece covers one new piece', async () => {
  const order = await delivered([{ variantId: teeM, qty: 1 }, { variantId: teeL, qty: 1 }]);
  await prisma.productVariant.updateMany({ where: { productId: teeProduct }, data: { price: '2600.00' } });
  const items = order.items.map((item: { id: string }) => ({ itemId: item.id, qty: 1 }));
  const even = ok(await post('/admin/returns/preview', { orderId: order.id, items, newItems: [{ variantId: teeL, qty: 2 }], deliveryType: 'SelfPickup' }));
  assert.deepEqual([even.balance, even.newItems.length, even.newItems[0].sameProduct], ['0.00', 1, true]);
  const done = ok(await giveBack({ orderId: order.id }, { items, newItems: [{ variantId: teeL, qty: 3 }], deliveryType: 'SelfPickup' }));
  assert.equal(Number(done.balance), 2600, 'only the extra piece is paid, at the price of today');
  assert.equal(await stock(teeL), 6);
  ok(await post(`/admin/returns/${done.id}/cancel`));
  assert.equal(await stock(teeL), 9);
  // 6,100 less Rs 100.01 over three lines: the two tees were not worth exactly the same.
  const odd = await delivered([{ variantId: teeM, qty: 1 }, { variantId: teeL, qty: 2 }, { variantId: cap, qty: 1 }], { discount: { amount: '100.01', reason: 'Odd' } });
  const tees = odd.items.filter((item: { variantId: string }) => item.variantId !== cap).map((item: { id: string; qty: number }) => ({ itemId: item.id, qty: item.qty }));
  assert.equal(ok(await post('/admin/returns/preview', { orderId: odd.id, items: tees, newItems: [{ variantId: teeM, qty: 3 }], deliveryType: 'SelfPickup' })).balance, '0.00', 'exact to the paisa');
});

test('a refund gives back what was really paid after discounts, and never twice', async () => {
  const order = await delivered([{ variantId: teeM, qty: 3 }, { variantId: cap, qty: 1 }], { discount: { amount: '750', reason: 'Bulk' } });
  const source = await sourceOf({ orderId: order.id });
  const tee = source.items.find((item: { variantId: string }) => item.variantId === teeM);
  // 6000 + 1500 less 750: a tee was 1800, the cap 1350.
  assert.deepEqual([tee.unitValue, tee.left], ['1800.00', 3]);
  const first = ok(await giveBack({ orderId: order.id }, { reason: 'not_wanted', items: [{ itemId: tee.id, qty: 2, place: 'good' }], money: 'now', method: 'cash' }));
  assert.deepEqual([Number(first.balance), first.state.open, await stock(teeM)], [-3600, false, 9]);
  const capItem = source.items.find((item: { variantId: string }) => item.variantId === cap);
  ok(await giveBack({ orderId: order.id }, { reason: 'damaged', fault: 'store', items: [{ itemId: tee.id, qty: 1, place: 'damaged' }, { itemId: capItem.id, qty: 1, place: 'missing' }] }));
  assert.deepEqual([await stock(teeM), await stock(cap)], [9, 9], 'damaged and lost items stay out of stock');
  assert.match((await sourceOf({ orderId: order.id })).problem, /already returned/);
  assert.equal(await spend(), 0, 'nothing was kept, so nothing counts towards membership');
});

test('two requests at once return an item once, and a repeated request makes one return', async () => {
  const order = await delivered();
  const body = { orderId: order.id, items: [{ itemId: order.items[0].id, qty: 1 }], reason: 'not_wanted', fault: 'customer', expectedBalance: '-2000.00' };
  const answers = await Promise.all([post('/admin/returns', { ...body, requestId: randomUUID() }), post('/admin/returns', { ...body, requestId: randomUUID() })]);
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [201, 409]);
  const again = await delivered();
  const same = { ...body, orderId: again.id, items: [{ itemId: again.items[0].id, qty: 1 }], requestId: randomUUID() };
  const twins = await Promise.all([post('/admin/returns', same), post('/admin/returns', same)]);
  assert.equal(ok(twins[0]).id, ok(twins[1]).id);
  assert.equal(await prisma.orderReturn.count(), 2);
});

test('a counter sale is exchanged on the spot, and the customer must pay before taking it', async () => {
  const sale = await posSale();
  const body = { newItems: [{ variantId: hoodie, qty: 1 }], deliveryType: 'HandedOver' };
  const itemId = (await sourceOf({ posSaleId: sale.id })).items[0].id;
  refused(await giveBack({ posSaleId: sale.id }, body), 422, 'PAYMENT_INCOMPLETE');
  refused(await giveBack({ posSaleId: sale.id }, { ...body, money: 'courier' }), 422, 'COURIER_CANNOT_COLLECT');
  const done = ok(await giveBack({ posSaleId: sale.id }, { ...body, items: [{ itemId, qty: 1, place: 'good' }], money: 'now', method: 'cash' }));
  assert.deepEqual([Number(done.balance), done.replacementOrder.status, done.state.open], [500, 'delivered', false]);
  assert.deepEqual([await stock(teeM), await stock(hoodie)], [10, 9]);
  const sales = await dashboard();
  assert.deepEqual([sales.posSales, sales.webSales, sales.orderCount, sales.saleCount, sales.unitsSold], [2500, 0, 0, 1, 1], 'it stays a shop sale, and is not an extra order');
  assert.equal(ok(await api(`/admin/pos-sales/${sale.id}`)).returns.length, 1);
});

test('only what the customer has can be returned: not undelivered, cancelled or free things', async () => {
  const waiting = ok(await post('/admin/orders', { requestId: randomUUID(), source: 'phone', items: [{ variantId: teeM, qty: 1 }], customer: { name: 'Sita Rai', phone: '9811111111' }, deliveryType: 'SelfPickup', paymentMethod: 'qr', paymentReceived: true, expectedTotal: '2000.00' }));
  assert.match((await sourceOf({ orderId: waiting.id })).problem, /after it is delivered/);
  refused(await post('/admin/returns/preview', { orderId: waiting.id, items: [{ itemId: waiting.items[0].id, qty: 1 }] }), 409, 'RETURN_NOT_ALLOWED');
  const pr = await api('/pos/sales', { method: 'POST', cookie: cashierCookie, body: { items: [{ variantId: teeM, qty: 1 }], paymentMethod: 'cash', walkIn: true, manualDiscount: { kind: 'pr', reason: 'Influencer', recipient: 'Page' } } });
  assert.equal(pr.status, 201, JSON.stringify(pr.body));
  const { id } = await prisma.posSale.findFirstOrThrow({ where: { manualDiscountKind: 'pr' } });
  assert.match((await sourceOf({ posSaleId: id })).problem, /free/);
  const order = await delivered();
  refused(await post('/admin/returns/preview', { orderId: order.id, items: [{ itemId: 'nope', qty: 1 }] }), 404, 'RETURN_ITEM_NOT_FOUND');
  assert.equal((await post('/admin/returns/preview', { items: [{ itemId: order.items[0].id, qty: 1 }] })).status, 400);
  assert.equal((await api('/admin/returns', { cookie: cashierCookie })).status, 403);
  assert.equal((await api('/admin/returns', { cookie: null })).status, 401);
});

test('stock and prices are checked again when saving', async () => {
  const order = await delivered();
  const items = [{ itemId: order.items[0].id, qty: 1 }];
  const base = { orderId: order.id, items, requestId: randomUUID(), reason: 'wrong_size', fault: 'customer', deliveryType: 'SelfPickup' };
  await prisma.productVariant.update({ where: { id: teeL }, data: { stockQty: 0 } });
  assert.match(ok(await post('/admin/returns/preview', { orderId: order.id, items, newItems: [{ variantId: teeL, qty: 1 }], deliveryType: 'SelfPickup' })).problems[0], /none left/);
  refused(await post('/admin/returns', { ...base, newItems: [{ variantId: teeL, qty: 1 }], expectedBalance: '0' }), 409, 'INSUFFICIENT_STOCK');
  refused(await post('/admin/returns', { ...base, newItems: [{ variantId: hoodie, qty: 1 }], expectedBalance: '400' }), 409, 'PRICES_CHANGED');
  refused(await post('/admin/returns', { ...base, deliveryType: 'Door2Door', newItems: [{ variantId: hoodie, qty: 1 }], expectedBalance: '500' }), 422, 'DELIVERY_AREA_REQUIRED');
  refused(await giveBack({ orderId: order.id }, { newItems: [{ variantId: hoodie, qty: 1 }], deliveryType: 'Door2Door', branch: 'ITAHARI', customer: { name: 'Ram Thapa', phone: '9812345678' } }), 422, 'DELIVERY_DETAILS_MISSING');
  assert.deepEqual([await prisma.orderReturn.count(), await stock(hoodie), await spend()], [0, 10, 2000], 'a refused return leaves nothing behind');
  // The last piece came back in good state and goes straight out again.
  await prisma.productVariant.update({ where: { id: teeM }, data: { stockQty: 0 } });
  ok(await giveBack({ orderId: order.id }, { items: [{ ...items[0], place: 'good' }], newItems: [{ variantId: teeM, qty: 1 }], deliveryType: 'SelfPickup' }));
  assert.equal(await stock(teeM), 0);
});

test('a replacement waits until the customer paid, and the order page offers no way around it', async () => {
  const order = await delivered();
  const done = ok(await giveBack({ orderId: order.id }, { newItems: [{ variantId: hoodie, qty: 1 }], deliveryType: 'SelfPickup' }));
  const path = `/admin/orders/${done.replacementOrder.id}`;
  assert.deepEqual(ok(await api(path)).nextStatuses, ['packed']);
  refused(await api(`${path}/status`, { method: 'PATCH', body: { status: 'delivered' } }), 409, 'REPLACEMENT_NOT_PAID');
  refused(await api(`${path}/refund`, { method: 'PATCH', body: { action: 'request' } }), 409, 'REFUND_NOT_ELIGIBLE');
  refused(await api(`${path}/discount`, { method: 'PATCH', body: { discount: { amount: '100' }, reason: 'Test it', expectedTotal: '2400.00', moneyConfirmed: true } }), 409, 'DISCOUNT_NOT_ALLOWED');
  refused(await api(`/admin/orders/${order.id}/discount`, { method: 'PATCH', body: { discount: { amount: '100' }, reason: 'Test it', expectedTotal: '1900.00', moneyConfirmed: true } }), 409, 'DISCOUNT_NOT_ALLOWED');
  ok(await post(`/admin/returns/${done.id}/settle`, { method: 'cash' }));
  ok(await post(`/admin/returns/${done.id}/unsettle`));
  ok(await post(`/admin/returns/${done.id}/settle`, { method: 'qr' }));
  ok(await api(`${path}/status`, { method: 'PATCH', body: { status: 'delivered' } }));
  refused(await post(`/admin/returns/${done.id}/unsettle`), 409, 'RETURN_MONEY_STATE');
  const courierOrder = await delivered();
  const byCourier = ok(await giveBack({ orderId: courierOrder.id }, { newItems: [{ variantId: hoodie, qty: 1 }], ...courier }));
  ok(await api(`/admin/orders/${byCourier.replacementOrder.id}/status`, { method: 'PATCH', body: { status: 'packed' } }));
  refused(await post(`/admin/orders/${byCourier.replacementOrder.id}/shipment/ncm`), 409, 'REPLACEMENT_NOT_PAID');
  refused(await post(`/admin/orders/${byCourier.replacementOrder.id}/shipment/ncm/link`, { carrierOrderId: '55' }), 409, 'REPLACEMENT_NOT_PAID');
  assert.equal(bookings.length, 0);
});

test('a customer who pays by QR after all leaves nothing for the courier', async () => {
  const order = await delivered();
  const done = ok(await giveBack({ orderId: order.id }, { newItems: [{ variantId: hoodie, qty: 1 }], ...courier, money: 'courier' }));
  ok(await post(`/admin/returns/${done.id}/settle`, { method: 'qr' }));
  const path = `/admin/orders/${done.replacementOrder.id}`;
  const replacement = ok(await api(path));
  assert.deepEqual([replacement.paymentMethod, Number(replacement.codCollectionAmount), Number(replacement.advancePaymentAmount)], ['qr', 0, Number(replacement.total)]);
  ok(await api(`${path}/status`, { method: 'PATCH', body: { status: 'packed' } }));
  ok(await post(`${path}/shipment/ncm`));
  assert.equal(Number(bookings[0]!.cod_charge), 0);
});

test('cancelling puts everything back: stock, sales, membership and the items to return', async () => {
  const order = await delivered();
  const before = { spend: await spend(), sales: (await dashboard()).totalSales };
  const done = ok(await giveBack({ orderId: order.id }, { items: [{ itemId: order.items[0].id, qty: 1, place: 'good' }], newItems: [{ variantId: hoodie, qty: 1 }], deliveryType: 'SelfPickup', money: 'now', method: 'cash' }));
  assert.deepEqual([await spend(), (await dashboard()).totalSales, await stock(teeM), await stock(hoodie)], [2500, 2500, 10, 9]);
  refused(await post(`/admin/returns/${done.id}/cancel`), 409, 'RETURN_MONEY_STATE');
  ok(await post(`/admin/returns/${done.id}/unsettle`));
  const cancelled = ok(await post(`/admin/returns/${done.id}/cancel`));
  assert.deepEqual([cancelled.state.cancelled, cancelled.state.open, cancelled.replacementOrder.status], [true, false, 'cancelled']);
  assert.deepEqual([await spend(), (await dashboard()).totalSales, await stock(teeM), await stock(hoodie)], [before.spend, before.sales, 9, 10]);
  refused(await post(`/admin/returns/${done.id}/cancel`), 409, 'RETURN_CANCELLED');
  refused(await post(`/admin/returns/${done.id}/items/${done.items[0].id}/place`, { place: 'awaiting' }), 409, 'RETURN_CANCELLED');
  assert.equal((await sourceOf({ orderId: order.id })).items[0].left, 1, 'the item can be returned again');
  assert.equal((await report()).summary.cancelled.count, 0, 'an undone replacement is not a cancelled customer order');
});

test('a refused replacement goes back into stock and the Admin chooses again', async () => {
  const order = await delivered();
  const done = ok(await giveBack({ orderId: order.id }, { newItems: [{ variantId: hoodie, qty: 1 }], ...courier, money: 'courier' }));
  const replacementId = done.replacementOrder.id as string;
  ok(await api(`/admin/orders/${replacementId}/status`, { method: 'PATCH', body: { status: 'packed' } }));
  ok(await post(`/admin/orders/${replacementId}/shipment/ncm`));
  history = ['Pickup Order Created', 'Sent for Delivery', 'Returned to Warehouse', 'Sent to Vendor', 'Delivered'];
  await syncNcmShipment(replacementId);
  assert.equal(await stock(hoodie), 10, 'the courier brought it back');
  const back = ok(await api(`/admin/returns/${done.id}`));
  assert.deepEqual([back.state.cameBack, back.state.open, back.state.canCancel], [true, true, true]);
  assert.equal((await api('/admin/returns/summary')).body.open, 1);
  refused(await api(`/admin/orders/${replacementId}/refund`, { method: 'PATCH', body: { action: 'request' } }), 409, 'REFUND_NOT_ELIGIBLE');
  assert.equal((await dashboard()).totalSales, 0, 'neither item is sold while it is open');
  ok(await post(`/admin/returns/${done.id}/cancel`));
  assert.equal(await stock(hoodie), 10, 'not put back a second time');
  const refund = ok(await giveBack({ orderId: order.id }, { reason: 'not_wanted' }));
  assert.equal(Number(refund.balance), -2000);
  assert.equal(await spend(), 0);
});

test('a replacement that is wrong too is returned from its own order, and membership follows the first purchase', async () => {
  const order = await delivered();
  const first = ok(await giveBack({ orderId: order.id }, { newItems: [{ variantId: hoodie, qty: 1 }], deliveryType: 'HandedOver', money: 'now', method: 'cash' }));
  assert.equal(await spend(), 2500);
  const second = ok(await giveBack({ orderId: first.replacementOrder.id }, { newItems: [{ variantId: cap, qty: 1 }], deliveryType: 'HandedOver' }));
  assert.equal(Number(second.balance), -1000);
  assert.equal(await spend(), 1500);
  assert.equal((await dashboard()).totalSales, 1500);
  const customer = (await api('/admin/customers')).body.data[0];
  assert.deepEqual([Number(customer.eligibleNetSpend), Number(customer.lifetimeNetSpend)], [1500, 1500]);
  assert.equal((await countPastOrders(prisma, { apply: false })).orders, 0, 'replacements are never counted as orders of their own');
  const third = ok(await giveBack({ orderId: second.replacementOrder.id }, { reason: 'not_wanted' }));
  assert.equal(Number(third.balance), -1500);
  assert.deepEqual([await spend(), (await dashboard()).totalSales], [0, 0]);
});

test('pieces arrive one by one, and a wrong tick can be undone until the piece is sold', async () => {
  const order = await delivered([{ variantId: teeM, qty: 2 }]);
  const done = ok(await giveBack({ orderId: order.id }, { items: [{ itemId: order.items[0].id, qty: 2 }] }));
  const place = (body: unknown) => post(`/admin/returns/${done.id}/items/${done.items[0].id}/place`, body);
  ok(await place({ place: 'good', qty: 1 }));
  refused(await place({ place: 'damaged', qty: 2 }), 409, 'RETURN_ITEM_STATE');
  const both = ok(await place({ place: 'damaged' }));
  assert.deepEqual([both.items[0].goodQty, both.items[0].damagedQty, both.items[0].awaitingQty, await stock(teeM)], [1, 1, 0, 9]);
  ok(await place({ place: 'awaiting' }));
  assert.equal(await stock(teeM), 8);
  refused(await place({ place: 'awaiting' }), 409, 'RETURN_ITEM_STATE');
  ok(await place({ place: 'good' }));
  await prisma.productVariant.update({ where: { id: teeM }, data: { stockQty: 0 } });
  refused(await place({ place: 'awaiting' }), 409, 'RETURNED_ITEM_SOLD');
  refused(await post(`/admin/returns/${done.id}/cancel`), 409, 'RETURNED_ITEM_SOLD');
  assert.equal(ok(await api(`/admin/returns/${done.id}`)).state.cancelled, false);
});

test('reports, the dashboard and the Excel file agree', async () => {
  const order = await delivered([{ variantId: teeM, qty: 1 }, { variantId: cap, qty: 1 }]);
  const teeItem = order.items.find((item: { variantId: string }) => item.variantId === teeM).id;
  ok(await giveBack({ orderId: order.id }, { items: [{ itemId: teeItem, qty: 1, place: 'damaged' }], newItems: [{ variantId: hoodie, qty: 1 }], deliveryType: 'SelfPickup', money: 'now', method: 'qr' }));
  const [screen, overview] = [await dashboard(), await report()];
  assert.deepEqual([screen.totalSales, screen.socialSales, screen.webReceived, screen.orderCount, screen.unitsSold], [4000, 4000, 4000, 1, 2]);
  assert.deepEqual(screen.returns, { count: 1, units: 1, value: 2000 });
  const { summary } = overview;
  assert.deepEqual([summary.netSales, summary.units, summary.transactions, summary.returns.replacedValue], [4000, 2, 1, 2500]);
  // Three pieces left the shop for good at Rs 500 each: the damaged one is lost.
  assert.deepEqual([summary.cost, summary.grossProfit], [1500, 2500]);
  assert.equal(overview.payments.reduce((sum: number, row: { amount: number }) => sum + row.amount, 0), 4000, 'money in equals what the customer paid');
  const file = await realFetch(`${baseUrl}/api/v1/admin/reports/export?from=${today()}&to=${today()}`, { headers: { Cookie: adminCookie } });
  assert.equal(file.status, 200);
  assert.ok((await file.arrayBuffer()).byteLength > 1000);
});

test('a customer added to a shop sale later gets credit only for what they kept', async () => {
  const sale = await posSale([{ variantId: teeM, qty: 2 }]);
  ok(await giveBack({ posSaleId: sale.id }, { newItems: [{ variantId: cap, qty: 1 }], deliveryType: 'HandedOver' }));
  const profile = await prisma.customerProfile.create({ data: { fullName: 'Hari KC', normalizedPhone: '+9779822222222' } });
  ok(await api(`/admin/pos-sales/${sale.id}/customer`, { method: 'PATCH', body: { customerProfileId: profile.id } }));
  assert.equal(await spend(), 3500);
  const customer = (await api('/admin/customers')).body.data[0];
  assert.equal(Number(customer.lifetimeNetSpend), 3500);
});
