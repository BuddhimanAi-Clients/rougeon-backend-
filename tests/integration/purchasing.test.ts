import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';
import { ProductStatus, UserRole } from '@prisma/client';
import { app } from '../../src/app.js';
import { prisma } from '../../src/configs/database.config.js';

let server: Server;
let baseUrl: string;
let adminCookie: string;
let medium: string;
let large: string;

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
const ok = async (path: string, options: { method?: string; body?: unknown } = {}, status = 200) => {
  const result = await api(path, options);
  assert.equal(result.status, status, `${path}: ${JSON.stringify(result.body)}`);
  return result.body?.data;
};
const stock = async (id: string) => (await prisma.productVariant.findUniqueOrThrow({ where: { id } })).stockQty;
const line = (order: any, variantId: string) => order.items.find((item: any) => item.variantId === variantId);

async function truncate() {
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "supplier_payments", "supplier_return_items", "supplier_returns", "goods_receipt_items", "goods_receipts", "purchase_order_items", "purchase_orders", "suppliers", "inventory_logs", "product_variants", "products", "categories", "sessions", "accounts", "verifications", "users" RESTART IDENTITY CASCADE');
}

before(async () => {
  await truncate();
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => { resolve(); }); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server has no TCP address');
  baseUrl = `http://127.0.0.1:${address.port}`;
  const credentials = { email: 'buyer@example.com', password: 'StrongPassword123!' };
  const signup = await api('/auth/sign-up/email', { method: 'POST', body: { name: 'Buyer', ...credentials }, cookie: null });
  await prisma.user.update({ where: { id: signup.body.user.id }, data: { role: UserRole.admin, emailVerified: true } });
  adminCookie = (await api('/auth/sign-in/email', { method: 'POST', body: credentials, cookie: null })).cookie!;
  const category = await prisma.category.create({ data: { name: 'Hoodies', slug: 'hoodies' } });
  const product = await prisma.product.create({
    data: {
      categoryId: category.id, name: 'Core Hoodie', slug: 'core-hoodie', description: 'Hoodie', images: [], status: ProductStatus.active,
      variants: { create: [{ sku: 'HOOD-BLK-M', size: 'M', color: 'Black', price: '4999.00', stockQty: 5 }, { sku: 'HOOD-BLK-L', size: 'L', color: 'Black', price: '4999.00', stockQty: 0 }] },
    },
    include: { variants: true },
  });
  medium = product.variants.find((variant) => variant.size === 'M')!.id;
  large = product.variants.find((variant) => variant.size === 'L')!.id;
});

after(async () => {
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  await truncate();
  await prisma.$disconnect();
});

test('only administrators reach purchasing, and bad input is refused', async () => {
  assert.equal((await api('/admin/purchasing/overview', { cookie: null })).status, 401);
  assert.equal((await api('/admin/purchasing/suppliers', { method: 'POST', body: { name: '' } })).status, 400);
  const supplier = await ok('/admin/purchasing/suppliers', { method: 'POST', body: { name: 'Bad Input Mills' } }, 201);
  const body = { supplierId: supplier.id, orderDate: '2026-12-01', items: [{ variantId: medium, orderedQty: 1, unitCost: 10 }] };
  assert.equal((await api('/admin/purchasing/orders', { method: 'POST', body: { ...body, items: [] } })).status, 400);
  assert.equal((await api('/admin/purchasing/orders', { method: 'POST', body: { ...body, expectedDate: '2026-11-01' } })).status, 400);
  assert.equal((await api('/admin/purchasing/orders', { method: 'POST', body: { ...body, items: [body.items[0], body.items[0]] } })).status, 400);
  assert.equal((await api('/admin/purchasing/orders', { method: 'POST', body: { ...body, items: [{ variantId: 'missing', orderedQty: 1, unitCost: 1 }] } })).status, 422);
  await ok(`/admin/purchasing/suppliers/${supplier.id}`, { method: 'DELETE' }, 204);
});

test('a factory order goes from draft to delivered, with rejects, returns, payments and corrections', async () => {
  const supplier = await ok('/admin/purchasing/suppliers', { method: 'POST', body: { name: 'Everest Garments', phone: '9800000000' } }, 201);
  let order = await ok('/admin/purchasing/orders', { method: 'POST', body: {
    supplierId: supplier.id, orderDate: '2026-12-01', expectedDate: '2026-12-10', freightCost: '800',
    items: [{ variantId: medium, orderedQty: 50, unitCost: '500' }, { variantId: large, orderedQty: 30, unitCost: '500' }],
  } }, 201);
  assert.equal(order.poNumber, 'PO-0001');
  assert.equal(order.status, 'draft');
  assert.equal(order.totals.orderValue, '40800.00');
  assert.equal(line(order, medium).landedUnitCost, '510.00');

  // Nothing is received until the order is placed.
  const receive = (lines: unknown[], extra: Record<string, unknown> = {}) => api(`/admin/purchasing/orders/${order.id}/receipts`, { method: 'POST', body: { lines, ...extra } });
  assert.equal((await receive([{ purchaseOrderItemId: line(order, medium).id, acceptedQty: 1 }])).status, 422);
  order = await ok(`/admin/purchasing/orders/${order.id}/place`, { method: 'POST' });
  assert.equal(order.status, 'ordered');

  // First delivery: 40 good and 5 faulty mediums, all 30 larges.
  const first = await receive([
    { purchaseOrderItemId: line(order, medium).id, acceptedQty: 40, rejectedQty: 5, rejectReason: 'Stitching' },
    { purchaseOrderItemId: line(order, large).id, acceptedQty: 30 },
  ], { deliveryReference: 'CH-101' });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  order = first.body.data;
  assert.equal(order.status, 'partially_received');
  assert.equal(await stock(medium), 45);
  assert.equal(await stock(large), 30);
  assert.equal(line(order, medium).outstandingQty, 10);
  assert.equal(line(order, medium).heldRejectedQty, 5);
  const firstReceipt = order.receipts[0];
  assert.equal(firstReceipt.receiptNumber, 'GRN-0001');
  assert.equal(await prisma.inventoryLog.count({ where: { referenceId: firstReceipt.id, reason: 'purchase_receipt' } }), 2);

  // A typo far above what is owed needs confirming.
  const typo = await receive([{ purchaseOrderItemId: line(order, medium).id, acceptedQty: 100 }]);
  assert.equal(typo.status, 422);
  assert.equal(typo.body.error.code, 'OVER_RECEIPT');

  // The replacements arrive: the order is complete.
  order = (await receive([{ purchaseOrderItemId: line(order, medium).id, acceptedQty: 10 }])).body.data;
  assert.equal(order.status, 'received');
  assert.equal(await stock(medium), 55);
  const secondReceipt = order.receipts.find((receipt: any) => receipt.id !== firstReceipt.id);

  // The 5 faulty units go back; no more than that.
  const tooMany = await api('/admin/purchasing/returns', { method: 'POST', body: { supplierId: supplier.id, purchaseOrderId: order.id, source: 'rejected', reason: 'defective', lines: [{ purchaseOrderItemId: line(order, medium).id, qty: 6 }] } });
  assert.equal(tooMany.status, 422);
  const rejectedBack = await ok('/admin/purchasing/returns', { method: 'POST', body: { supplierId: supplier.id, purchaseOrderId: order.id, source: 'rejected', reason: 'defective', lines: [{ purchaseOrderItemId: line(order, medium).id, qty: 5 }] } }, 201);
  assert.equal(rejectedBack.returnNumber, 'RTV-0001');
  assert.equal(await stock(medium), 55);

  // A defect found on the shelf later comes out of stock and is owed again.
  const shelf = await ok('/admin/purchasing/returns', { method: 'POST', body: { supplierId: supplier.id, purchaseOrderId: order.id, source: 'stock', reason: 'defective', lines: [{ purchaseOrderItemId: line(order, medium).id, qty: 3 }] } }, 201);
  assert.equal(await stock(medium), 52);
  order = await ok(`/admin/purchasing/orders/${order.id}`);
  assert.equal(order.status, 'partially_received');
  assert.equal(line(order, medium).outstandingQty, 3);
  // The factory gives credit instead of new units, so nothing more is owed.
  await ok(`/admin/purchasing/returns/${shelf.id}/resolution`, { method: 'PATCH', body: { resolution: 'credit', resolutionNote: 'Credit note CN-9' } });
  order = await ok(`/admin/purchasing/orders/${order.id}`);
  assert.equal(order.status, 'received');
  assert.equal(order.totals.billed, '39300.00');
  // A resolved return must go back to pending before it can be cancelled.
  assert.equal((await api(`/admin/purchasing/returns/${shelf.id}/cancel`, { method: 'POST' })).status, 409);

  // Payments: an advance, then the supplier's balance.
  await ok('/admin/purchasing/payments', { method: 'POST', body: { supplierId: supplier.id, purchaseOrderId: order.id, amount: '10000', method: 'bank_transfer', paidAt: '2026-12-02', reference: 'TXN1' } }, 201);
  order = await ok(`/admin/purchasing/orders/${order.id}`);
  assert.equal(order.balance, '29300.00');
  const suppliers = await ok('/admin/purchasing/suppliers');
  assert.equal(suppliers.find((row: any) => row.id === supplier.id).balance, '29300.00');

  // A delivery entered by mistake comes back out of stock; one whose rejects were returned cannot.
  assert.equal((await api(`/admin/purchasing/receipts/${firstReceipt.id}/void`, { method: 'POST', body: { reason: 'Typo' } })).status, 409);
  order = await ok(`/admin/purchasing/receipts/${secondReceipt.id}/void`, { method: 'POST', body: { reason: 'Entered twice' } });
  assert.equal(await stock(medium), 42);
  assert.equal(order.status, 'partially_received');
  assert.equal((await api(`/admin/purchasing/receipts/${secondReceipt.id}/void`, { method: 'POST', body: { reason: 'Again' } })).status, 409);

  // The factory will not send the rest: close short, then reopen.
  order = await ok(`/admin/purchasing/orders/${order.id}/close`, { method: 'POST', body: { reason: 'Factory out of fabric' } });
  assert.equal(order.status, 'closed');
  assert.equal((await receive([{ purchaseOrderItemId: line(order, medium).id, acceptedQty: 1 }])).status, 409);
  assert.equal((await api(`/admin/purchasing/orders/${order.id}`, { method: 'PUT', body: { supplierId: supplier.id, orderDate: '2026-12-01', items: [] } })).status, 400);
  order = await ok(`/admin/purchasing/orders/${order.id}/reopen`, { method: 'POST' });
  assert.equal(order.status, 'partially_received');
  assert.equal((await api(`/admin/purchasing/orders/${order.id}/cancel`, { method: 'POST' })).status, 409);

  // A line with deliveries cannot be removed from the order.
  const removeLine = await api(`/admin/purchasing/orders/${order.id}`, { method: 'PUT', body: { supplierId: supplier.id, orderDate: '2026-12-01', items: [{ variantId: large, orderedQty: 30, unitCost: '500' }] } });
  assert.equal(removeLine.status, 409);

  // The supplier and variants with history cannot be deleted.
  assert.equal((await api(`/admin/purchasing/suppliers/${supplier.id}`, { method: 'DELETE' })).status, 409);
  const removed = await api(`/admin/variants/${large}`, { method: 'DELETE' });
  assert.ok([200, 204].includes(removed.status), JSON.stringify(removed.body));
  assert.ok((await prisma.productVariant.findUnique({ where: { id: large } }))?.archivedAt);
  await prisma.productVariant.update({ where: { id: large }, data: { archivedAt: null } });

  const overview = await ok('/admin/purchasing/overview');
  assert.equal(overview.openOrders, 1);
  assert.equal(overview.unitsOnOrder, 10);
  assert.equal(overview.owedToSuppliers, '24300.00');
  assert.equal(overview.rejectedAwaitingReturn, 0);
  assert.equal(overview.suppliers[0].faultyUnits, 8);
});

test('drafts can be deleted, untouched orders cancelled, and returns without an order reduce stock', async () => {
  const supplier = await ok('/admin/purchasing/suppliers', { method: 'POST', body: { name: 'Thamel Prints' } }, 201);
  const body = { supplierId: supplier.id, orderDate: '2026-12-05', items: [{ variantId: medium, orderedQty: 5, unitCost: '300' }] };
  const draft = await ok('/admin/purchasing/orders', { method: 'POST', body }, 201);
  await ok(`/admin/purchasing/orders/${draft.id}`, { method: 'DELETE' }, 204);
  const placed = await ok('/admin/purchasing/orders', { method: 'POST', body: { ...body, place: true } }, 201);
  assert.equal(placed.status, 'ordered');
  assert.equal((await api(`/admin/purchasing/orders/${placed.id}`, { method: 'DELETE' })).status, 409);
  assert.equal((await ok(`/admin/purchasing/orders/${placed.id}/cancel`, { method: 'POST' })).status, 'cancelled');

  const before = await stock(medium);
  const loose = await ok('/admin/purchasing/returns', { method: 'POST', body: { supplierId: supplier.id, source: 'stock', reason: 'damaged_in_transit', lines: [{ variantId: medium, qty: 2, unitCost: '300' }] } }, 201);
  assert.equal(await stock(medium), before - 2);
  assert.equal((await api('/admin/purchasing/returns', { method: 'POST', body: { supplierId: supplier.id, source: 'stock', reason: 'other', lines: [{ variantId: medium, qty: 10_000 }] } })).status, 409);
  await ok(`/admin/purchasing/returns/${loose.id}/cancel`, { method: 'POST' });
  assert.equal(await stock(medium), before);

  const catalog = await ok('/admin/purchasing/catalog?search=hood');
  assert.equal(catalog[0].variants.find((variant: any) => variant.id === medium).lastUnitCost, '500.00');
});

test('the unit cost can be left out and added later', async () => {
  const supplier = await ok('/admin/purchasing/suppliers', { method: 'POST', body: { name: 'Quiet Price Mills' } }, 201);
  const supplierRow = async () => (await ok('/admin/purchasing/suppliers')).find((row: any) => row.id === supplier.id);
  const body = { supplierId: supplier.id, orderDate: '2026-12-20' };
  assert.equal((await api('/admin/purchasing/orders', { method: 'POST', body: { ...body, items: [{ variantId: medium, orderedQty: 4, unitCost: -1 }] } })).status, 400);
  let order = await ok('/admin/purchasing/orders', { method: 'POST', body: { ...body, place: true, items: [{ variantId: medium, orderedQty: 4 }, { variantId: large, orderedQty: 1, unitCost: 0 }] } }, 201);
  assert.equal(line(order, medium).unitCost, null);
  assert.equal(line(order, large).unitCost, '0.00', 'free is not the same as unknown');
  assert.equal(order.totals.unpricedQty, 4);

  // Goods still go into stock, and an advance is not shown as money the supplier owes.
  const before = await stock(medium);
  order = await ok(`/admin/purchasing/orders/${order.id}/receipts`, { method: 'POST', body: { lines: [{ purchaseOrderItemId: line(order, medium).id, acceptedQty: 4 }] } }, 201);
  assert.equal(await stock(medium), before + 4);
  assert.equal(order.costMissing, true);
  const credit = (await ok('/admin/purchasing/overview')).creditWithSuppliers;
  await ok('/admin/purchasing/payments', { method: 'POST', body: { supplierId: supplier.id, purchaseOrderId: order.id, amount: 1000, method: 'cash', paidAt: '2026-12-20' } }, 201);
  const overview = await ok('/admin/purchasing/overview');
  assert.equal(overview.creditWithSuppliers, credit);
  assert.equal(overview.costMissing, true);
  assert.equal((await supplierRow()).costMissing, true);

  // The picker keeps suggesting the last cost that was really entered.
  const catalog = await ok('/admin/purchasing/catalog?search=hood');
  assert.equal(catalog[0].variants.find((variant: any) => variant.id === medium).lastUnitCost, '500.00');

  const sentBack = await ok('/admin/purchasing/returns', { method: 'POST', body: { supplierId: supplier.id, purchaseOrderId: order.id, source: 'stock', reason: 'defective', lines: [{ purchaseOrderItemId: line(order, medium).id, qty: 1 }] } }, 201);
  assert.equal(sentBack.value, null);

  // Adding the cost later settles every figure.
  order = await ok(`/admin/purchasing/orders/${order.id}`, { method: 'PUT', body: { ...body, items: [{ variantId: medium, orderedQty: 4, unitCost: '600' }, { variantId: large, orderedQty: 1, unitCost: 0 }] } });
  assert.equal(order.costMissing, false);
  assert.equal(order.balance, '1400.00');
  assert.equal(order.returns[0].value, '600.00');
  assert.equal((await supplierRow()).costMissing, false);
});
