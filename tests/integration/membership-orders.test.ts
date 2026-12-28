import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { after, before, beforeEach, mock, test } from 'node:test';
import { ProductStatus, SaleScope, UserRole } from '@prisma/client';
import { app } from '../../src/app.js';
import { verifyPayment } from '../../src/admin/orders/orders-admin.service.js';
import { prisma } from '../../src/configs/database.config.js';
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

const PHONE = '9812345678';
const FULL = '+9779812345678';
const profileOf = (normalizedPhone = FULL) => prisma.customerProfile.findUnique({ where: { normalizedPhone }, include: { membershipYears: { include: { activeTierVersion: true } } } });
async function spend(phone = FULL) {
  const year = (await profileOf(phone))?.membershipYears[0];
  return [Number(year?.eligibleNetSpend ?? 0), year?.activeTierVersion?.name ?? null];
}
/** A website order that is waiting for its payment to be checked. */
async function guestOrder(guest: Record<string, unknown> = {}, qty = 1) {
  const cart = await api('/cart/items', { method: 'POST', cookie: null, body: { variantId: tee, qty } });
  const placed = await api('/checkout', { method: 'POST', cookie: cart.cookie!, body: { guest: { name: 'Ram Thapa', phone: PHONE, email: 'Ram@Example.com', fullAddress: 'Main Road', city: 'Itahari', ncmBranch: 'ITAHARI', ...guest } } });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const id = placed.body.data.order.id as string;
  await prisma.payment.updateMany({ where: { orderId: id }, data: { status: 'pending_verification' } });
  return id;
}
const settle = (id: string, action: 'confirm' | 'reject') => verifyPayment(id, adminId, action);
const progress = async (body: Record<string, unknown>) => (await api('/checkout/membership-progress', { method: 'POST', cookie: null, body })).body.data;

test('a social order makes a member, with a date of birth when it is given', async () => {
  assert.equal((await create({ customer: { name: 'Ram Thapa', phone: PHONE, address: 'Main Road', birthday: { dobCalendar: 'BS', dob: { year: 2057, month: 5, day: 15 } } } })).status, 201);
  const profile = (await profileOf())!;
  assert.deepEqual([profile.fullName, profile.normalizedEmail, profile.preferredCalendar, profile.bsBirthMonth, profile.bsBirthDay], ['Ram Thapa', null, 'BS', 5, 15]);
  assert.deepEqual(await spend(), [4000, 'Silver']);
  assert.equal(await prisma.emailOutbox.count(), 0);

  // The next order without a birthday or with another one changes nothing, and gives the missing email.
  assert.equal((await create({ customer: { name: 'R. Thapa', phone: `+977${PHONE}`, address: 'Main Road', email: 'Ram@Example.com', birthday: { dobCalendar: 'AD', dob: { year: 1990, month: 1, day: 1 } } } })).status, 201);
  const again = (await profileOf())!;
  assert.deepEqual([again.fullName, again.normalizedEmail, again.bsBirthDay], ['Ram Thapa', 'ram@example.com', 15]);
  assert.deepEqual(await spend(), [8000, 'Gold']);
  assert.equal(await prisma.customerProfile.count(), 1);
});

test('an impossible date of birth stops the social order and saves nothing', async () => {
  const wrong = await create({ customer: { name: 'Ram Thapa', phone: PHONE, address: 'Main Road', birthday: { dobCalendar: 'AD', dob: { year: 2000, month: 2, day: 31 } } } });
  assert.equal(wrong.status, 422);
  assert.deepEqual([await prisma.order.count(), await prisma.customerProfile.count(), await stock(tee)], [0, 0, 20]);
});

test('a guest order counts once it is paid, and not before', async () => {
  const id = await guestOrder({}, 2);
  assert.equal(await prisma.customerProfile.count(), 0, 'an unpaid order makes no member');
  await settle(id, 'confirm');
  const profile = (await profileOf())!;
  assert.deepEqual([profile.fullName, profile.normalizedEmail, profile.birthDate, profile.userId], ['Ram Thapa', 'ram@example.com', null, null]);
  assert.deepEqual(await spend(), [4000, 'Silver'], 'delivery is not counted');
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id } })).customerProfileId, profile.id);

  const rejected = await guestOrder({ phone: '9800000099', email: 'other@example.com' });
  await settle(rejected, 'reject');
  assert.equal(await prisma.customerProfile.count(), 1);
});

test('website, social and counter sales share one yearly spend', async () => {
  await settle(await guestOrder({ email: undefined }), 'confirm');
  await create({ items: [{ variantId: tee, qty: 1 }] });
  const profile = (await profileOf())!;
  const sold = await api('/pos/sales', { method: 'POST', cookie: cashierCookie, body: { items: [{ variantId: tee, qty: 1 }], paymentMethod: 'cash', customerProfileId: profile.id } });
  assert.equal(sold.status, 201, JSON.stringify(sold.body));
  assert.equal(Number(sold.body.data.total), 1900, 'the counter gives the tier they reached online');
  assert.deepEqual(await spend(), [5900, 'Silver']);
  assert.equal(await prisma.emailOutbox.count(), 0, 'no email address, no receipt');
});

test('a number that is no mobile number still gets its order', async () => {
  const id = await guestOrder({ phone: '021-555555' });
  assert.equal((await settle(id, 'confirm'))?.status, 'confirmed');
  assert.equal(await prisma.customerProfile.count(), 0);
});

test('two first orders of one customer at once make one member', async () => {
  const ids = [await guestOrder(), await guestOrder()];
  await Promise.all(ids.map((id) => settle(id, 'confirm')));
  assert.equal(await prisma.customerProfile.count(), 1);
  assert.deepEqual(await spend(), [4000, 'Silver']);
});

test('the receipt goes to the address on the order and tells nothing about another member', async () => {
  await create({ customer: { name: 'Ram Thapa', phone: PHONE, address: 'Main Road', email: 'ram@example.com' } });
  await prisma.emailOutbox.deleteMany();
  await settle(await guestOrder({ name: 'Sita Rai', email: 'sita@example.com' }), 'confirm');
  const mail = await prisma.emailOutbox.findFirstOrThrow();
  assert.equal(mail.recipientEmail, 'sita@example.com');
  assert.doesNotMatch(JSON.stringify(mail), /Ram Thapa|spend this year/);
});

test('a cancelled order is taken back out once, with the tier it gave', async () => {
  await create();
  const order = (await create()).body.data;
  assert.deepEqual(await spend(), [8000, 'Gold']);
  assert.equal((await api(`/admin/orders/${order.id}/refund`, { method: 'PATCH', body: { action: 'request' } })).status, 200);
  assert.deepEqual(await spend(), [4000, 'Silver']);
  assert.equal((await api(`/admin/orders/${order.id}/refund`, { method: 'PATCH', body: { action: 'complete' } })).status, 200);
  assert.deepEqual(await spend(), [4000, 'Silver']);
  const listed = (await api('/admin/customers')).body.data[0];
  const kept = await prisma.order.findFirstOrThrow({ where: { status: { not: 'cancelled' } } });
  assert.equal(Number(listed.lifetimeNetSpend), Number(kept.total));
});

test('the checkout shows the spend only to someone who knows more than the phone number', async () => {
  await create({ customer: { name: 'Ram Thapa', phone: PHONE, address: 'Main Road', email: 'ram@example.com' } });
  const known = await progress({ name: 'ram', phone: PHONE });
  assert.deepEqual([known.spentThisYear, known.tier.name, known.nextTiers.map((tier: { name: string }) => tier.name)], ['4000.00', 'Silver', ['Gold']]);
  assert.equal((await progress({ name: 'Someone', phone: PHONE, email: 'RAM@example.com' })).spentThisYear, '4000.00');
  const stranger = await progress({ name: 'Sita Thapa', phone: PHONE });
  assert.deepEqual(stranger, await progress({ name: 'Sita Thapa', phone: '9800000055' }), 'the same answer as for a new customer');
  assert.deepEqual([stranger.spentThisYear, stranger.tier, stranger.nextTiers.length], ['0.00', null, 2]);
});

test('signing up later joins the member made from earlier orders', async () => {
  const claim = (fullName: string, phone: string, email: string) => ({ fullName, phone, email, dobCalendar: 'AD' as const, dob: { year: 2000, month: 1, day: 2 } });
  await create();
  const buyer = await signUp('ram.new@example.com', UserRole.customer);
  await saveMembershipSignupClaim(buyer.id, claim('Ram Bahadur Thapa', PHONE, 'ram.new@example.com'));
  const joined = await resolveVerifiedMembershipSignup(buyer.id);
  assert.ok('id' in joined);
  assert.deepEqual([joined.id, joined.normalizedEmail, joined.birthDate?.toISOString().slice(0, 10)], [(await profileOf())!.id, 'ram.new@example.com', '2000-01-02']);
  assert.deepEqual(await spend(), [4000, 'Silver']);

  // Another name with only the phone in common does not get someone's membership.
  await create({ customer: { name: 'Hari Karki', phone: '9800000044', address: 'Main Road' } });
  const stranger = await signUp('sita@example.com', UserRole.customer);
  await saveMembershipSignupClaim(stranger.id, claim('Sita Karki', '9800000044', 'sita@example.com'));
  assert.deepEqual(await resolveVerifiedMembershipSignup(stranger.id), { complete: false, status: 'identity_conflict' });

  // The verified email joins an earlier guest order made with another number.
  await settle(await guestOrder({ name: 'Gita', phone: '9800000033', email: 'gita@example.com' }), 'confirm');
  const gita = await signUp('gita@example.com', UserRole.customer);
  await saveMembershipSignupClaim(gita.id, claim('Gita Rai', '9800000032', 'gita@example.com'));
  assert.ok('id' in await resolveVerifiedMembershipSignup(gita.id));
  assert.deepEqual(await spend('+9779800000032'), [2000, null]);
});

test('a signed-in customer without a finished membership can order, and it counts', async () => {
  const buyer = await signUp('maya@example.com', UserRole.customer);
  const address = await api('/addresses', { method: 'POST', cookie: buyer.cookie, body: { label: 'Home', fullAddress: 'Main Road', city: 'Itahari', ncmBranch: 'ITAHARI', phone: '9800000022' } });
  assert.equal(address.status, 201, JSON.stringify(address.body));
  await api('/cart/items', { method: 'POST', cookie: buyer.cookie, body: { variantId: tee, qty: 1 } });
  const placed = await api('/checkout', { method: 'POST', cookie: buyer.cookie, body: { shippingAddressId: address.body.data.id } });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const id = placed.body.data.order.id;
  await prisma.payment.updateMany({ where: { orderId: id }, data: { status: 'pending_verification' } });
  await settle(id, 'confirm');
  const profile = (await profileOf('+9779800000022'))!;
  assert.deepEqual([profile.normalizedEmail, profile.userId], ['maya@example.com', null]);
  assert.deepEqual(await spend('+9779800000022'), [2000, null]);
  const order = await prisma.order.findUniqueOrThrow({ where: { id } });
  await prisma.$transaction((transaction) => countOrderForMembership(transaction, order, new Date()));
  assert.deepEqual(await spend('+9779800000022'), [2000, null], 'counted once');
});

test('staff complete a member known only from an order', async () => {
  await create();
  const id = (await profileOf())!.id;
  const renamed = await api(`/admin/customers/${id}`, { method: 'PATCH', body: { fullName: 'Ram B. Thapa', phone: PHONE } });
  assert.deepEqual([renamed.status, renamed.body.data.fullName, renamed.body.data.birthDate], [200, 'Ram B. Thapa', null]);
  const details = { fullName: 'Ram Thapa', phone: PHONE, email: 'ram@example.com', dobCalendar: 'AD', dob: { year: 1999, month: 3, day: 4 } };
  const completed = await api('/pos/customers', { method: 'POST', cookie: cashierCookie, body: details });
  assert.deepEqual([completed.status, completed.body.data.id], [201, id]);
  assert.equal((await api('/pos/customers', { method: 'POST', cookie: cashierCookie, body: details })).status, 409);
});

test('earlier guest and social orders of this year are counted once, after a preview', async () => {
  const past = (number: string, extra: Record<string, unknown> = {}, paidAt = new Date()) => prisma.order.create({ data: {
    orderNumber: number, status: 'delivered', paymentStatus: 'paid', paymentMethod: 'qr', subtotal: '3000', shippingFee: '100', total: '3100', guestName: 'Ram Thapa', guestPhone: PHONE, ...extra,
    payments: { create: { method: 'qr', amount: '3100', status: 'success', paidAt } },
  } });
  await past('OLD-1');
  await past('OLD-2', { source: 'instagram' });
  await past('OLD-3', { status: 'cancelled' });
  await past('OLD-4', {}, new Date(Date.now() - 370 * 86_400_000));
  await past('OLD-5', { guestPhone: '021-555555' });
  await create();
  assert.deepEqual(await spend(), [4000, 'Silver']);

  const preview = await countPastOrders(prisma, { apply: false });
  assert.deepEqual([preview.orders, preview.counted, preview.noMobileNumber, preview.amount, preview.customers, preview.newCustomers, preview.tiers], [3, 2, 1, '6000.00', 1, 0, { Gold: 1 }]);
  assert.deepEqual(await spend(), [4000, 'Silver'], 'a preview changes nothing');
  assert.deepEqual(await countPastOrders(prisma, { apply: true }), preview);
  assert.deepEqual(await spend(), [10000, 'Gold']);
  assert.equal((await countPastOrders(prisma, { apply: true })).counted, 0);
  assert.deepEqual(await spend(), [10000, 'Gold']);
  assert.equal(await prisma.emailOutbox.count(), 0);
});
