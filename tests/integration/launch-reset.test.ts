import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';
import { ProductStatus, UserRole } from '@prisma/client';
import { app } from '../../src/app.js';
import { prisma } from '../../src/configs/database.config.js';
import { ResetRefused, applyReset, planReset } from '../../src/scripts/launch-reset.js';

let server: Server;
let baseUrl: string;
let adminCookie: string;
let database: string;

async function api(path: string, options: { method?: string; body?: unknown; cookie?: string | null } = {}) {
  const cookie = options.cookie === undefined ? adminCookie : options.cookie;
  const response = await fetch(`${baseUrl}/api/v1${path}`, {
    method: options.method ?? 'GET',
    headers: {
      Origin: 'http://localhost:5173',
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined, cookie: response.headers.get('set-cookie')?.split(';', 1)[0] };
}

async function truncate() {
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "_ProductToSaleCampaign", "sale_campaigns", "email_outbox", "payment_qr_configuration_events", "payment_qr_configurations", "wishlist_items", "cart_items", "carts", "addresses", "customer_profiles", "inventory_logs", "product_variants", "products", "categories", "sessions", "accounts", "verifications", "users" RESTART IDENTITY CASCADE');
}

async function signUp(email: string, role: UserRole) {
  const credentials = { email, password: 'StrongPassword123!' };
  const signup = await api('/auth/sign-up/email', { method: 'POST', body: { name: email.split('@')[0], ...credentials }, cookie: null });
  await prisma.user.update({ where: { id: signup.body.user.id }, data: { role, emailVerified: true } });
  const cookie = (await api('/auth/sign-in/email', { method: 'POST', body: credentials, cookie: null })).cookie!;
  return { id: signup.body.user.id as string, cookie };
}

before(async () => {
  await truncate();
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => { resolve(); }); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server has no TCP address');
  baseUrl = `http://127.0.0.1:${address.port}`;
  adminCookie = (await signUp('owner@example.com', UserRole.admin)).cookie;
  database = (await planReset(prisma)).database;
});

after(async () => {
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  await truncate();
  await prisma.$disconnect();
});

async function seedTestShop() {
  const category = await prisma.category.create({ data: { name: 'Tees', slug: 'tees' } });
  const live = await prisma.product.create({
    data: { categoryId: category.id, name: 'Logo Tee', slug: 'logo-tee', description: 'Tee', images: ['https://cdn.example.com/tee.png'], status: ProductStatus.active,
      variants: { create: [{ sku: 'TEE-M', size: 'M', color: 'Black', price: '1999.00', stockQty: 12 }, { sku: 'TEE-L', size: 'L', color: 'Black', price: '1999.00', stockQty: 3 }] } },
    include: { variants: true },
  });
  const old = await prisma.product.create({ data: { categoryId: category.id, name: 'Old Tee', slug: 'old-tee', description: 'Tee', images: [], status: ProductStatus.archived, variants: { create: [{ sku: 'OLD-M', size: 'M', color: 'Red', price: '999.00', stockQty: 4 }] } } });
  const bare = await prisma.product.create({ data: { categoryId: category.id, name: 'No Sizes Yet', slug: 'no-sizes', description: 'Tee', images: [], status: ProductStatus.draft } });
  const variant = live.variants[0]!;
  await prisma.inventoryLog.create({ data: { variantId: variant.id, changeQty: 12, reason: 'initial_stock', source: 'admin', referenceId: 'seed' } });
  const customer = await signUp('shopper@example.com', UserRole.customer);
  await prisma.address.create({ data: { userId: customer.id, label: 'Home', fullAddress: 'Test street', city: 'Kathmandu', phone: '9800000000', isDefault: true } });
  await prisma.cart.create({ data: { userId: customer.id, items: { create: [{ variantId: variant.id, qty: 1 }] } } });
  await prisma.cart.create({ data: { sessionId: 'guest-session', items: { create: [{ variantId: variant.id, qty: 2 }] } } });
  await prisma.wishlistItem.create({ data: { userId: customer.id, variantId: variant.id } });
  await prisma.customerProfile.create({ data: { fullName: 'Walk-in Tester', userId: customer.id } });
  await prisma.saleCampaign.create({ data: { name: 'Test sale', percent: 10, scope: 'products', startsAt: new Date(), products: { connect: { id: live.id } } } });
  await prisma.emailOutbox.create({ data: { kind: 'auth_verification', recipientEmail: 'shopper@example.com', deduplicationKey: 'test-1' } });
  return { live, old, bare, variant, customer };
}

test('the reset refuses the wrong database and customer-owned QR history, changing nothing', async () => {
  const shop = await seedTestShop();
  await assert.rejects(applyReset(prisma, { confirmDatabase: 'rogueon_production' }), ResetRefused);
  assert.equal(await prisma.user.count({ where: { role: 'customer' } }), 1);

  // A customer that once uploaded a payment QR (only possible if their role was changed) cannot be deleted.
  const qr = await prisma.paymentQrConfiguration.create({ data: { objectKey: 'qr/test.png', publicUrl: 'https://cdn.example.com/qr.png', detectedMimeType: 'image/png', byteSize: 10, uploadedById: shop.customer.id } });
  await assert.rejects(applyReset(prisma, { confirmDatabase: database }), /payment QR/);
  assert.equal(await prisma.inventoryLog.count(), 1, 'nothing changed after a refused reset');
  assert.equal((await prisma.product.findUniqueOrThrow({ where: { id: shop.live.id } })).status, ProductStatus.active);
  await prisma.paymentQrConfiguration.delete({ where: { id: qr.id } });
  await truncate();
  adminCookie = (await signUp('owner@example.com', UserRole.admin)).cookie;
});

test('the reset clears test data, keeps the catalogue and staff, and logs start again with the first restock', async () => {
  const shop = await seedTestShop();
  const cashier = await signUp('till@example.com', UserRole.cashier);
  const plan = await planReset(prisma);
  assert.equal(plan.customers, 1);
  assert.equal(plan.products.active, 1);
  assert.equal(plan.unitsInStock, 19);

  const result = await applyReset(prisma, { confirmDatabase: database });
  assert.equal(result.removedCustomers, 1);
  assert.equal(result.productsMovedToDraft, 1);

  // Wiped
  for (const [name, count] of Object.entries({
    customers: await prisma.user.count({ where: { role: 'customer' } }), addresses: await prisma.address.count(), carts: await prisma.cart.count(),
    cartItems: await prisma.cartItem.count(), wishlist: await prisma.wishlistItem.count(), profiles: await prisma.customerProfile.count(),
    offers: await prisma.saleCampaign.count(), emails: await prisma.emailOutbox.count(), logs: await prisma.inventoryLog.count(),
  })) assert.equal(count, 0, name);
  assert.equal(await prisma.session.count({ where: { userId: shop.customer.id } }), 0);
  // Kept and reset
  assert.equal(await prisma.category.count(), 1);
  assert.deepEqual((await prisma.product.findMany({ orderBy: { slug: 'asc' }, select: { slug: true, status: true, images: true } })).map((row) => `${row.slug}:${row.status}`), ['logo-tee:draft', 'no-sizes:draft', 'old-tee:archived']);
  assert.deepEqual((await prisma.product.findUniqueOrThrow({ where: { id: shop.live.id } })).images, ['https://cdn.example.com/tee.png'], 'photos kept');
  assert.equal((await prisma.productVariant.aggregate({ _sum: { stockQty: true } }))._sum.stockQty, 0);
  assert.equal(await prisma.productVariant.count(), 3);
  // Staff keep working
  assert.equal((await api('/admin/products?limit=5')).status, 200);
  assert.equal((await api('/pos/products?search=tee', { cookie: cashier.cookie })).status !== 401, true);
  // Storefront shows nothing until products go live
  assert.equal((await api('/products/logo-tee', { cookie: null })).status, 404);

  // Running it again is harmless
  const again = await applyReset(prisma, { confirmDatabase: database });
  assert.equal(again.productsMovedToDraft + again.variantsZeroed + again.removedCustomers, 0);

  // After launch: restock writes the first log entry, then the product goes live in bulk
  assert.equal((await api(`/admin/stock/${shop.variant.id}/restock`, { method: 'PATCH', body: { quantity: 20 } })).status, 200);
  const logs = await prisma.inventoryLog.findMany();
  assert.equal(logs.length, 1);
  assert.equal(logs[0]!.changeQty, 20);

  const stockList = await api('/admin/dashboards/low-stock?threshold=1000&includeDrafts=true');
  assert.equal(stockList.body.count, 2, 'draft variants show on the Stock page; archived ones do not');
  assert.equal((await api('/admin/dashboards/low-stock?threshold=1000')).body.count, 0, 'dashboard still counts live products only');

  const bulk = await api('/admin/products/status', { method: 'PATCH', body: { ids: [shop.live.id, shop.old.id, shop.bare.id, 'missing-id'], status: 'active' } });
  assert.equal(bulk.status, 200, JSON.stringify(bulk.body));
  assert.equal(bulk.body.data.updated, 1);
  assert.deepEqual(bulk.body.data.skipped.map((entry: { reason: string }) => entry.reason).sort(), ['archived; restore it first', 'has no sizes or colours yet', 'not found']);
  assert.deepEqual(bulk.body.data.liveWithoutStock, []);
  assert.equal((await api('/products/logo-tee', { cookie: null })).status, 200);
  assert.equal((await prisma.product.findUniqueOrThrow({ where: { id: shop.old.id } })).status, ProductStatus.archived);

  assert.equal((await api('/admin/products/status', { method: 'PATCH', body: { ids: [shop.live.id, shop.live.id], status: 'active' } })).status, 400);
  assert.equal((await api('/admin/products/status', { method: 'PATCH', body: { ids: [shop.live.id], status: 'archived' } })).status, 400);
  assert.equal((await api('/admin/products/status', { method: 'PATCH', body: { ids: [shop.live.id], status: 'draft' }, cookie: cashier.cookie })).status, 403);
  const list = await api('/admin/products?limit=5');
  assert.equal(list.body.data.find((row: { id: string }) => row.id === shop.live.id).variants.reduce((sum: number, row: { stockQty: number }) => sum + row.stockQty, 0), 20);
});

test('a catalogue reset also removes every category, product, variant and photo, keeping staff', async () => {
  await truncate();
  adminCookie = (await signUp('owner@example.com', UserRole.admin)).cookie;
  const shop = await seedTestShop();
  await prisma.productImage.create({ data: { productId: shop.live.id, objectKey: 'products/test/front.png', publicUrl: 'https://cdn.example.com/front.png', sortOrder: 0, color: 'Black' } });
  await prisma.category.update({ where: { id: shop.live.categoryId }, data: { imageUrl: 'https://cdn.example.com/cat.png', imageObjectKey: 'categories/test.png' } });

  const plan = await planReset(prisma);
  assert.deepEqual(plan.catalog, { categories: 1, products: 3, variants: 3, photos: 1 });
  assert.deepEqual(plan.catalogPhotoKeys.sort(), ['categories/test.png', 'products/test/front.png']);

  // Without --catalog the catalogue is untouched by the plan; the dry run changes nothing.
  assert.equal(await prisma.product.count(), 3);

  const result = await applyReset(prisma, { confirmDatabase: database, catalog: true });
  assert.equal(result.catalogRemoved, true);
  for (const [name, count] of Object.entries({
    categories: await prisma.category.count(), products: await prisma.product.count(), variants: await prisma.productVariant.count(),
    photos: await prisma.productImage.count(), logs: await prisma.inventoryLog.count(), carts: await prisma.cartItem.count(),
    wishlist: await prisma.wishlistItem.count(), offers: await prisma.saleCampaign.count(), customers: await prisma.user.count({ where: { role: 'customer' } }),
  })) assert.equal(count, 0, name);

  // Staff keep working and can build the catalogue again, with the same names and web addresses.
  assert.equal((await api('/admin/products?limit=5')).status, 200);
  const category = await api('/admin/categories', { method: 'POST', body: { name: 'Tees' } });
  assert.equal(category.status, 201, JSON.stringify(category.body));
  const product = await api('/admin/products', { method: 'POST', body: { categoryId: category.body.data.id, name: 'Logo Tee', description: 'Tee', status: 'draft' } });
  assert.equal(product.status, 201, JSON.stringify(product.body));
  assert.equal(product.body.data.slug, 'logo-tee');
});
