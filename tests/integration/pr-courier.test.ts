import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, beforeEach, mock, test } from 'node:test';
import { ProductStatus, UserRole } from '@prisma/client';
import { app } from '../../src/app.js';
import { prisma } from '../../src/configs/database.config.js';
import { syncShipmentsInTransit } from '../../src/shared/shipping/shipping.service.js';

const realFetch = globalThis.fetch;
let server: Server;
let baseUrl: string;
let cashierCookie: string;
let adminCookie: string;
let tee: string;
let hoodie: string;
let bookings: Array<Record<string, unknown>> = [];
let history: string[] = ['Pickup Order Created'];
let bookingId = 9000;

const DELIVERY = { name: 'Asha Rai', phone: '9812345678', address: 'Main Road, Itahari-3', branch: 'ITAHARI' };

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
  return (await api('/auth/sign-in/email', { method: 'POST', body: credentials, cookie: null })).cookie!;
}

async function truncate() {
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "email_outbox", "payments", "order_items", "orders", "pos_sale_items", "pos_sales", "customer_profiles", "inventory_logs", "product_variants", "products", "categories", "sessions", "accounts", "verifications", "users" RESTART IDENTITY CASCADE');
}

const stock = async (id: string) => (await prisma.productVariant.findUniqueOrThrow({ where: { id } })).stockQty;
const give = (manualDiscount: Record<string, unknown>, items = [{ variantId: tee, qty: 1 }], extra: Record<string, unknown> = {}) => api('/pos/sales', {
  method: 'POST', cookie: cashierCookie, body: { paymentMethod: 'cash', items, manualDiscount: { kind: 'pr', recipient: '@asha.styles', reason: 'Influencer seeding', ...manualDiscount }, ...extra },
});
async function parcel(items?: Array<{ variantId: string; qty: number }>, delivery: Record<string, unknown> = DELIVERY) {
  const sale = await give({ delivery }, items);
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  const order = await prisma.order.findUniqueOrThrow({ where: { posSaleId: sale.body.data.id } });
  return { saleId: sale.body.data.id as string, sale: sale.body.data, id: order.id, orderNumber: order.orderNumber };
}
const setStatus = (id: string, status: string) => api(`/admin/orders/${id}/status`, { method: 'PATCH', body: { status } });
const book = (id: string, body: unknown = {}) => api(`/admin/orders/${id}/shipment/ncm`, { method: 'POST', body });

before(async () => {
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== 'ncm.test') return realFetch(input, init);
    if (url.pathname === '/api/v1/order/create') {
      bookings.push(JSON.parse(String(init?.body)));
      bookingId += 1;
      return Response.json({ orderid: bookingId });
    }
    if (url.pathname === '/api/v1/order') return Response.json({ last_delivery_status: history.at(-1) });
    return Response.json(history.map((status, index) => ({ status, added_time: new Date(Date.UTC(2026, 8, 10, index)).toISOString() })).reverse());
  });
  await truncate();
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => { resolve(); }); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server has no TCP address');
  baseUrl = `http://127.0.0.1:${address.port}`;
  cashierCookie = await signUp('till@example.com', UserRole.cashier);
  adminCookie = await signUp('owner@example.com', UserRole.admin);
  const category = await prisma.category.create({ data: { name: 'Tops', slug: 'tops' } });
  const product = await prisma.product.create({
    data: { categoryId: category.id, name: 'Logo Tee', slug: 'logo-tee', description: 'Tee', images: [], status: ProductStatus.active,
      variants: { create: [{ sku: 'TEE-M', size: 'M', color: 'Black', price: '2000.00', stockQty: 20 }, { sku: 'HOOD-M', size: 'M', color: 'Grey', price: '5000.00', stockQty: 10 }] } },
    include: { variants: true },
  });
  tee = product.variants.find((variant) => variant.sku === 'TEE-M')!.id;
  hoodie = product.variants.find((variant) => variant.sku === 'HOOD-M')!.id;
});

beforeEach(async () => {
  bookings = [];
  history = ['Pickup Order Created'];
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "email_outbox", "orders", "pos_sales", "inventory_logs" CASCADE');
  await prisma.productVariant.update({ where: { id: tee }, data: { stockQty: 20 } });
  await prisma.productVariant.update({ where: { id: hoodie }, data: { stockQty: 10 } });
});

after(async () => {
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  mock.restoreAll();
  await truncate();
  await prisma.$disconnect();
});

test('a PR giveaway by courier becomes a free order that is ready to pack', async () => {
  const { sale, id, saleId } = await parcel([{ variantId: tee, qty: 2 }, { variantId: hoodie, qty: 1 }]);
  assert.equal(sale.total, '0.00');
  assert.match(sale.delivery.orderNumber, /^PR-\d{8}-[0-9A-F]{10}$/);
  assert.deepEqual({ ...sale.delivery, orderNumber: '' }, { orderNumber: '', status: 'confirmed', name: 'Asha Rai', phone: '+9779812345678', address: 'Main Road, Itahari-3', branch: 'ITAHARI', deliveryType: 'Door2Door', trackingId: null, carrierStatus: null });
  assert.equal(await stock(tee), 18, 'stock leaves once, at the till');
  assert.equal(await stock(hoodie), 9);

  const order = (await api(`/admin/orders/${id}`)).body.data;
  assert.equal(order.total, '0');
  assert.equal(order.codCollectionAmount, '0');
  assert.equal(order.subtotal, '9000');
  assert.equal(order.items.length, 2);
  assert.equal(order.payments.length, 0);
  assert.equal(order.userId, null);
  assert.equal(order.guestEmail, null);
  assert.ok(Number(order.shippingDeliveryFee) > 0, 'the store sees what the courier costs');
  assert.equal(order.shippingFee, '0', 'and the receiver is not charged it');
  assert.equal(order.posSale.id, saleId);
  assert.equal(order.posSale.prRecipient, '@asha.styles');
  assert.equal(await prisma.emailOutbox.count(), 0);
});

test('handing it over makes no order, and wrong details are refused before stock moves', async () => {
  const handed = await give({});
  assert.equal(handed.status, 201);
  assert.equal(handed.body.data.delivery, null);
  assert.equal(await prisma.order.count(), 0);
  assert.equal((await give({ delivery: { ...DELIVERY, phone: '12345678' } })).status, 422);
  assert.equal((await give({ delivery: { ...DELIVERY, address: '' } })).status, 400);
  assert.equal((await give({ delivery: { ...DELIVERY, branch: '' } })).status, 400);
  const discount = await api('/pos/sales', { method: 'POST', cookie: cashierCookie, body: { paymentMethod: 'cash', items: [{ variantId: tee, qty: 1 }], customerProfileId: 'x', manualDiscount: { kind: 'discount', percent: '10', reason: 'Regular', delivery: DELIVERY } } });
  assert.equal(discount.status, 400);
  assert.equal((await give({ delivery: DELIVERY }, [{ variantId: tee, qty: 50 }])).status, 409, 'not enough stock');
  assert.equal(await prisma.order.count(), 0);
  assert.equal(await stock(tee), 19);
});

test('an admin finds, packs and books it with the same button, and the courier collects nothing', async () => {
  const { id, orderNumber, saleId } = await parcel();
  await prisma.order.create({ data: { orderNumber: 'WEB-1', status: 'pending', paymentStatus: 'unpaid', paymentMethod: 'qr', subtotal: '1', shippingFee: '0', total: '1', guestName: 'Buyer' } });
  assert.deepEqual((await api('/admin/orders?kind=pr')).body.data.map((row: { orderNumber: string }) => row.orderNumber), [orderNumber]);
  assert.deepEqual((await api('/admin/orders?kind=web')).body.data.map((row: { orderNumber: string }) => row.orderNumber), ['WEB-1']);
  assert.equal((await api('/admin/orders')).body.data.length, 2);
  assert.equal((await api('/admin/orders?search=asha.styles')).body.data[0].posSale.prRecipient, '@asha.styles');

  assert.equal((await book(id)).body.error.code, 'ORDER_NOT_PACKED');
  assert.equal((await setStatus(id, 'packed')).status, 200);
  assert.equal((await book(id, { weightGrams: 500, collectionAmount: '999' })).status, 201);
  assert.equal(bookings.length, 1);
  assert.equal(bookings[0]!.cod_charge, '0');
  assert.equal(bookings[0]!.name, 'Asha Rai');
  assert.equal(bookings[0]!.phone, '9812345678');
  assert.equal(bookings[0]!.vref_id, orderNumber.slice(-10));

  history = ['Pickup Order Created', 'Sent for Delivery', 'Delivered'];
  await syncShipmentsInTransit();
  const seen = (await api(`/pos/sales/${saleId}`, { cookie: cashierCookie })).body.data;
  assert.equal(seen.delivery.status, 'delivered');
  assert.equal(seen.delivery.trackingId, String(bookingId));
  assert.equal((await api('/pos/sales', { cookie: cashierCookie })).body.data[0].delivery.status, 'delivered');
  assert.equal(await prisma.emailOutbox.count(), 0, 'no receipt is emailed for a gift');
});

test('the address can be corrected until the parcel is booked', async () => {
  const { id } = await parcel();
  const change = (body: unknown) => api(`/admin/orders/${id}/delivery`, { method: 'PATCH', body });
  const changed = await change({ ...DELIVERY, address: 'Lakeside, Pokhara', branch: 'POKHARA', deliveryType: 'Door2Branch', phone: '9800000009' });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(changed.body.data.shippingBranch, 'POKHARA');
  assert.equal(changed.body.data.guestPhone, '+9779800000009');
  assert.equal((await api(`/admin/orders/${id}/delivery`, { method: 'PATCH', body: DELIVERY, cookie: cashierCookie })).status, 403);
  await setStatus(id, 'packed');
  await book(id);
  assert.equal(bookings[0]!.branch, 'POKHARA');
  assert.equal((await change(DELIVERY)).body.error.code, 'PR_PARCEL_ALREADY_SENT');
  const web = await prisma.order.create({ data: { orderNumber: 'WEB-2', status: 'confirmed', paymentStatus: 'paid', paymentMethod: 'qr', subtotal: '1', shippingFee: '0', total: '1' } });
  assert.equal((await api(`/admin/orders/${web.id}/delivery`, { method: 'PATCH', body: DELIVERY })).body.error.code, 'NOT_A_PR_ORDER');
});

test('cancelling before it is sent puts the stock back once; a website order still cannot be cancelled this way', async () => {
  const { id } = await parcel([{ variantId: tee, qty: 3 }]);
  assert.equal(await stock(tee), 17);
  await setStatus(id, 'packed');
  const results = await Promise.all([setStatus(id, 'cancelled'), setStatus(id, 'cancelled')]);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
  assert.equal(await stock(tee), 20);
  const sent = await parcel();
  await setStatus(sent.id, 'packed');
  await book(sent.id);
  assert.equal((await setStatus(sent.id, 'cancelled')).status, 409);
  const web = await prisma.order.create({ data: { orderNumber: 'WEB-3', status: 'confirmed', paymentStatus: 'paid', paymentMethod: 'qr', subtotal: '1', shippingFee: '0', total: '1' } });
  assert.equal((await setStatus(web.id, 'cancelled')).body.error.code, 'INVALID_ORDER_TRANSITION');
});

test('a parcel that comes back restores stock and no longer counts as given away', async () => {
  const { id } = await parcel([{ variantId: tee, qty: 2 }]);
  await parcel([{ variantId: hoodie, qty: 1 }]);
  await give({}, [{ variantId: hoodie, qty: 1 }]);
  const sales = async () => (await api('/admin/dashboards/sales?range=today')).body;
  const before = await sales();
  assert.equal(before.prGiveaways.sales, 3);
  assert.equal(before.prGiveaways.units, 4);
  assert.equal(before.prGiveaways.parcels, 2);
  assert.ok(before.prGiveaways.deliveryFee > 0);
  assert.equal(before.totalSales, 0);
  assert.equal(before.orderCount, 0);
  assert.equal(before.topProducts.length, 0, 'gifts are not best sellers');

  await setStatus(id, 'packed');
  await book(id);
  history = ['Pickup Order Created', 'Sent for Delivery', 'Sent to Vendor', 'Delivered'];
  await syncShipmentsInTransit();
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id } })).status, 'cancelled');
  assert.equal(await stock(tee), 20);
  const later = await sales();
  assert.equal(later.prGiveaways.units, 2);
  assert.equal(later.prGiveaways.parcels, 1);
  assert.equal(later.prGiveaways.deliveryFee, before.prGiveaways.deliveryFee / 2);

  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kathmandu' }).format(new Date());
  const report = (await api(`/admin/reports?from=${day}&to=${day}`)).body.data;
  assert.equal(report.summary.giveaways.tickets, 2);
  assert.equal(report.summary.giveaways.units, 2);
  assert.equal(report.summary.giveaways.deliveryFee, later.prGiveaways.deliveryFee);
  assert.equal(report.summary.cancelled.count, 0, 'a returned gift is not a cancelled sale');
  assert.equal(report.summary.netSales, 0);
});

test('receivers sent to before can be picked again, latest details first', async () => {
  await parcel(undefined, DELIVERY);
  await parcel(undefined, { ...DELIVERY, address: 'New house, Itahari-6' });
  await give({ recipient: '@bikash', delivery: { ...DELIVERY, name: 'Bikash Lama', phone: '9811111111', branch: 'POKHARA' } });
  const list = async (search = '') => (await api(`/pos/sales/pr-receivers${search ? `?search=${search}` : ''}`, { cookie: cashierCookie })).body.data;
  const all = await list();
  assert.deepEqual(all.map((row: { name: string }) => row.name), ['Bikash Lama', 'Asha Rai']);
  assert.equal(all[1].address, 'New house, Itahari-6');
  assert.equal(all[1].recipient, '@asha.styles');
  assert.equal((await list('bikash')).length, 1);
  assert.equal((await list('nobody')).length, 0);
  assert.equal((await api('/pos/sales/pr-receivers', { cookie: null })).status, 401);
});
