import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { after, before, beforeEach, mock, test } from 'node:test';
import { ProductStatus, SaleScope, UserRole } from '@prisma/client';
import { app } from '../../src/app.js';
import { verifyPayment } from '../../src/admin/orders/orders-admin.service.js';
import { prisma } from '../../src/configs/database.config.js';
import { syncShipmentsInTransit } from '../../src/shared/shipping/shipping.service.js';
import { countPastOrders } from '../../src/scripts/past-membership.js';
import { countOrderForMembership } from '../../src/shared/customers/order-customer.service.js';
import { resolveVerifiedMembershipSignup, saveMembershipSignupClaim } from '../../src/shared/customers/customer.service.js';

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
let portalCash = '0';
let carrierStatus = 'Arrived';
let comments: Array<Record<string, unknown>> = [];
let commentAnswer = 200;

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
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "membership_tiers", "email_outbox", "sale_campaigns", "payments", "order_items", "orders", "pos_sales", "inventory_logs", "payment_qr_configurations", "product_variants", "products", "categories", "customer_profiles", "sessions", "accounts", "verifications", "users" RESTART IDENTITY CASCADE');
}

const stock = async (id: string) => (await prisma.productVariant.findUniqueOrThrow({ where: { id } })).stockQty;
const preview = (body: Record<string, unknown> = {}) => api('/admin/orders/preview', { method: 'POST', body: { items: [{ variantId: tee, qty: 2 }], paymentMethod: 'cod', branch: 'ITAHARI', ...body } });
const form = (extra: Record<string, unknown> = {}) => ({
  requestId: randomUUID(), source: 'instagram', sourceHandle: '@ram.styles', items: [{ variantId: tee, qty: 2 }],
  customer: { name: 'Ram Thapa', phone: '98 1234 5678', address: 'Main Road, Itahari-3' }, branch: 'ITAHARI', paymentMethod: 'cod', paymentReceived: true, ...extra,
});
async function create(extra: Record<string, unknown> = {}) {
  const body = form(extra);
  const quoted = await preview({ items: body.items, paymentMethod: body.paymentMethod });
  return api('/admin/orders', { method: 'POST', body: { expectedTotal: quoted.body.data?.delivery.total ?? '1', ...body } });
}

before(async () => {
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== 'ncm.test') return realFetch(input, init);
    if (courierDown) return new Response('down', { status: 503 });
    if (url.pathname === '/api/v1/order/comment') return commentAnswer === 200 ? Response.json(comments) : new Response('down', { status: 500 });
    if (url.pathname === '/api/v1/comment') {
      if (commentAnswer === 400) return Response.json({ Error: { Comments: 'Invalid / Empty comment' } }, { status: 400 });
      if (commentAnswer !== 200) return new Response('down', { status: 500 });
      const sent = JSON.parse(String(init?.body));
      comments.unshift({ ...sent, addedBy: 'Vendor', added_time: new Date().toISOString() });
      return Response.json({ message: 'Comment successfully created' });
    }
    if (url.pathname === '/api/v1/order') return Response.json({ orderid: 7001, cod_charge: portalCash, last_delivery_status: 'Arrived' });
    if (url.pathname === '/api/v1/order/status') return Response.json([{ status: carrierStatus, added_time: new Date().toISOString() }]);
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
  carrierStatus = 'Arrived';
  comments = [];
  commentAnswer = 200;
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "email_outbox", "sale_campaigns", "orders", "pos_sales", "customer_profiles", "membership_tiers", "inventory_logs" CASCADE');
  await prisma.product.update({ where: { id: productId }, data: { status: ProductStatus.active } });
  await prisma.productVariant.update({ where: { id: tee }, data: { stockQty: 20 } });
  await prisma.productVariant.update({ where: { id: hoodie }, data: { stockQty: 1 } });
  for (const [rank, name, threshold, discountPercent] of [[1, 'Silver', '4000', '5'], [2, 'Gold', '8000', '10']] as const) {
    const terms = { name, threshold, discountPercent, benefits: name, birthdayGiftDescription: 'Gift', rank };
    await prisma.membershipTier.create({ data: { ...terms, versions: { create: { ...terms, version: 1, isActive: true } } } });
  }
});

after(async () => {
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  mock.restoreAll();
  await truncate();
  await prisma.$disconnect();
});

type Discount = Record<string, unknown> | null;
const ten = { percent: '10' };
const profile = async () => {
  const year = await prisma.customerMembershipYear.findFirst({ include: { activeTierVersion: true } });
  return [Number(year?.eligibleNetSpend ?? 0), year?.activeTierVersion?.name ?? null];
};
/** Like the dialog: looks first, then saves the total it was shown. */
async function change(path: string, discount: Discount, extra: Record<string, unknown> = {}) {
  const { paid } = extra;
  const seen = await api(`${path}/discount/preview`, { method: 'POST', body: { discount, ...(paid === undefined ? {} : { paid }) } });
  if (seen.status !== 200) return seen;
  return api(`${path}/discount`, { method: 'PATCH', body: { discount, reason: 'Forgot to add it', expectedTotal: seen.body.data.after.total, moneyConfirmed: true, ...extra } });
}
const onOrder = (id: string, discount: Discount, extra?: Record<string, unknown>) => change(`/admin/orders/${id}`, discount, extra);
const onSale = (id: string, discount: Discount, extra?: Record<string, unknown>) => change(`/admin/pos-sales/${id}`, discount, extra);
const money = (order: Record<string, unknown>) => ['manualDiscountAmount', 'total', 'advancePaymentAmount', 'codCollectionAmount'].map((key) => Number(order[key]));
const ok = (result: { status: number; body: any }) => { assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body.data; };
const refused = (result: { status: number; body: any }, status: number, code: string) => { assert.equal(result.status, status, JSON.stringify(result.body)); assert.equal(result.body.error?.code ?? result.body.code, code, JSON.stringify(result.body)); };
async function social(extra: Record<string, unknown> = {}) {
  const made = await create(extra);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const order = made.body.data;
  return { id: order.id as string, fee: Number(order.shippingFee), order };
}
async function website(paymentMethod: 'qr' | 'cod' = 'qr') {
  const cart = await api('/cart/items', { method: 'POST', cookie: null, body: { variantId: tee, qty: 2 } });
  const placed = await api('/checkout', { method: 'POST', cookie: cart.cookie!, body: { guest: { name: 'Ram Thapa', phone: '9812345678', fullAddress: 'Main Road', city: 'Itahari', ncmBranch: 'ITAHARI' }, paymentMethod } });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  return { id: placed.body.data.order.id as string, fee: Number(placed.body.data.order.shippingFee), cookie: cart.cookie! };
}
async function sell(body: Record<string, unknown> = {}) {
  const sold = await api('/pos/sales', { method: 'POST', cookie: cashierCookie, body: { items: [{ variantId: tee, qty: 2 }], paymentMethod: 'cash', walkIn: true, ...body } });
  assert.equal(sold.status, 201, JSON.stringify(sold.body));
  return sold.body.data.id as string;
}

test('a forgotten discount lowers what the courier collects, and keeps what was paid', async () => {
  const { id, fee } = await social();
  const before = await stock(tee);
  const seen = ok(await api(`/admin/orders/${id}/discount/preview`, { method: 'POST', body: { discount: ten } }));
  assert.deepEqual([seen.goods, seen.after.amount, seen.after.rest, seen.needsConfirmation, seen.canSplit], ['4000.00', '400.00', '3200.00', false, true]);
  assert.equal(await prisma.discountChange.count(), 0, 'looking saves nothing');
  const order = ok(await onOrder(id, ten, { moneyConfirmed: false }));
  assert.deepEqual(money(order), [400, 3600 + fee, 400 + fee, 3200]);
  assert.equal(order.manualDiscountReason, 'Forgot to add it');
  assert.equal(Number(order.payments[0].amount), 400 + fee);
  assert.deepEqual(await profile(), [3600, null], 'the tier of Rs 4,000 is not reached any more');
  assert.equal(await stock(tee), before, 'stock does not move');
  const [line] = order.discountChanges;
  assert.deepEqual([line.changedByName, Number(line.beforeAmount), Number(line.afterAmount), Number(line.totalAfter)], ['owner', 0, 400, 3600 + fee]);
});

test('a wrong percentage is corrected and a discount can be taken away again', async () => {
  const { id, fee } = await social({ discount: undefined });
  ok(await onOrder(id, { percent: '20' }));
  const fixed = ok(await onOrder(id, ten, { reason: 'It was 10%, not 20%' }));
  assert.deepEqual(money(fixed), [400, 3600 + fee, 400 + fee, 3200], 'from the full price, not on top of the first one');
  assert.equal(fixed.discountChanges[0].beforeReason, 'Forgot to add it');
  const none = ok(await onOrder(id, null, { reason: 'Customer did not want it' }));
  assert.deepEqual([...money(none), none.manualDiscountReason], [0, 4000 + fee, 400 + fee, 3600, null]);
  assert.equal(none.discountChanges.length, 3);
  assert.deepEqual(await profile(), [4000, 'Silver'], 'the tier comes back');
  refused(await onOrder(id, null), 409, 'DISCOUNT_UNCHANGED');
});

test('an order paid in full needs a word about the money', async () => {
  const { id, fee } = await social({ paymentMethod: 'qr' });
  refused(await onOrder(id, { amount: '500' }, { moneyConfirmed: false }), 409, 'MONEY_NOT_CONFIRMED');
  assert.equal(await prisma.discountChange.count(), 0);
  const lower = ok(await onOrder(id, { amount: '500' }));
  assert.deepEqual([...money(lower), lower.paymentMethod, Number(lower.payments[0].amount)], [500, 3500 + fee, 3500 + fee, 0, 'qr', 3500 + fee]);
  // Took away too much: the rest is collected by the courier when the customer has not paid it.
  const owed = ok(await onOrder(id, { amount: '100' }, { paid: String(3500 + fee) }));
  assert.deepEqual([...money(owed), owed.paymentMethod], [100, 3900 + fee, 3500 + fee, 400, 'cod']);
  refused(await onOrder(id, { amount: '100' }, { paid: '99999' }), 422, 'PAYMENT_TOO_HIGH');
});

test('a big discount never leaves the courier with a negative amount', async () => {
  const { id, fee } = await social();
  const order = ok(await onOrder(id, { percent: '100' }));
  assert.deepEqual(money(order), [4000, fee, fee, 0], 'delivery is still paid');
  refused(await onOrder(id, { amount: '4000.01' }), 422, 'DISCOUNT_TOO_LARGE');
});

test('a booked parcel says what the courier was told, until NCM has the new amount', async () => {
  const { id } = await social({ bookNow: true });
  assert.equal(bookings[0]!.cod_charge, '3600');
  const seen = ok(await api(`/admin/orders/${id}/discount/preview`, { method: 'POST', body: { discount: ten } }));
  assert.equal(seen.courierTold, '3600.00');
  const order = ok(await onOrder(id, ten));
  assert.deepEqual([Number(order.codCollectionAmount), Number(order.shipment.collectionAmount)], [3200, 3600]);
  portalCash = '3200.00';
  assert.equal((await api(`/admin/orders/${id}/shipment/ncm/sync`, { method: 'POST' })).status, 200);
  assert.equal(Number((await prisma.shipment.findUniqueOrThrow({ where: { orderId: id } })).collectionAmount), 3200);
});

test('a courier that still collected the old cash is noticed after delivery, and can be put right', async () => {
  const { id, fee } = await social({ bookNow: true });
  ok(await onOrder(id, ten));
  // Nobody changed it in the NCM portal.
  portalCash = '3600.00';
  carrierStatus = 'Delivered';
  await syncShipmentsInTransit();
  const order = ok(await api(`/admin/orders/${id}`));
  assert.deepEqual([order.status, Number(order.shipment.collectionAmount), Number(order.codCollectionAmount)], ['delivered', 3600, 3200]);
  const fixed = ok(await onOrder(id, ten, { paid: String(fee), reason: 'Sent Rs 400 back by QR' }));
  assert.deepEqual(money(fixed), [400, 3600 + fee, fee, 3600], 'the courier owes the store what it really collected');
});

test('the periodic check reads corrected cash before the parcel is delivered', async () => {
  const { id } = await social({ bookNow: true });
  ok(await onOrder(id, ten));
  portalCash = '3200.00';
  carrierStatus = 'Delivered';
  await syncShipmentsInTransit();
  const shipment = await prisma.shipment.findUniqueOrThrow({ where: { orderId: id } });
  assert.deepEqual([Number(shipment.collectionAmount), shipment.carrierStatus], [3200, 'Delivered']);
});

test('an Admin writes to NCM about a parcel and reads what its staff answered', async () => {
  const { id } = await social({ bookNow: true });
  const path = `/admin/orders/${id}/shipment/ncm/comments`;
  const send = (comment: unknown, cookie = adminCookie) => api(path, { method: 'POST', body: { comment }, cookie });
  assert.deepEqual(ok(await api(path)), []);
  assert.equal((await send('  Please change the COD to Rs. 3200  ')).status, 201);
  assert.deepEqual([comments.length, comments[0]!.orderid, comments[0]!.comments], [1, '7001', 'Please change the COD to Rs. 3200']);
  comments.unshift({ orderid: 7001, comments: 'Done', addedBy: 'NCM Staff', added_time: '2027-01-02T16:43:15.687200+05:45' }, { comments: null });
  const list = ok(await api(path));
  assert.deepEqual(list.map((entry: { text: string; by: string }) => [entry.text, entry.by]), [['Done', 'NCM Staff'], ['Please change the COD to Rs. 3200', 'Vendor']]);
  assert.equal(list[0].at, '2027-01-02T10:58:15.687Z');
  assert.equal((await send(' ')).status, 400);
  assert.equal((await send('x'.repeat(501))).status, 400);
  assert.equal((await send('Hello', cashierCookie)).status, 403);
  commentAnswer = 400;
  refused(await send('Hello'), 502, 'NCM_COMMENT_REJECTED');
  commentAnswer = 500;
  refused(await send('Hello'), 502, 'NCM_COMMENT_UNCONFIRMED');
  refused(await api(path), 502, 'NCM_COMMENTS_UNAVAILABLE');
  const unbooked = await social();
  refused(await api(`/admin/orders/${unbooked.id}/shipment/ncm/comments`, { method: 'POST', body: { comment: 'Hello' } }), 409, 'SHIPMENT_NOT_BOOKED');
});

test('a parcel booked after the change collects the new amount', async () => {
  const { id } = await social();
  ok(await onOrder(id, ten));
  await api(`/admin/orders/${id}/status`, { method: 'PATCH', body: { status: 'packed' } });
  assert.ok((await api(`/admin/orders/${id}/shipment/ncm`, { method: 'POST', body: {} })).status < 300);
  assert.equal(bookings[0]!.cod_charge, '3200');
});

test('a delivered order can be corrected, also after the courier paid the store', async () => {
  const { id, fee } = await social();
  await prisma.order.update({ where: { id }, data: { status: 'delivered', codReceivedAt: new Date() } });
  refused(await onOrder(id, ten, { moneyConfirmed: false }), 409, 'MONEY_NOT_CONFIRMED');
  assert.deepEqual(money(ok(await onOrder(id, ten))), [400, 3600 + fee, 400 + fee, 3200]);
  // The courier took the old amount and the store sent Rs 400 back by QR.
  assert.deepEqual(money(ok(await onOrder(id, ten, { paid: String(fee) }))), [400, 3600 + fee, fee, 3600]);
  const full = await social({ paymentMethod: 'qr' });
  await prisma.order.update({ where: { id: full.id }, data: { status: 'delivered' } });
  refused(await onOrder(full.id, ten, { paid: '1000' }), 422, 'PAYMENT_INCOMPLETE');
});

test('an unpaid website order asks for the new amount, and a sent screenshot comes first', async () => {
  const { id, fee, cookie } = await website('cod');
  const order = ok(await onOrder(id, { percent: '50' }));
  assert.deepEqual(money(order), [2000, 2000 + fee, 200 + fee, 1800]);
  const shown = ok(await api(`/orders/${id}`, { cookie }));
  assert.deepEqual([shown.manualDiscountAmount, Number(shown.payments[0].amount)], ['2000.00', 200 + fee]);
  refused(await onOrder(id, ten, { paid: '100' }), 422, 'ORDER_NOT_PAID');
  await prisma.payment.updateMany({ where: { orderId: id }, data: { status: 'pending_verification' } });
  refused(await onOrder(id, ten), 409, 'PAYMENT_AWAITING_REVIEW');
  ok(await api(`/admin/orders/${id}/verify-payment`, { method: 'PATCH', body: { action: 'confirm' } }));
  assert.deepEqual(await profile(), [2000, null], 'counts once, at the lower price');
  assert.equal(ok(await onOrder(id, ten)).codCollectionAmount, String(3600 + fee - 200 - fee));
});

test('a rejected payment asks for the new amount too', async () => {
  const { id, fee } = await website();
  await prisma.payment.updateMany({ where: { orderId: id }, data: { status: 'failed' } });
  await prisma.order.update({ where: { id }, data: { paymentStatus: 'failed' } });
  assert.equal(Number(ok(await onOrder(id, ten)).payments[0].amount), 3600 + fee);
});

test('the discount comes off what is left after a member discount', async () => {
  const { id, fee } = await social({ paymentMethod: 'qr' });
  await prisma.order.update({ where: { id }, data: { merchandiseDiscount: 200, total: 3800 + fee, advancePaymentAmount: 3800 + fee } });
  assert.deepEqual(money(ok(await onOrder(id, ten))).slice(0, 2), [380, 3420 + fee]);
});

test('cancelled orders, changed totals, two saves at once and cashiers are refused', async () => {
  const { id, fee } = await social();
  const body = { discount: ten, reason: 'Forgot to add it', expectedTotal: String(3600 + fee) };
  const patch = (extra: Record<string, unknown> = {}, cookie = adminCookie) => api(`/admin/orders/${id}/discount`, { method: 'PATCH', body: { ...body, ...extra }, cookie });
  refused(await patch({ expectedTotal: '1' }), 409, 'PRICES_CHANGED');
  assert.equal((await patch({ reason: ' ' })).status, 400);
  assert.equal((await patch({ discount: { percent: '10', amount: '5' } })).status, 400);
  assert.equal((await patch({ discount: { percent: '101' } })).status, 400);
  assert.equal((await patch({}, cashierCookie)).status, 403);
  assert.deepEqual((await Promise.all([patch(), patch()])).map((result) => result.status).sort(), [200, 409]);
  assert.equal(await prisma.discountChange.count(), 1);
  assert.equal((await api('/admin/orders/nope/discount', { method: 'PATCH', body })).status, 404);
  ok(await api(`/admin/orders/${id}/refund`, { method: 'PATCH', body: { action: 'request', reason: 'Changed their mind' } }));
  assert.deepEqual(await profile(), [0, null], 'cancelling takes out the corrected amount');
  refused(await onOrder(id, null), 409, 'DISCOUNT_NOT_ALLOWED');
});

test('an order that cost nothing can still be cancelled', async () => {
  const made = await api('/admin/orders', { method: 'POST', body: { ...form({ deliveryType: 'SelfPickup', paymentMethod: 'qr', discount: { percent: '100', reason: 'Friend of the shop' } }), branch: undefined, expectedTotal: '0.00' } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const order = ok(await api(`/admin/orders/${made.body.data.id}/refund`, { method: 'PATCH', body: { action: 'request' } }));
  assert.deepEqual([order.status, order.refundStatus, await stock(tee)], ['cancelled', null, 20]);
});

test('the dashboard follows the change', async () => {
  const { id } = await social();
  ok(await onOrder(id, ten));
  const sale = await sell();
  ok(await onSale(sale, { amount: '500' }));
  const { discounts } = (await api('/admin/dashboards/sales?range=today')).body;
  assert.deepEqual([discounts.manual, discounts.manualOrders, discounts.manualSales], [900, 1, 1]);
});

test('a counter sale gets, changes and loses a discount, by cash or QR', async () => {
  const cash = await sell();
  const sale = ok(await onSale(cash, { percent: '15' }));
  assert.deepEqual([sale.manualDiscountKind, ...['manualDiscountAmount', 'total', 'cashAmount', 'qrAmount'].map((key) => Number(sale[key]))], ['discount', 600, 3400, 3400, 0]);
  assert.equal(sale.discountChanges[0].changedByName, 'owner');
  refused(await onSale(cash, null, { moneyConfirmed: false }), 409, 'MONEY_NOT_CONFIRMED');
  const back = ok(await onSale(cash, null));
  assert.deepEqual([back.manualDiscountKind, back.manualDiscountReason, Number(back.total), Number(back.cashAmount)], [null, null, 4000, 4000]);
  refused(await onSale(cash, ten, { paid: '100' }), 422, 'POS_SALE_NOT_SPLIT');
  const qr = ok(await onSale(await sell({ paymentMethod: 'qr' }), ten));
  assert.deepEqual([Number(qr.cashAmount), Number(qr.qrAmount)], [0, 3600]);
  assert.equal(await stock(tee), 16, 'only the two sales moved stock');
});

test('a split sale gives back cash first, or as the Admin says', async () => {
  const id = await sell({ paymentMethod: 'split', split: { cashAmount: '1000', qrAmount: '3000' } });
  const parts = (sale: Record<string, unknown>) => [Number(sale.total), Number(sale.cashAmount), Number(sale.qrAmount)];
  assert.deepEqual(parts(ok(await onSale(id, ten))), [3600, 600, 3000]);
  assert.deepEqual(parts(ok(await onSale(id, ten, { paid: '1000' }))), [3600, 1000, 2600]);
  assert.deepEqual(parts(ok(await onSale(id, { percent: '50' }))), [2000, 0, 2000]);
});

test('a PR giveaway keeps its price of nothing, and a member sale corrects the yearly spend', async () => {
  const pr = await sell({ manualDiscount: { kind: 'pr', reason: 'Reel', recipient: 'Page' } });
  refused(await onSale(pr, ten), 409, 'DISCOUNT_NOT_ALLOWED');
  const member = await prisma.customerProfile.create({ data: { fullName: 'Ram', normalizedPhone: '+9779812345678' } });
  const id = await sell({ walkIn: undefined, customerProfileId: member.id });
  assert.deepEqual(await profile(), [4000, 'Silver']);
  ok(await onSale(id, { amount: '1' }));
  assert.deepEqual(await profile(), [3999, null]);
});
