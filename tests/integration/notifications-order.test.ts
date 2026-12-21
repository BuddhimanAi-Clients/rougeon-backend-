import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { ProductStatus, UserRole } from '@prisma/client';
import { app } from '../../src/app.js';
import { prisma } from '../../src/configs/database.config.js';
import { notifyPaymentSubmitted, pushWaitingNotifications } from '../../src/shared/notifications/notification.service.js';
import { isPushEndpoint, setPushSender, type PushMessage } from '../../src/shared/notifications/push.service.js';

let server: Server;
let baseUrl: string;
let ownerCookie: string;
let secondCookie: string;
let cashierCookie: string;
let tee: string;
let sent: Array<{ endpoint: string; message: PushMessage; topic: string }> = [];
let failWith: Record<string, number> = {};

const device = (name: string) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${name}`, keys: { p256dh: 'p256dh-key', auth: 'auth-key' } });

async function api(path: string, options: { method?: string; body?: unknown; cookie?: string | null } = {}) {
  const cookie = options.cookie === undefined ? ownerCookie : options.cookie;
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

/** A guest buys through the real website routes. */
async function buy(name = 'Asha Rai', qty = 2) {
  const added = await api('/cart/items', { method: 'POST', cookie: null, body: { variantId: tee, qty } });
  assert.ok(added.cookie, JSON.stringify(added.body));
  const checkout = await api('/checkout', { method: 'POST', cookie: added.cookie, body: {
    guest: { name, phone: '9822222222', fullAddress: 'Main road 3', city: 'Itahari', ncmBranch: 'ITAHARI' },
  } });
  assert.equal(checkout.status, 201, JSON.stringify(checkout.body));
  return checkout.body.data.order as { id: string; orderNumber: string };
}
const list = async (cookie = ownerCookie) => (await api('/admin/notifications', { cookie })).body.data;
const truncate = () => prisma.$executeRawUnsafe('TRUNCATE TABLE "push_keys", "payments", "order_items", "orders", "pos_sale_items", "pos_sales", "carts", "inventory_logs", "product_variants", "products", "categories", "payment_qr_configurations", "sessions", "accounts", "verifications", "users" RESTART IDENTITY CASCADE');

before(async () => {
  setPushSender(async (target, payload, topic) => {
    const name = target.endpoint.split('/').at(-1)!;
    if (failWith[name]) throw Object.assign(new Error('push failed'), { statusCode: failWith[name] });
    sent.push({ endpoint: name, message: JSON.parse(payload) as PushMessage, topic });
  });
  await truncate();
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => { resolve(); }); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server has no TCP address');
  baseUrl = `http://127.0.0.1:${address.port}`;
  const owner = await signUp('owner@example.com', UserRole.admin);
  ownerCookie = owner.cookie;
  secondCookie = (await signUp('second@example.com', UserRole.admin)).cookie;
  cashierCookie = (await signUp('till@example.com', UserRole.cashier)).cookie;
  const category = await prisma.category.create({ data: { name: 'Tops', slug: 'tops' } });
  const product = await prisma.product.create({
    data: { categoryId: category.id, name: 'Logo Tee', slug: 'logo-tee', description: 'Tee', images: [], status: ProductStatus.active, variants: { create: { sku: 'TEE-M', size: 'M', color: 'Black', price: '1250.00', stockQty: 100 } } },
    include: { variants: true },
  });
  tee = product.variants[0]!.id;
  await prisma.paymentQrConfiguration.create({ data: {
    objectKey: 'test-qr', publicUrl: 'https://cdn.example.com/qr.png', detectedMimeType: 'image/png', byteSize: 100, providerName: 'Test Bank',
    accountName: 'ROGUEON', accountIdentifier: 'TEST', instructions: 'Pay the exact amount.', isActive: true, uploadedById: owner.id, activatedById: owner.id, activatedAt: new Date(),
  } });
});

beforeEach(async () => {
  await pushWaitingNotifications();
  await prisma.pushSubscription.deleteMany();
  await prisma.order.deleteMany();
  sent = [];
  failWith = {};
});

after(async () => {
  setPushSender(null);
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  await pushWaitingNotifications();
  await truncate();
  await prisma.$disconnect();
});

test('a website order reaches the bell and every device with alerts on', async () => {
  assert.equal((await api('/admin/notifications/push', { method: 'PUT', body: device('owner-phone') })).status, 204);
  assert.equal((await api('/admin/notifications/push', { method: 'PUT', body: device('owner-laptop') })).status, 204);
  assert.equal((await api('/admin/notifications/push', { method: 'PUT', body: device('second-phone'), cookie: secondCookie })).status, 204);
  const order = await buy();
  await pushWaitingNotifications();

  assert.deepEqual(sent.map((push) => push.endpoint).sort(), ['owner-laptop', 'owner-phone', 'second-phone']);
  const [push] = sent;
  assert.match(push!.message.title, /^New order · Rs 2,665$/);
  assert.match(push!.message.body, /^Asha Rai · 2 items/);
  assert.equal(push!.message.url, `/orders/${order.id}`);
  assert.equal(push!.message.unread, 1);
  assert.ok(push!.topic.length <= 32);

  const bell = await list();
  assert.equal(bell.unread, 1);
  assert.equal(bell.items[0].orderNumber, order.orderNumber);
  assert.equal(bell.items[0].state, 'waiting_payment');

  // Nothing is sent twice.
  await pushWaitingNotifications();
  assert.equal(sent.length, 3);
});

test('a payment screenshot moves its order up instead of adding a second row', async () => {
  const first = await buy('Asha Rai');
  const second = await buy('Bikash Lama', 1);
  assert.deepEqual((await list()).items.map((item: { orderId: string }) => item.orderId), [second.id, first.id]);
  await prisma.$transaction(async (transaction) => {
    await transaction.payment.updateMany({ where: { orderId: first.id }, data: { status: 'pending_verification' } });
    await notifyPaymentSubmitted(transaction, await transaction.order.findUniqueOrThrow({ where: { id: first.id } }));
  });
  const bell = await list();
  assert.deepEqual(bell.items.map((item: { orderId: string; kind: string; state: string }) => [item.orderId, item.kind, item.state]), [[first.id, 'payment_submitted', 'check_payment'], [second.id, 'order_placed', 'waiting_payment']]);
  assert.equal(bell.unread, 2);
});

test('each Admin has their own read marks', async () => {
  const first = await buy();
  await buy('Bikash Lama');
  assert.equal((await api('/admin/notifications/read', { method: 'POST', body: { orderId: first.id } })).body.data.unread, 1);
  const bell = await list();
  assert.equal(bell.items.find((item: { orderId: string }) => item.orderId === first.id).read, true);
  assert.equal((await list(secondCookie)).unread, 2);
  assert.equal((await api('/admin/notifications/read', { method: 'POST', body: {} })).body.data.unread, 0);
  assert.equal((await list(secondCookie)).unread, 2);
});

test('a device that is gone is forgotten, and a deactivated Admin gets nothing', async () => {
  await api('/admin/notifications/push', { method: 'PUT', body: device('removed-app') });
  await api('/admin/notifications/push', { method: 'PUT', body: device('second-phone'), cookie: secondCookie });
  failWith = { 'removed-app': 410 };
  await prisma.user.update({ where: { email: 'second@example.com' }, data: { isActive: false } });
  await buy();
  await pushWaitingNotifications();
  await prisma.user.update({ where: { email: 'second@example.com' }, data: { isActive: true } });
  assert.equal(sent.length, 0);
  assert.deepEqual((await prisma.pushSubscription.findMany()).map((row) => row.endpoint.split('/').at(-1)), ['second-phone']);
});

test('a shared device follows whoever signs in, and can be tested and turned off', async () => {
  await api('/admin/notifications/push', { method: 'PUT', body: device('shared') });
  await api('/admin/notifications/push', { method: 'PUT', body: device('shared'), cookie: secondCookie });
  assert.equal(await prisma.pushSubscription.count(), 1);
  const { endpoint } = device('shared');
  assert.equal((await api('/admin/notifications/push/test', { method: 'POST', body: { endpoint } })).status, 404);
  assert.equal((await api('/admin/notifications/push/test', { method: 'POST', body: { endpoint }, cookie: secondCookie })).status, 204);
  assert.equal(sent[0]!.message.title, 'Alerts are working');
  assert.equal((await api('/admin/notifications/push', { method: 'DELETE', body: { endpoint }, cookie: secondCookie })).status, 204);
  assert.equal(await prisma.pushSubscription.count(), 0);
});

test('only Admins, only real push services, and one lasting key', async () => {
  assert.equal((await api('/admin/notifications', { cookie: null })).status, 401);
  assert.equal((await api('/admin/notifications', { cookie: cashierCookie })).status, 403);
  for (const endpoint of ['http://fcm.googleapis.com/x', 'https://localhost/x', 'https://fcm.googleapis.com.evil.test/x', 'https://169.254.169.254/latest', 'https://fcm.googleapis.com:8443/x']) {
    assert.equal(isPushEndpoint(endpoint), false, endpoint);
    assert.equal((await api('/admin/notifications/push', { method: 'PUT', body: { ...device('x'), endpoint } })).status, 422);
  }
  assert.equal(isPushEndpoint('https://web.push.apple.com/abc'), true);
  assert.equal(isPushEndpoint('https://wns2-par02p.notify.windows.com/w/?token=x'), true);
  const key = (await api('/admin/notifications/push')).body.data;
  assert.deepEqual(Object.keys(key), ['publicKey']);
  assert.equal((await api('/admin/notifications/push')).body.data.publicKey, key.publicKey);
  assert.equal(await prisma.pushKey.count(), 1);
});

test('the Admin arranges the Website, new products still come first and sold-out last', async () => {
  const category = await prisma.category.create({ data: { name: 'Order', slug: 'order' } });
  const add = (name: string, day: number, stockQty = 5) => prisma.product.create({ data: { categoryId: category.id, name, slug: name.toLowerCase(), description: name, images: [], status: ProductStatus.active, createdAt: new Date(Date.UTC(2026, 0, day)), variants: { create: { sku: name, size: 'M', color: 'Black', price: '1000.00', stockQty } } } });
  const [a, b, c, soldOut] = [await add('A', 1), await add('B', 2), await add('C', 3), await add('Gone', 4, 0)];
  const website = async (query = '') => (await api(`/products?categorySlug=order${query}`, { cookie: null })).body.data.map((product: { name: string }) => product.name);
  assert.deepEqual(await website(), ['C', 'B', 'A', 'Gone']);

  const saved = await api('/admin/products/order', { method: 'PUT', body: { ids: [soldOut.id, a.id, 'deleted-product', c.id, b.id] } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.data.filter((row: { category: { name: string } }) => row.category.name === 'Order').map((row: { name: string }) => row.name), ['Gone', 'A', 'C', 'B']);
  assert.deepEqual(await website(), ['A', 'C', 'B', 'Gone']);
  assert.deepEqual(await website('&limit=2&page=2'), ['B', 'Gone']);

  await add('New', 5);
  assert.deepEqual(await website(), ['New', 'A', 'C', 'B', 'Gone']);

  assert.equal((await api('/admin/products/order', { method: 'PUT', body: { ids: [a.id, a.id] } })).status, 400);
  assert.equal((await api('/admin/products/order', { cookie: cashierCookie })).status, 403);
});
