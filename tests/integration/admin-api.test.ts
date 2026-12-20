import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';
import {
  OrderPaymentStatus,
  OrderStatus,
  PaymentStatus,
  Prisma,
  ProductStatus,
  UserRole,
} from '@prisma/client';
import { app } from '../../src/app.js';
import { prisma } from '../../src/configs/database.config.js';

let server: Server;
let baseUrl: string;
let sequence = 0;

type ApiResult = { status: number; body: any; cookie?: string };

async function api(
  path: string,
  options: { method?: string; body?: unknown; cookie?: string } = {},
): Promise<ApiResult> {
  const headers: Record<string, string> = { Origin: 'http://localhost:5173' };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.cookie) headers.Cookie = options.cookie;
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await response.text();
  const setCookie = response.headers.get('set-cookie')?.split(';', 1)[0];
  return {
    status: response.status,
    body: text ? JSON.parse(text) : undefined,
    ...(setCookie ? { cookie: setCookie } : {}),
  };
}

async function createAuthenticatedUser(role: UserRole) {
  sequence += 1;
  const email = `admin-api-${role}-${sequence}@example.com`;
  const signup = await api('/api/v1/auth/sign-up/email', {
    method: 'POST',
    body: { name: `${role} Test`, email, password: 'StrongPassword123!' },
  });
  assert.equal(signup.status, 200);
  await prisma.user.update({ where: { id: signup.body.user.id as string }, data: { role, emailVerified: true } });
  const signIn = await api('/api/v1/auth/sign-in/email', { method: 'POST', body: { email, password: 'StrongPassword123!' } });
  assert.equal(signIn.status, 200);
  assert.ok(signIn.cookie);
  return { id: signup.body.user.id as string, email, cookie: signIn.cookie };
}

async function truncateTestData() {
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
      "pos_sale_items", "pos_sales", "payments", "order_items", "orders",
      "wishlist_items", "cart_items", "carts", "inventory_logs",
      "product_variants", "products", "categories", "addresses",
      "sessions", "accounts", "verifications", "users"
    RESTART IDENTITY CASCADE
  `);
}

before(async () => {
  await prisma.$connect();
  await truncateTestData();
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Test server has no TCP address');
      baseUrl = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  await truncateTestData();
  await prisma.$disconnect();
});

test('complete Admin API contract', async (context) => {
  const customer = await createAuthenticatedUser(UserRole.customer);
  const cashier = await createAuthenticatedUser(UserRole.cashier);
  const admin = await createAuthenticatedUser(UserRole.admin);

  await context.test('website photos: public read, admin-only changes, reset to the original', async () => {
    await prisma.siteImage.deleteMany();
    const startVideo = (slot: string, size: number, cookie?: string) => api(`/api/v1/admin/site-images/${slot}/video-uploads`, { method: 'POST', body: { size }, ...(cookie ? { cookie } : {}) });
    assert.equal((await startVideo('home-hero-video', 10)).status, 401);
    assert.equal((await startVideo('home-story', 10, admin.cookie)).status, 404);
    assert.equal((await startVideo('home-hero-video', 600 * 1024 * 1024, admin.cookie)).status, 400);
    assert.equal((await api('/api/v1/admin/site-images/video-uploads/nope', { cookie: admin.cookie })).status, 404);
    assert.deepEqual((await api('/api/v1/site-images')).body, { data: {} });
    await prisma.siteImage.create({ data: { slot: 'home-story', url: 'https://cdn.example.com/story.jpg', objectKey: 'site/home-story/test.jpg' } });
    assert.deepEqual((await api('/api/v1/site-images')).body, { data: { 'home-story': 'https://cdn.example.com/story.jpg' } });

    const path = '/api/v1/admin/site-images/home-story';
    assert.equal((await api(path, { method: 'DELETE' })).status, 401);
    assert.equal((await api(path, { method: 'DELETE', cookie: customer.cookie })).status, 403);
    assert.equal((await api(path, { method: 'DELETE', cookie: cashier.cookie })).status, 403);
    const unknown = await api('/api/v1/admin/site-images/not-a-slot', { method: 'DELETE', cookie: admin.cookie });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error.code, 'SITE_IMAGE_SLOT_NOT_FOUND');
    assert.equal((await api(path, { method: 'PUT', cookie: admin.cookie })).body.error.code, 'IMAGE_REQUIRED');

    assert.equal((await api(path, { method: 'DELETE', cookie: admin.cookie })).status, 200);
    assert.equal((await api(path, { method: 'DELETE', cookie: admin.cookie })).status, 200);
    assert.deepEqual((await api('/api/v1/site-images')).body, { data: {} });

    // Video slots only take real videos, whatever the file claims to be.
    const form = new FormData();
    form.append('image', new Blob([Buffer.from('not a video')], { type: 'video/mp4' }), 'clip.mp4');
    const fake = await fetch(`${baseUrl}/api/v1/admin/site-images/home-hero-video`, { method: 'PUT', headers: { Origin: 'http://localhost:5173', Cookie: admin.cookie }, body: form });
    assert.equal(fake.status, 400);
    assert.equal(((await fake.json()) as { error: { code: string } }).error.code, 'UNSUPPORTED_VIDEO_TYPE');
  });

  await context.test('seasonal theme: public read, admin-only switch on and off', async () => {
    await prisma.siteSetting.deleteMany();
    assert.deepEqual((await api('/api/v1/site-theme')).body, { data: { theme: null } });
    const path = '/api/v1/admin/site-theme';
    const on = { method: 'PUT', body: { theme: 'christmas' } };
    assert.equal((await api(path, on)).status, 401);
    assert.equal((await api(path, { ...on, cookie: customer.cookie })).status, 403);
    assert.equal((await api(path, { ...on, cookie: cashier.cookie })).status, 403);
    assert.equal((await api(path, { method: 'PUT', body: { theme: 'halloween-party' }, cookie: admin.cookie })).status, 400);
    assert.equal((await api(path, { ...on, cookie: admin.cookie })).status, 200);
    assert.deepEqual((await api('/api/v1/site-theme')).body, { data: { theme: 'christmas' } });
    assert.equal((await api(path, { method: 'PUT', body: { theme: null }, cookie: admin.cookie })).status, 200);
    assert.deepEqual((await api('/api/v1/site-theme')).body, { data: { theme: null } });
  });

  await context.test('authorization boundary', async () => {
    assert.equal((await api('/api/v1/admin/categories')).status, 401);
    assert.equal((await api('/api/v1/admin/categories', { cookie: customer.cookie })).status, 403);
    assert.equal((await api('/api/v1/admin/categories', { cookie: cashier.cookie })).status, 403);
    assert.equal((await api('/api/v1/admin/categories', { cookie: admin.cookie })).status, 200);
  });

  let staffId = '';
  await context.test('staff management', async () => {
    const created = await api('/api/v1/admin/staffs', {
      method: 'POST',
      cookie: admin.cookie,
      body: {
        name: 'Created Cashier',
        email: 'created-cashier@example.com',
        password: 'StrongPassword123!',
        role: 'cashier',
      },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.data.isActive, true);
    staffId = created.body.data.id;
    assert.equal((await api('/api/v1/admin/staffs', { cookie: admin.cookie })).status, 200);
    assert.equal((await api(`/api/v1/admin/staffs/${staffId}`, { cookie: admin.cookie })).status, 200);
    assert.equal(
      (
        await api(`/api/v1/admin/staffs/${staffId}`, {
          method: 'PATCH',
          cookie: admin.cookie,
          body: { name: 'Updated Cashier' },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await api('/api/v1/admin/staffs', {
          method: 'POST',
          cookie: admin.cookie,
          body: {
            name: 'Duplicate',
            email: 'created-cashier@example.com',
            password: 'StrongPassword123!',
            role: 'cashier',
          },
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await api('/api/v1/admin/staffs', {
          method: 'POST',
          cookie: admin.cookie,
          body: { name: 'Bad Role', email: 'bad-role@example.com', password: 'StrongPassword123!', role: 'customer' },
        })
      ).status,
      400,
    );
    assert.equal((await api(`/api/v1/admin/staffs/${admin.id}`, { method: 'DELETE', cookie: admin.cookie })).status, 409);
    assert.equal((await api(`/api/v1/admin/staffs/${staffId}`, { method: 'DELETE', cookie: admin.cookie })).status, 200);
    const inactiveLogin = await api('/api/v1/auth/sign-in/email', {
      method: 'POST',
      body: { email: 'created-cashier@example.com', password: 'StrongPassword123!' },
    });
    assert.equal(inactiveLogin.status, 403);
    const reactivated = await api(`/api/v1/admin/staffs/${staffId}/reactivate`, {
      method: 'PATCH',
      cookie: admin.cookie,
    });
    assert.equal(reactivated.status, 200);
    assert.equal(reactivated.body.data.isActive, true);
    const activeLogin = await api('/api/v1/auth/sign-in/email', {
      method: 'POST',
      body: { email: 'created-cashier@example.com', password: 'StrongPassword123!' },
    });
    assert.equal(activeLogin.status, 200);
    assert.equal((await api('/api/v1/admin/staffs/missing', { cookie: admin.cookie })).status, 404);
  });

  let rootCategoryId = '';
  let childCategoryId = '';
  await context.test('category hierarchy', async () => {
    const root = await api('/api/v1/admin/categories', {
      method: 'POST', cookie: admin.cookie, body: { name: 'Clothing', slug: 'clothing' },
    });
    assert.equal(root.status, 201);
    rootCategoryId = root.body.data.id;
    const child = await api('/api/v1/admin/categories', {
      method: 'POST', cookie: admin.cookie, body: { name: 'Shirts', slug: 'shirts', parentId: rootCategoryId },
    });
    assert.equal(child.status, 201);
    childCategoryId = child.body.data.id;
    const tree = await api('/api/v1/admin/categories', { cookie: admin.cookie });
    assert.equal(tree.body.data[0].children[0].id, childCategoryId);
    assert.equal(
      (await api(`/api/v1/admin/categories/${rootCategoryId}`, { method: 'PATCH', cookie: admin.cookie, body: { parentId: rootCategoryId } })).status,
      409,
    );
    assert.equal(
      (await api(`/api/v1/admin/categories/${rootCategoryId}`, { method: 'PATCH', cookie: admin.cookie, body: { parentId: childCategoryId } })).status,
      409,
    );
    assert.equal(
      (await api('/api/v1/admin/categories', { method: 'POST', cookie: admin.cookie, body: { name: 'Bad', slug: 'bad', parentId: 'missing' } })).status,
      404,
    );
    assert.equal((await api(`/api/v1/admin/categories/${rootCategoryId}`, { method: 'DELETE', cookie: admin.cookie })).status, 409);
    const empty = await api('/api/v1/admin/categories', { method: 'POST', cookie: admin.cookie, body: { name: 'Empty', slug: 'empty' } });
    assert.equal((await api(`/api/v1/admin/categories/${empty.body.data.id}`, { method: 'DELETE', cookie: admin.cookie })).status, 200);
  });

  let productId = '';
  let variantId = '';
  await context.test('products, variants, and stock', async () => {
    const product = await api('/api/v1/admin/products', {
      method: 'POST',
      cookie: admin.cookie,
      body: {
        categoryId: childCategoryId,
        name: 'Classic Shirt',
        slug: 'classic-shirt',
        description: 'Classic shirt description',
        images: ['https://example.com/shirt.jpg'],
        status: 'active',
      },
    });
    assert.equal(product.status, 201);
    productId = product.body.data.id;
    // The same name in another category gets its own web address.
    const sameName = await api('/api/v1/admin/products', {
      method: 'POST', cookie: admin.cookie,
      body: { categoryId: rootCategoryId, name: 'Classic Shirt', slug: 'classic-shirt', description: 'Same name, other category', status: 'draft' },
    });
    assert.equal(sameName.status, 201);
    assert.equal(sameName.body.data.slug, 'classic-shirt-clothing');
    assert.equal((await api('/api/v1/admin/products?status=active&search=Classic', { cookie: admin.cookie })).body.pagination.total, 1);
    assert.equal((await api(`/api/v1/admin/products/${productId}`, { cookie: admin.cookie })).status, 200);
    assert.equal((await api(`/api/v1/admin/products/${productId}`, { method: 'PATCH', cookie: admin.cookie, body: { name: 'Updated Shirt' } })).status, 200);

    const variant = await api(`/api/v1/admin/products/${productId}/variants`, {
      method: 'POST', cookie: admin.cookie, body: { sku: 'SHIRT-M-BLK', size: 'M', color: 'Black', price: '1299.50', initialStock: 5 },
    });
    assert.equal(variant.status, 201);
    variantId = variant.body.data.id;
    assert.equal(variant.body.data.stockQty, 5);
    assert.equal(
      (await api(`/api/v1/admin/products/${productId}/variants`, { method: 'POST', cookie: admin.cookie, body: { sku: 'SHIRT-M-BLK', size: 'L', color: 'Black', price: '1299.50' } })).status,
      409,
    );
    assert.equal(
      (await api(`/api/v1/admin/products/${productId}/variants`, { method: 'POST', cookie: admin.cookie, body: { sku: 'BAD-PRICE', size: 'L', color: 'Black', price: '1.999' } })).status,
      400,
    );
    assert.equal((await api(`/api/v1/admin/variants/${variantId}`, { method: 'PATCH', cookie: admin.cookie, body: { color: 'Charcoal' } })).status, 200);
    assert.equal((await api(`/api/v1/admin/stock/${variantId}/restock`, { method: 'PATCH', cookie: admin.cookie, body: { quantity: 3 } })).body.data.stockQty, 8);
    assert.equal((await api(`/api/v1/admin/stock/${variantId}/adjust`, { method: 'PATCH', cookie: admin.cookie, body: { adjustment: -2 } })).body.data.stockQty, 6);
    assert.equal((await api(`/api/v1/admin/stock/${variantId}/adjust`, { method: 'PATCH', cookie: admin.cookie, body: { adjustment: -100 } })).status, 409);
    assert.equal((await api('/api/v1/admin/stock/logs?reason=restock', { cookie: admin.cookie })).body.pagination.total, 1);
    assert.equal((await api('/api/v1/admin/stock/missing/restock', { method: 'PATCH', cookie: admin.cookie, body: { quantity: 1 } })).status, 404);
    // A variant with stock and history is hidden, not deleted, and can be restored.
    const before = await prisma.productVariant.findUniqueOrThrow({ where: { id: variantId }, include: { _count: { select: { inventoryLogs: true } } } });
    const removed = await api(`/api/v1/admin/variants/${variantId}`, { method: 'DELETE', cookie: admin.cookie });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.data.result, 'archived');
    const hidden = await prisma.productVariant.findUniqueOrThrow({ where: { id: variantId }, include: { _count: { select: { inventoryLogs: true } } } });
    assert.ok(hidden.archivedAt);
    assert.equal(hidden.stockQty, before.stockQty);
    assert.equal(hidden._count.inventoryLogs, before._count.inventoryLogs);
    const lowStock = await api('/api/v1/admin/dashboards/low-stock?threshold=100000', { cookie: admin.cookie });
    assert.ok(!lowStock.body.data.some((row: { id: string }) => row.id === variantId));
    const again = await api(`/api/v1/admin/products/${before.productId}/variants`, { method: 'POST', cookie: admin.cookie, body: { size: before.size, color: before.color, price: '10' } });
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, 'VARIANT_REMOVED');
    assert.equal((await api(`/api/v1/admin/variants/${variantId}/restore`, { method: 'POST', cookie: cashier.cookie })).status, 403);
    const restored = await api(`/api/v1/admin/variants/${variantId}/restore`, { method: 'POST', cookie: admin.cookie });
    assert.equal(restored.status, 200);
    assert.equal(restored.body.data.archivedAt, null);
    assert.equal((await api('/api/v1/admin/variants/missing/restore', { method: 'POST', cookie: admin.cookie })).status, 404);

    const disposable = await api(`/api/v1/admin/products/${productId}/variants`, {
      method: 'POST', cookie: admin.cookie, body: { sku: 'DISPOSABLE', size: 'S', color: 'White', price: '10.00', initialStock: 0 },
    });
    assert.equal((await api(`/api/v1/admin/variants/${disposable.body.data.id}`, { method: 'DELETE', cookie: admin.cookie })).status, 200);
  });

  async function seedOrder(suffix: string) {
    return prisma.order.create({
      data: {
        orderNumber: `WEB-${suffix}`,
        status: OrderStatus.pending,
        subtotal: new Prisma.Decimal('100.00'),
        shippingFee: new Prisma.Decimal('0.00'),
        total: new Prisma.Decimal('100.00'),
        paymentMethod: 'qr',
        paymentStatus: OrderPaymentStatus.unpaid,
        guestName: 'Guest',
        guestPhone: '9800000000',
        guestFullAddress: 'Test address',
        guestCity: 'Kathmandu',
        items: {
          create: {
            variantId,
            productName: 'Updated Shirt',
            productImageUrl: 'https://example.com/shirt.jpg',
            variantSku: 'SHIRT-M-BLK',
            variantSize: 'M',
            variantColor: 'Charcoal',
            qty: 1,
            price: new Prisma.Decimal('100.00'),
          },
        },
        payments: { create: { method: 'qr', status: PaymentStatus.pending_verification, amount: new Prisma.Decimal('100.00') } },
      },
    });
  }

  await context.test('product search matches every word, in any order', async () => {
    const draft = await api('/api/v1/admin/products', {
      method: 'POST', cookie: admin.cookie,
      body: { categoryId: childCategoryId, name: 'Search Varsity Jacket', description: 'Search test', status: 'draft' },
    });
    assert.equal(draft.status, 201);
    const id = draft.body.data.id as string;
    assert.equal((await api(`/api/v1/admin/products/${id}/variants`, { method: 'POST', cookie: admin.cookie, body: { size: 'XL', color: 'Maroon', price: '100.00' } })).status, 201);
    const found = async (search: string) => (await api(`/api/v1/admin/products?search=${encodeURIComponent(search)}`, { cookie: admin.cookie }))
      .body.data.map((row: { id: string }) => row.id).includes(id);
    assert.equal(await found('jacket varsity search'), true, 'words in any order');
    assert.equal(await found('maroon jacket'), true, 'colour');
    assert.equal(await found('search xl'), true, 'size');
    assert.equal(await found('search l'), false, 'one letter is a size, not part of a name');
    assert.equal(await found('jacket purple'), false, 'every word must match');
  });

  await context.test('the product list shows variants and flags products sharing a name', async () => {
    const make = async (name: string, color: string, categoryId = childCategoryId) => {
      const created = await api('/api/v1/admin/products', { method: 'POST', cookie: admin.cookie, body: { categoryId, name, description: 'Group test', status: 'draft' } });
      assert.equal(created.status, 201);
      const id = created.body.data.id as string;
      assert.equal((await api(`/api/v1/admin/products/${id}/variants`, { method: 'POST', cookie: admin.cookie, body: { size: 'M', color, price: '100.00', initialStock: 2 } })).status, 201);
      return id;
    };
    const first = await make('Twin Henley', 'Brown');
    const second = await make('twin  henley ', 'Black');
    // The same name in another category is a different product (a T-shirt and a hoodie of one design).
    const otherCategory = await make('Twin Henley', 'Grey', rootCategoryId);
    const list = await api('/api/v1/admin/products?search=twin%20henley&sort=name', { cookie: admin.cookie });
    assert.equal(list.status, 200);
    const rows = list.body.data as Array<{ id: string; sameNameCount: number; variants: Array<{ id: string; color: string; size: string; stockQty: number; price: string }> }>;
    for (const id of [first, second]) {
      const row = rows.find((entry) => entry.id === id);
      assert.ok(row, 'both products are listed');
      assert.equal(row.sameNameCount, 1, 'the other product with the same name is counted');
      assert.equal(row.variants.length, 1);
      assert.equal(row.variants[0]!.size, 'M');
      assert.equal(row.variants[0]!.stockQty, 2);
      assert.ok(row.variants[0]!.id && row.variants[0]!.color && row.variants[0]!.price);
    }
    assert.equal(rows.find((entry) => entry.id === otherCategory)?.sameNameCount, 0, 'another category does not count');
    assert.equal((await api(`/api/v1/admin/products/${second}`, { method: 'DELETE', cookie: admin.cookie })).status, 200);
    const after = await api(`/api/v1/admin/products?search=twin%20henley`, { cookie: admin.cookie });
    assert.equal(after.body.data.find((entry: { id: string }) => entry.id === first).sameNameCount, 0, 'archived products do not count');
    assert.ok(after.body.data.some((entry: { id: string }) => entry.id === second), 'archived products are listed by default');
    const hidden = await api(`/api/v1/admin/products?search=twin%20henley&archived=hide`, { cookie: admin.cookie });
    assert.equal(hidden.body.data.some((entry: { id: string }) => entry.id === second), false, 'archived=hide leaves them out');
    assert.equal(hidden.body.data.length, 2);
    assert.equal((await api('/api/v1/admin/products?sort=random', { cookie: admin.cookie })).status, 400);
  });

  await context.test('a product goes live only with a photo for every colour', async () => {
    const product = (path: string) => `/api/v1/admin/products${path}`;
    const create = await api(product(''), {
      method: 'POST', cookie: admin.cookie,
      body: { categoryId: childCategoryId, name: 'Photo Rule Tee', description: 'Needs photos', status: 'active' },
    });
    assert.equal(create.status, 422);
    assert.equal(create.body.error.code, 'PRODUCT_PHOTOS_REQUIRED');

    const draft = await api(product(''), {
      method: 'POST', cookie: admin.cookie,
      body: { categoryId: childCategoryId, name: 'Photo Rule Tee', description: 'Needs photos', status: 'draft' },
    });
    assert.equal(draft.status, 201);
    const id = draft.body.data.id as string;
    for (const [color, size] of [['Black', 'M'], ['Red', 'M']]) {
      assert.equal((await api(product(`/${id}/variants`), { method: 'POST', cookie: admin.cookie, body: { size, color, price: '100.00' } })).status, 201);
    }
    const goLive = () => api(product(`/${id}`), { method: 'PATCH', cookie: admin.cookie, body: { status: 'active' } });
    const bulkLive = () => api(product('/status'), { method: 'PATCH', cookie: admin.cookie, body: { ids: [id], status: 'active' } });

    // No photos at all
    assert.equal((await goLive()).status, 422);
    let bulk = await bulkLive();
    assert.equal(bulk.body.data.updated, 0);
    assert.deepEqual(bulk.body.data.skipped.map((entry: { reason: string }) => entry.reason), ['has no photos']);

    // A Black photo only: Red is still missing
    const black = await prisma.productImage.create({ data: { productId: id, publicUrl: 'https://example.com/black.png', sortOrder: 0, color: 'Black' } });
    const partly = await goLive();
    assert.equal(partly.status, 422);
    assert.match(partly.body.error.message, /no photo for Red/);
    bulk = await bulkLive();
    assert.deepEqual(bulk.body.data.skipped.map((entry: { reason: string }) => entry.reason), ['has no photo for Red']);
    assert.equal((await prisma.product.findUniqueOrThrow({ where: { id } })).status, ProductStatus.draft);

    // A Red photo too: it can go live
    const red = await prisma.productImage.create({ data: { productId: id, publicUrl: 'https://example.com/red.png', sortOrder: 1, color: 'Red' } });
    assert.equal((await goLive()).status, 200);

    // While live, a colour cannot lose its last photo, by removal or by relabelling
    const removed = await api(product(`/${id}/images/${red.id}`), { method: 'DELETE', cookie: admin.cookie });
    assert.equal(removed.status, 409);
    assert.equal(removed.body.error.code, 'PRODUCT_PHOTOS_REQUIRED');
    assert.equal((await api(product(`/${id}/images/${red.id}`), { method: 'PATCH', cookie: admin.cookie, body: { color: 'Black' } })).status, 409);
    // A general photo covers every colour, so then the Red one may go
    await prisma.productImage.create({ data: { productId: id, publicUrl: 'https://example.com/all.png', sortOrder: 2, color: null } });
    assert.equal((await api(product(`/${id}/images/${red.id}`), { method: 'DELETE', cookie: admin.cookie })).status, 204);
    assert.equal(await prisma.productImage.count({ where: { productId: id } }), 2);
    assert.ok(black.id);

    // A product that is already live is left alone by bulk Make live
    bulk = await bulkLive();
    assert.deepEqual(bulk.body.data.skipped, []);
    await api(product(`/${id}`), { method: 'DELETE', cookie: admin.cookie });
  });

  await context.test('orders and payment verification', async () => {
    const confirmedOrder = await seedOrder('CONFIRM');
    assert.equal((await api('/api/v1/admin/orders', { cookie: admin.cookie })).status, 200);
    assert.equal((await api('/api/v1/admin/orders/pending-payments', { cookie: admin.cookie })).body.pagination.total, 1);
    assert.equal((await api(`/api/v1/admin/orders/${confirmedOrder.id}`, { cookie: admin.cookie })).status, 200);
    assert.equal(
      (await api(`/api/v1/admin/orders/${confirmedOrder.id}/status`, { method: 'PATCH', cookie: admin.cookie, body: { status: 'shipped' } })).status,
      409,
    );
    assert.equal(
      (await api(`/api/v1/admin/orders/${confirmedOrder.id}/verify-payment`, { method: 'PATCH', cookie: admin.cookie, body: { action: 'confirm' } })).status,
      200,
    );
    assert.equal(
      (await api(`/api/v1/admin/orders/${confirmedOrder.id}/verify-payment`, { method: 'PATCH', cookie: admin.cookie, body: { action: 'confirm' } })).status,
      409,
    );

    const rejectedOrder = await seedOrder('REJECT');
    assert.equal(
      (await api(`/api/v1/admin/orders/${rejectedOrder.id}/verify-payment`, { method: 'PATCH', cookie: admin.cookie, body: { action: 'reject' } })).body.data.paymentStatus,
      'failed',
    );

    const concurrentOrder = await seedOrder('CONCURRENT');
    const results = await Promise.all([
      api(`/api/v1/admin/orders/${concurrentOrder.id}/verify-payment`, { method: 'PATCH', cookie: admin.cookie, body: { action: 'confirm' } }),
      api(`/api/v1/admin/orders/${concurrentOrder.id}/verify-payment`, { method: 'PATCH', cookie: admin.cookie, body: { action: 'confirm' } }),
    ]);
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
  });

  await context.test('read-only POS sales and dashboards', async () => {
    const sale = await prisma.posSale.create({
      data: {
        saleNumber: 'POS-TEST-1',
        staffId: cashier.id,
        cashierName: 'cashier Test',
        subtotal: new Prisma.Decimal('50.00'),
        total: new Prisma.Decimal('50.00'),
        paymentMethod: 'cash',
        items: {
          create: {
            variantId,
            productName: 'Updated Shirt',
            variantSku: 'SHIRT-M-BLK',
            variantSize: 'M',
            variantColor: 'Charcoal',
            qty: 1,
            price: new Prisma.Decimal('50.00'),
          },
        },
      },
    });
    assert.equal((await api('/api/v1/admin/pos-sales?saleNumber=POS-TEST', { cookie: admin.cookie })).body.pagination.total, 1);
    assert.equal((await api(`/api/v1/admin/pos-sales/${sale.id}`, { cookie: admin.cookie })).status, 200);
    assert.equal((await api('/api/v1/admin/pos-sales', { method: 'POST', cookie: admin.cookie, body: {} })).status, 404);

    const dashboard = await api('/api/v1/admin/dashboards/sales?range=today', { cookie: admin.cookie });
    assert.equal(dashboard.status, 200);
    assert.equal(dashboard.body.posSales, 50);
    assert.equal(dashboard.body.totalSales, dashboard.body.webSales + dashboard.body.posSales);
    assert.equal((await api('/api/v1/admin/dashboards/sales?range=today&date=2026-08-17', { cookie: admin.cookie })).status, 400);
    assert.equal((await api('/api/v1/admin/dashboards/low-stock?threshold=10', { cookie: admin.cookie })).status, 200);
  });

  await context.test('product deletion archives the record', async () => {
    const archived = await api(`/api/v1/admin/products/${productId}`, { method: 'DELETE', cookie: admin.cookie });
    assert.equal(archived.status, 200);
    assert.equal(archived.body.data.status, ProductStatus.archived);
  });
});
