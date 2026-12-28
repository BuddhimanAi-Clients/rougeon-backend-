import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { after, before, beforeEach, mock, test } from 'node:test';
import { ProductStatus, UserRole } from '@prisma/client';
import { app } from '../../src/app.js';
import { countOrderForMembership } from '../../src/shared/customers/order-customer.service.js';
import { prisma } from '../../src/configs/database.config.js';
import { pushWaitingNotifications } from '../../src/shared/notifications/notification.service.js';
import { setPushSender, type PushMessage } from '../../src/shared/notifications/push.service.js';
import { bookNcmShipment, refreshNcmShipment } from '../../src/shared/shipping/shipping.service.js';

const realFetch = globalThis.fetch;
let server: Server;
let baseUrl: string;
let ownerCookie: string;
let cashierCookie: string;
let variantId: string;
let history: string[];
let sequence = 0;
let sent: PushMessage[] = [];

async function api(path: string, options: { method?: string; body?: unknown; cookie?: string | null } = {}) {
  const cookie = options.cookie === undefined ? ownerCookie : options.cookie;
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
const truncate = () => prisma.$executeRawUnsafe('TRUNCATE TABLE "email_outbox", "payments", "order_items", "orders", "inventory_logs", "product_variants", "products", "categories", "sessions", "accounts", "verifications", "users" RESTART IDENTITY CASCADE');

const clearOrders = () => prisma.$executeRawUnsafe('TRUNCATE TABLE "orders", "customer_profiles" CASCADE');

/** Rs 950 of goods and Rs 100 delivery; Rs 195 paid in advance, Rs 855 for the courier to collect. */
async function paidOrder(method: 'cod' | 'qr' = 'cod') {
  sequence += 1;
  return prisma.order.create({ data: {
    orderNumber: `WEB-CASH-${sequence}`, status: 'packed', paymentStatus: 'paid', paymentMethod: method, subtotal: '950', shippingFee: '100', total: '1050',
    advancePaymentAmount: method === 'cod' ? '195' : '1050', codCollectionAmount: method === 'cod' ? '855' : '0',
    shippingBranch: 'ITAHARI', guestName: 'Sita Rai', guestPhone: '9812345678', guestFullAddress: 'Main Road', guestCity: 'ITAHARI',
    items: { create: { variantId, productName: 'Tee', variantSku: 'CASH-TEE', variantSize: 'M', variantColor: 'Black', qty: 1, price: '950' } },
    payments: { create: { method, amount: method === 'cod' ? '195' : '1050', status: 'success', paidAt: new Date() } },
  } });
}
async function finish(id: string, states: string[]) {
  history = ['Pickup Order Created'];
  await bookNcmShipment(id, {});
  history = states;
  await refreshNcmShipment(id);
}
const sales = async () => (await api('/admin/dashboards/sales?range=today')).body;
const DELIVERED = ['Pickup Order Created', 'Sent for Delivery', 'Delivered'];

before(async () => {
  let carrier = 9100;
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== 'ncm.test') return realFetch(input, init);
    if (url.pathname === '/api/v1/order/create') { carrier += 1; return Response.json({ orderid: carrier }); }
    if (url.pathname === '/api/v1/order') return Response.json({ last_delivery_status: 'Pickup Order Created' });
    return Response.json(history.map((status, index) => ({ status, added_time: new Date(Date.UTC(2026, 11, 20, index)).toISOString() })).reverse());
  });
  setPushSender(async (_target, payload) => { sent.push(JSON.parse(payload) as PushMessage); });
  await truncate();
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => { resolve(); }); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server has no TCP address');
  baseUrl = `http://127.0.0.1:${address.port}`;
  ownerCookie = await signUp('owner@example.com', UserRole.admin);
  cashierCookie = await signUp('till@example.com', UserRole.cashier);
  const category = await prisma.category.create({ data: { name: 'Tops', slug: 'tops' } });
  const product = await prisma.product.create({
    data: { categoryId: category.id, name: 'Tee', slug: 'cash-tee', description: 'Tee', images: [], status: ProductStatus.active, variants: { create: { sku: 'CASH-TEE', size: 'M', color: 'Black', price: '950', stockQty: 50 } } },
    include: { variants: true },
  });
  variantId = product.variants[0]!.id;
});
beforeEach(async () => { await pushWaitingNotifications(); await clearOrders(); sent = []; });
after(async () => {
  setPushSender(null);
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  await pushWaitingNotifications();
  mock.restoreAll();
  await truncate();
  await prisma.$disconnect();
});

test('a cash on delivery sale counts its clothes as sales, and its cash arrives with the delivery', async () => {
  const order = await paidOrder();
  let now = await sales();
  assert.deepEqual([now.webSales, now.webReceived, now.webToCollect, now.orderCount], [950, 195, 855, 1]);
  assert.equal(now.totalSales, 950);
  assert.deepEqual(now.deliveryCharged, { orders: 1, amount: 100 });
  assert.deepEqual((await api('/admin/courier-cash/summary')).body, { due: { orders: 0, amount: 0 }, onTheWay: { orders: 1, amount: 855 } });

  await finish(order.id, DELIVERED);
  now = await sales();
  assert.deepEqual([now.webSales, now.webReceived, now.webToCollect], [950, 1050, 0]);
  assert.deepEqual((await api('/admin/courier-cash/summary')).body, { due: { orders: 1, amount: 855 }, onTheWay: { orders: 0, amount: 0 } });
});

test('a social order counts today with what was typed, and the courier completes it', async () => {
  const owner = await prisma.user.findFirstOrThrow({ where: { role: UserRole.admin } });
  const qr = await prisma.paymentQrConfiguration.create({ data: { objectKey: 'qr/cash.png', publicUrl: 'https://cdn.example.com/qr.png', detectedMimeType: 'image/png', byteSize: 10, providerName: 'Bank', accountName: 'ROGUEON', accountIdentifier: '1', instructions: 'Pay.', isActive: true, activatedAt: new Date(), codMerchandiseAdvancePercent: 10, uploadedById: owner.id } });
  const order = { items: [{ variantId, qty: 1 }], paymentMethod: 'cod', branch: 'ITAHARI' };
  const { total: quoted, fee: quotedFee } = (await api('/admin/orders/preview', { method: 'POST', body: order })).body.data.delivery;
  const [total, fee] = [Number(quoted), Number(quotedFee)];
  history = ['Pickup Order Created'];
  const made = await api('/admin/orders', { method: 'POST', body: { ...order, requestId: randomUUID(), source: 'instagram', customer: { name: 'Sita Rai', phone: '9812345678', address: 'Main Road' }, paymentReceived: true, amountReceived: '300', expectedTotal: String(total), bookNow: true } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  await paidOrder();
  let now = await sales();
  assert.deepEqual([now.webSales, now.socialSales, now.socialOrderCount, now.orderCount, now.webReceived], [total - fee + 950, total - fee, 1, 2, 300 + 195]);
  assert.deepEqual(now.deliveryCharged, { orders: 2, amount: fee + 100 });
  history = DELIVERED;
  await refreshNcmShipment(made.body.data.id);
  now = await sales();
  assert.deepEqual([now.webReceived, now.webToCollect], [total + 195, 855]);
  assert.equal((await api('/admin/courier-cash/summary')).body.due.amount, total - 300);
  await clearOrders();
  await prisma.paymentQrConfiguration.delete({ where: { id: qr.id } });
});

test('a returned parcel is no longer a sale and no cash is expected', async () => {
  const order = await paidOrder();
  await prisma.$transaction((transaction) => countOrderForMembership(transaction, order, new Date()));
  assert.equal(Number((await prisma.customerMembershipYear.findFirstOrThrow()).eligibleNetSpend), 950);
  await finish(order.id, ['Pickup Order Created', 'Sent for Delivery', 'Sent to Vendor', 'Delivered']);
  const now = await sales();
  assert.deepEqual([now.webSales, now.webReceived, now.webToCollect, now.orderCount, now.unitsSold], [0, 0, 0, 0, 0]);
  assert.deepEqual(now.deliveryCharged, { orders: 0, amount: 0 });
  assert.deepEqual((await api('/admin/courier-cash/summary')).body.due, { orders: 0, amount: 0 });
  assert.equal(Number((await prisma.customerMembershipYear.findFirstOrThrow()).eligibleNetSpend), 0, 'and no membership spend');
});

test('the Admin ticks off cash that reached the bank, and can take it back', async () => {
  const [first, second, travelling, full] = [await paidOrder(), await paidOrder(), await paidOrder(), await paidOrder('qr')];
  await finish(first.id, DELIVERED);
  await finish(second.id, DELIVERED);
  await finish(full.id, DELIVERED);
  const due = (await api('/admin/courier-cash')).body;
  assert.deepEqual(due.data.map((row: { id: string }) => row.id), [first.id, second.id], 'fully paid orders have no courier cash');
  assert.deepEqual([due.data[0].amount, due.data[0].customer, due.data[0].trackingId !== null], [855, 'Sita Rai', true]);

  const marked = await api('/admin/courier-cash', { method: 'PATCH', body: { orderIds: [first.id, travelling.id], received: true } });
  assert.equal(marked.body.data.changed, 1, 'an undelivered order cannot be ticked off');
  assert.deepEqual(marked.body.data.summary.due, { orders: 1, amount: 855 });
  const received = (await api('/admin/courier-cash?view=received')).body.data;
  assert.deepEqual([received.length, received[0].id, received[0].receivedBy], [1, first.id, 'owner']);
  assert.equal((await api('/admin/courier-cash', { method: 'PATCH', body: { orderIds: [first.id], received: true } })).body.data.changed, 0);
  assert.ok((await api(`/admin/orders/${first.id}`)).body.data.codReceivedAt);

  await api('/admin/courier-cash', { method: 'PATCH', body: { orderIds: [first.id], received: false } });
  assert.equal((await api('/admin/courier-cash')).body.summary.due.amount, 1710);
});

test('courier news is pushed to the Admin, and a cancelled booking asks to be booked again', async () => {
  await api('/admin/notifications/push', { method: 'PUT', body: { endpoint: 'https://fcm.googleapis.com/fcm/send/phone', keys: { p256dh: 'p256dh-key', auth: 'auth-key' } } });
  const delivered = await paidOrder();
  await finish(delivered.id, DELIVERED);
  await refreshNcmShipment(delivered.id);
  await pushWaitingNotifications();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.title, 'Delivered · Rs 855 collected');
  assert.match(sent[0]!.body, /Sita Rai/);
  assert.equal(sent[0]!.url, `/orders/${delivered.id}`);

  const cancelled = await paidOrder();
  await finish(cancelled.id, ['Pickup Order Created', 'Cancelled']);
  const row = async () => (await api('/admin/notifications')).body.data.items.find((item: { orderId: string }) => item.orderId === cancelled.id);
  assert.deepEqual([(await row()).kind, (await row()).state], ['booking_cancelled', 'to_book']);
  await bookNcmShipment(cancelled.id, {});
  assert.equal((await row()).state, 'done');
});

test('only Admins see courier cash', async () => {
  assert.equal((await api('/admin/courier-cash', { cookie: cashierCookie })).status, 403);
  assert.equal((await api('/admin/courier-cash', { method: 'PATCH', cookie: cashierCookie, body: { orderIds: ['x'], received: true } })).status, 403);
  assert.equal((await api('/admin/courier-cash', { method: 'PATCH', body: { orderIds: [], received: true } })).status, 400);
});
