import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { ProductStatus, UserRole } from '@prisma/client';
import { app } from '../../src/app.js';
import { prisma } from '../../src/configs/database.config.js';
import { createSale } from '../../src/pos/sales/sales.service.js';

let server: Server;
let baseUrl: string;
let adminCookie: string;
let staffId: string;
let shop: { tops: string; hoodies: string; pants: string; hoodie: string; pant: string; hoodieVariant: string; pantVariant: string };

async function api(path: string, options: { method?: string; body?: unknown; cookie?: string } = {}) {
  const response = await fetch(`${baseUrl}/api/v1${path}`, {
    method: options.method ?? 'GET',
    headers: {
      Origin: 'http://localhost:5173',
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options.cookie ? { Cookie: options.cookie } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined, cookie: response.headers.get('set-cookie')?.split(';', 1)[0] };
}

const hours = (count: number) => new Date(Date.now() + count * 3_600_000).toISOString();
const campaign = (fields: Record<string, unknown> = {}) => ({
  name: 'Black Friday', headline: null, percent: 20, scope: 'all', productIds: [], categoryIds: [],
  startsAt: hours(-1), endsAt: hours(24), theme: 'midnight', showCountdown: true, appliesInStore: true, stackWithMembership: false, ...fields,
});
const createCampaign = async (fields: Record<string, unknown> = {}) => {
  const result = await api('/admin/sale-campaigns', { method: 'POST', cookie: adminCookie, body: campaign(fields) });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return result.body.data;
};
const prices = async (query = '') => Object.fromEntries(
  (await api(`/products?limit=50${query}`)).body.data.map((product: any) => [product.slug, product.minPrice]),
);

async function truncate() {
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "sale_campaigns", "email_outbox", "pos_sale_items", "pos_sales", "payments", "order_items", "orders", "cart_items", "carts", "inventory_logs", "product_variants", "products", "categories", "payment_qr_configurations", "customer_profiles", "sessions", "accounts", "verifications", "users" RESTART IDENTITY CASCADE');
}

before(async () => {
  await truncate();
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => { resolve(); }); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server has no TCP address');
  baseUrl = `http://127.0.0.1:${address.port}`;

  const credentials = { email: 'sale-admin@example.com', password: 'StrongPassword123!' };
  const signup = await api('/auth/sign-up/email', { method: 'POST', body: { name: 'Sale Admin', ...credentials } });
  staffId = signup.body.user.id;
  await prisma.user.update({ where: { id: staffId }, data: { role: UserRole.admin, emailVerified: true } });
  adminCookie = (await api('/auth/sign-in/email', { method: 'POST', body: credentials })).cookie!;
  await prisma.paymentQrConfiguration.create({
    data: { objectKey: 'sale-test-qr', publicUrl: 'https://cdn.example.com/qr.png', detectedMimeType: 'image/png', byteSize: 100, providerName: 'Test', accountName: 'Test', accountIdentifier: 'TEST', instructions: 'Pay', isActive: true, activatedAt: new Date(), codMerchandiseAdvancePercent: '0', uploadedById: staffId, activatedById: staffId },
  });

  const tops = await prisma.category.create({ data: { name: 'Tops', slug: 'tops' } });
  const hoodies = await prisma.category.create({ data: { name: 'Hoodies', slug: 'hoodies', parentId: tops.id } });
  const pants = await prisma.category.create({ data: { name: 'Pants', slug: 'pants' } });
  const product = (categoryId: string, slug: string, price: string) => prisma.product.create({
    data: { categoryId, name: slug, slug, description: slug, images: [], status: ProductStatus.active, variants: { create: [{ sku: slug, size: 'M', color: 'Black', price, stockQty: 50 }] } },
    include: { variants: true },
  });
  const hoodie = await product(hoodies.id, 'hoodie', '4999.00');
  const pant = await product(pants.id, 'pant', '4500.00');
  shop = { tops: tops.id, hoodies: hoodies.id, pants: pants.id, hoodie: hoodie.id, pant: pant.id, hoodieVariant: hoodie.variants[0]!.id, pantVariant: pant.variants[0]!.id };
});

beforeEach(async () => { await prisma.saleCampaign.deleteMany(); });

after(async () => {
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  await truncate();
  await prisma.$disconnect();
});

test('only administrators manage sales, and bad input is refused', async () => {
  assert.equal((await api('/admin/sale-campaigns')).status, 401);
  const post = (fields: Record<string, unknown>) => api('/admin/sale-campaigns', { method: 'POST', cookie: adminCookie, body: campaign(fields) });
  assert.equal((await post({ percent: 95 })).status, 400);
  assert.equal((await post({ endsAt: hours(-2) })).status, 400);
  assert.equal((await post({ scope: 'products' })).status, 400);
  assert.equal((await post({ scope: 'categories' })).status, 400);
  assert.equal((await post({ scope: 'products', productIds: ['missing'] })).status, 422);
});

test('a sale follows its schedule, pause and end without touching stored prices', async () => {
  assert.deepEqual((await api('/sales/current')).body.data, []);
  const scheduled = await createCampaign({ startsAt: hours(1) });
  assert.equal(scheduled.status, 'scheduled');
  assert.equal((await prices()).hoodie, '4999.00');
  await prisma.saleCampaign.delete({ where: { id: scheduled.id } });

  const live = await createCampaign();
  assert.equal(live.status, 'live');
  const product = (await api('/products/hoodie')).body.data;
  assert.equal(product.variants[0].price, '3999.00');
  assert.equal(product.variants[0].originalPrice, '4999.00');
  assert.equal(product.minOriginalPrice, '4999.00');
  assert.equal(product.sale.name, 'Black Friday');
  assert.equal((await api('/sales/current')).body.data[0].percent, 20);

  const action = (name: string) => api(`/admin/sale-campaigns/${live.id}/${name}`, { method: 'POST', cookie: adminCookie });
  assert.equal((await action('pause')).body.data.status, 'paused');
  assert.equal((await prices()).hoodie, '4999.00');
  assert.equal((await action('resume')).body.data.status, 'live');
  assert.equal((await action('end')).body.data.status, 'ended');
  assert.equal((await prices()).hoodie, '4999.00');
  assert.equal((await action('resume')).status, 409);
  assert.equal((await prisma.productVariant.findUniqueOrThrow({ where: { id: shop.hoodieVariant } })).price.toFixed(2), '4999.00');
  assert.equal((await api(`/admin/sale-campaigns/${live.id}`, { method: 'DELETE', cookie: adminCookie })).status, 204);
});

test('filters and sorting use the sale price', async () => {
  // A sale on the parent category reaches its subcategories.
  await createCampaign({ scope: 'categories', categoryIds: [shop.tops], percent: 20 });
  assert.deepEqual(await prices('&onSale=true'), { hoodie: '3999.00' });
  assert.deepEqual(await prices('&maxPrice=4000'), { hoodie: '3999.00' });
  assert.deepEqual(Object.keys(await prices('&sort=price_asc')), ['hoodie', 'pant']);
  assert.deepEqual(Object.keys(await prices('&sort=price_desc')), ['pant', 'hoodie']);
  // A bigger sale on one product wins for that product only.
  await createCampaign({ scope: 'products', productIds: [shop.hoodie], percent: 50 });
  assert.deepEqual(await prices('&onSale=true'), { hoodie: '2499.00' });
  // Products left out of a store-wide sale keep their price.
  await prisma.saleCampaign.deleteMany();
  await createCampaign({ productIds: [shop.pant] });
  assert.deepEqual(await prices(), { hoodie: '3999.00', pant: '4500.00' });
});

test('one offer can give each product its own discount, the same on the website and at the till', async () => {
  const varied = {
    name: 'End of Year', scope: 'products', percent: 70, productIds: [shop.hoodie, shop.pant],
    productPercents: [{ productId: shop.hoodie, percent: 10 }, { productId: shop.pant, percent: 60 }],
  };
  const post = (fields: Record<string, unknown>) => api('/admin/sale-campaigns', { method: 'POST', cookie: adminCookie, body: campaign({ ...varied, ...fields }) });
  assert.equal((await post({ percent: 50 })).status, 400);
  assert.equal((await post({ productPercents: varied.productPercents.slice(1) })).status, 400);
  assert.equal((await post({ productPercents: [varied.productPercents[0], varied.productPercents[0]] })).status, 400);
  assert.equal((await post({ scope: 'all' })).status, 400);

  const offer = await createCampaign(varied);
  assert.equal(offer.productPercents.length, 2);
  const expected = { hoodie: '4499.00', pant: '1800.00' };
  assert.deepEqual(await prices(), expected);
  assert.deepEqual(await prices('&channel=pos'), expected);
  assert.deepEqual(await prices('&onSale=true'), expected);
  assert.deepEqual(await prices('&maxPrice=2000'), { pant: '1800.00' });
  assert.deepEqual(Object.keys(await prices('&sort=price_asc')), ['pant', 'hoodie']);
  assert.equal((await api('/products/hoodie')).body.data.sale.percent, 10);
  // One banner, promising the biggest discount there really is and not the limit.
  const banner = async () => (await api('/sales/current')).body.data.map((sale: any) => [sale.name, sale.percent, sale.isUpTo]);
  assert.deepEqual(await banner(), [['End of Year', 60, true]]);

  const cart = await api('/cart/items', { method: 'POST', body: { variantId: shop.hoodieVariant, qty: 1 } });
  assert.equal(cart.body.data.subtotal, '4499.00');
  const guest = { name: 'Buyer', email: 'buyer2@example.com', phone: '9800000002', fullAddress: 'Boudha, Kathmandu', city: 'Kathmandu' };
  const placed = await api('/checkout', { method: 'POST', cookie: cart.cookie!, body: { guest, paymentMethod: 'qr', expectedSubtotal: '4499.00' } });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const buyer = await prisma.customerProfile.create({ data: { fullName: 'Till Buyer', normalizedPhone: '9800000010', normalizedEmail: 'till@example.com', birthDate: new Date('2000-01-01'), preferredCalendar: 'AD' } });
  const sold = await createSale(staffId, { items: [{ variantId: shop.hoodieVariant, qty: 1 }, { variantId: shop.pantVariant, qty: 1 }], paymentMethod: 'cash', customerProfileId: buyer.id, expectedSubtotal: '6299.00' });
  assert.equal(sold.total, '6299.00');

  // A hidden product does not count towards the promise.
  await prisma.product.update({ where: { id: shop.pant }, data: { status: ProductStatus.archived } });
  assert.deepEqual(await banner(), [['End of Year', 10, false]]);
  await prisma.product.update({ where: { id: shop.pant }, data: { status: ProductStatus.active } });

  // Another offer with a bigger discount still wins, per product.
  const everything = await createCampaign({ percent: 30 });
  assert.deepEqual(await prices(), { hoodie: '3499.00', pant: '1800.00' });
  await prisma.saleCampaign.delete({ where: { id: everything.id } });

  // Going back to one discount for all clears the separate ones.
  const { name, scope, productIds } = varied;
  const edited = await api(`/admin/sale-campaigns/${offer.id}`, { method: 'PATCH', cookie: adminCookie, body: campaign({ name, scope, productIds, percent: 20 }) });
  assert.deepEqual(edited.body.data.productPercents, []);
  assert.deepEqual(await prices(), { hoodie: '3999.00', pant: '3600.00' });
});

test('colours of one product can have their own discount, everywhere it is sold', async () => {
  const tee = await prisma.product.create({
    data: {
      categoryId: shop.tops, name: 'tee', slug: 'tee', description: 'tee', images: ['https://cdn.example.com/tee.png'], status: ProductStatus.active,
      variants: { create: [['blue', 'S'], ['blue', 'M'], ['red', 'S'], ['green', 'S']].map(([color, size]) => ({ sku: `tee-${color}-${size}`, size: size!, color: color!, price: '1000.00', stockQty: 20 })) },
    },
    include: { variants: true },
  });
  const id = (sku: string) => tee.variants.find((variant) => variant.sku === `tee-${sku}`)!.id;
  const offer = {
    name: 'Colours', scope: 'products', percent: 70, productIds: [tee.id, shop.pant],
    productPercents: [{ productId: tee.id, percent: 10 }, { productId: shop.pant, percent: 50 }],
    variantPercents: [{ variantId: id('red-S'), percent: 0 }, { variantId: id('green-S'), percent: 70 }],
  };
  try {
    const post = (fields: Record<string, unknown>) => api('/admin/sale-campaigns', { method: 'POST', cookie: adminCookie, body: campaign({ ...offer, ...fields }) });
    assert.equal((await post({ variantPercents: [{ variantId: id('red-S'), percent: 71 }] })).status, 400);
    assert.equal((await post({ productPercents: [] })).status, 400);
    assert.equal((await post({ variantPercents: [{ variantId: shop.hoodieVariant, percent: 5 }] })).status, 422);
    const saved = await createCampaign(offer);
    assert.deepEqual(saved.range, { min: 10, max: 70 });

    for (const channel of ['web', 'pos']) {
      const product = (await api(`/products/tee?channel=${channel}`)).body.data;
      const bySku = Object.fromEntries(product.variants.map((variant: any) => [variant.sku, [variant.price, variant.sale?.percent ?? null]]));
      assert.deepEqual(bySku, { 'tee-blue-S': ['900.00', 10], 'tee-blue-M': ['900.00', 10], 'tee-red-S': ['1000.00', null], 'tee-green-S': ['300.00', 70] });
      assert.deepEqual([product.minPrice, product.sale.percent, product.sale.isUpTo], ['300.00', 70, true]);
    }

    // A new red size stays at the normal price, like the other red sizes.
    await prisma.productVariant.create({ data: { productId: tee.id, sku: 'tee-red-M', size: 'M', color: 'Red', price: '1000.00', stockQty: 5 } });
    const newSize = (await api('/products/tee')).body.data.variants.find((variant: any) => variant.sku === 'tee-red-M');
    assert.equal(newSize.originalPrice, null);

    // Shopping by discount.
    assert.deepEqual((await api('/sales/discounts')).body.data, [{ percent: 70, products: 1 }, { percent: 50, products: 1 }, { percent: 10, products: 1 }]);
    assert.deepEqual(Object.keys(await prices('&discount=10')), ['tee']);
    assert.deepEqual(Object.keys(await prices('&discount=50')), ['pant']);
    assert.deepEqual(await prices('&discount=30'), {});
    const [banner] = (await api('/sales/current')).body.data;
    assert.deepEqual([banner.percent, banner.isUpTo, banner.bannerStyle, banner.colors], [70, true, 'products', null]);
    assert.deepEqual(banner.products.map((product: any) => [product.slug, product.color, product.percent, product.price]), [['tee', 'green', 70, '300.00'], ['pant', 'Black', 50, '2250.00']]);

    // Bag, checkout and till charge each colour its own price.
    const first = await api('/cart/items', { method: 'POST', body: { variantId: id('green-S'), qty: 1 } });
    const cookie = first.cookie!;
    assert.equal((await api('/cart/items', { method: 'POST', cookie, body: { variantId: id('red-S'), qty: 1 } })).body.data.subtotal, '1300.00');
    const guest = { name: 'Buyer', email: 'buyer3@example.com', phone: '9800000003', fullAddress: 'Boudha, Kathmandu', city: 'Kathmandu' };
    const placed = await api('/checkout', { method: 'POST', cookie, body: { guest, paymentMethod: 'qr', expectedSubtotal: '1300.00' } });
    assert.equal(placed.status, 201, JSON.stringify(placed.body));
    const buyer = await prisma.customerProfile.create({ data: { fullName: 'Colour Buyer', normalizedPhone: '9800000011', normalizedEmail: 'colour@example.com', birthDate: new Date('2000-01-01'), preferredCalendar: 'AD' } });
    const sold = await createSale(staffId, { items: [{ variantId: id('blue-S'), qty: 1 }, { variantId: id('red-S'), qty: 1 }, { variantId: id('green-S'), qty: 1 }], paymentMethod: 'cash', customerProfileId: buyer.id, expectedSubtotal: '2200.00' });
    assert.equal(sold.total, '2200.00');
  } finally {
    // The other tests count on two products; sold lines keep pointing at the variants.
    await prisma.product.update({ where: { id: tee.id }, data: { status: ProductStatus.archived } });
  }
});

test('the biggest discounts lead the shop until an administrator turns that off', async () => {
  const slugs = async (query = '') => Object.keys(await prices(query));
  const usual = await slugs();
  const last = usual.at(-1)!;
  const settings = (offersFirst: boolean) => api('/admin/sale-campaigns/settings', { method: 'PUT', cookie: adminCookie, body: { offersFirst } });
  try {
    assert.equal((await api('/admin/sale-campaigns/settings')).status, 401);
    assert.deepEqual((await api('/admin/sale-campaigns/settings', { cookie: adminCookie })).body.data, { offersFirst: true });
    await createCampaign({ scope: 'products', productIds: [last === 'hoodie' ? shop.hoodie : shop.pant] });
    assert.equal((await slugs())[0], last);
    // "New arrivals" and the counter keep the shop's own order.
    assert.deepEqual(await slugs('&sort=newest'), usual);
    assert.deepEqual(await slugs('&channel=pos'), usual);
    assert.equal((await settings(false)).status, 200);
    assert.deepEqual(await slugs(), usual);
    assert.equal((await slugs('&sort=discount'))[0], last);
  } finally {
    await prisma.siteSetting.deleteMany({ where: { key: 'offers-first' } });
  }
});

test('an offer keeps its own banner colours, and a copy keeps its photo', async () => {
  const bad = await api('/admin/sale-campaigns', { method: 'POST', cookie: adminCookie, body: campaign({ colors: { background: 'red', accent: '#ffffff' } }) });
  assert.equal(bad.status, 400);
  const offer = await createCampaign({ colors: { background: '#102030', accent: '#FFD400' }, bannerStyle: 'photo' });
  const [banner] = (await api('/sales/current')).body.data;
  assert.deepEqual(banner.colors, { background: '#102030', accent: '#ffd400' });
  await prisma.saleCampaign.update({ where: { id: offer.id }, data: { bannerImageUrl: 'https://cdn.example.com/banner.jpg', bannerImageKey: 'site/banner.jpg' } });
  const copy = await createCampaign({ name: 'Copy', startsAt: hours(1), bannerStyle: 'photo', copyBannerFrom: offer.id });
  assert.equal(copy.bannerImageUrl, 'https://cdn.example.com/banner.jpg');
  assert.equal('bannerImageKey' in copy, false);
  // The original still uses the photo, so removing it from the copy deletes no file.
  const removed = await api(`/admin/sale-campaigns/${copy.id}/banner`, { method: 'DELETE', cookie: adminCookie });
  assert.equal(removed.body.data.bannerImageUrl, null);
  assert.equal((await api(`/admin/sale-campaigns/${offer.id}/banner`, { method: 'PUT', cookie: adminCookie })).status, 400);
});

test('a website-only sale does not reach the POS', async () => {
  await createCampaign({ appliesInStore: false });
  assert.equal((await prices()).hoodie, '3999.00');
  assert.equal((await prices('&channel=pos')).hoodie, '4999.00');
});

test('checkout charges the sale price and stops when the price changed meanwhile', async () => {
  const sale = await createCampaign({ percent: 20 });
  const added = await api('/cart/items', { method: 'POST', body: { variantId: shop.hoodieVariant, qty: 2 } });
  const cookie = added.cookie!;
  assert.equal(added.body.data.subtotal, '7998.00');
  assert.equal(added.body.data.savings, '2000.00');
  const guest = { name: 'Buyer', email: 'buyer@example.com', phone: '9800000001', fullAddress: 'Boudha, Kathmandu', city: 'Kathmandu' };
  const stale = await api('/checkout', { method: 'POST', cookie, body: { guest, paymentMethod: 'qr', expectedSubtotal: '9998.00' } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'PRICES_CHANGED');
  const placed = await api('/checkout', { method: 'POST', cookie, body: { guest, paymentMethod: 'qr', expectedSubtotal: '7998.00' } });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  assert.equal(placed.body.data.order.subtotal, '7998.00');

  // The order keeps its sale price and name after the sale is gone.
  await api(`/admin/sale-campaigns/${sale.id}`, { method: 'DELETE', cookie: adminCookie });
  const item = (await api(`/orders/${placed.body.data.order.id}`, { cookie })).body.data.items[0];
  assert.deepEqual([item.price, item.originalPrice, item.saleName], ['3999.00', '4999.00', 'Black Friday']);
});

test('the POS charges the in-store sale price and checks the cashier total', async () => {
  await createCampaign({ percent: 10 });
  const customer = await prisma.customerProfile.create({ data: { fullName: 'Walk In', normalizedPhone: '9800000009', normalizedEmail: 'walkin@example.com', birthDate: new Date('2000-01-01'), preferredCalendar: 'AD' } });
  const ticket = { items: [{ variantId: shop.pantVariant, qty: 1 }], paymentMethod: 'cash' as const, customerProfileId: customer.id };
  await assert.rejects(createSale(staffId, { ...ticket, expectedSubtotal: '4500.00' }), { code: 'PRICES_CHANGED' });
  const sold = await createSale(staffId, { ...ticket, expectedSubtotal: '4050.00' });
  assert.equal(sold.total, '4050.00');
  assert.deepEqual([sold.items[0]!.originalPrice, sold.items[0]!.saleName], ['4500.00', 'Black Friday']);
});
