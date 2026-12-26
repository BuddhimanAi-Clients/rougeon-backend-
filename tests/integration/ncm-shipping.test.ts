import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, beforeEach, mock, test } from 'node:test';
import { OrderPaymentStatus, OrderStatus, ProductStatus, WebPaymentMethod } from '@prisma/client';
import { app } from '../../src/app.js';
import { prisma } from '../../src/configs/database.config.js';
import { refundCodOrder } from '../../src/admin/orders/orders-admin.service.js';
import { bookNcmShipment, linkNcmShipment, refreshNcmShipment, releaseNcmShipment, syncShipmentsInTransit } from '../../src/shared/shipping/shipping.service.js';

const SECRET = process.env.NCM_WEBHOOK_SECRET!;
const realFetch = globalThis.fetch;
const DELIVERED = ['Pickup Order Created', 'Arrived at ITAHARI', 'Sent for Delivery', 'Delivered'];
const RETURNED = ['Pickup Order Created', 'Sent for Delivery', 'Returned to Warehouse', 'Arrived at RETURN CHABAHIL', 'Sent to Vendor', 'Delivered'];
let server: Server;
let baseUrl: string;
let sequence = 0;
let createAnswer: () => Response | Promise<Response>;
let history: string[] | null;
let details: () => Response;
let bookings: Array<Record<string, unknown>>;

async function clean() {
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "email_outbox", "payments", "order_items", "orders", "inventory_logs", "product_variants", "products", "categories" RESTART IDENTITY CASCADE');
}

before(async () => {
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== 'ncm.test') return realFetch(input, init);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Token test-token');
    if (url.pathname === '/api/v1/order/create') {
      bookings.push(JSON.parse(String(init?.body)));
      return createAnswer();
    }
    if (url.pathname === '/api/v1/order') return details();
    if (!history) return Response.json({ detail: 'Server Error' }, { status: 500 });
    const rows = history.map((status, index) => ({ status, added_time: new Date(Date.UTC(2026, 8, 10, index)).toISOString() }));
    return Response.json(rows.reverse());
  });
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => { resolve(); }); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server has no TCP address');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(async () => {
  await clean();
  bookings = [];
  history = ['Pickup Order Created'];
  details = () => Response.json({ last_delivery_status: 'Pickup Order Created', payment_status: 'Pending' });
  createAnswer = () => Response.json({ Message: 'Order Successfully Created', orderid: 7000 + sequence });
});

after(async () => {
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  mock.restoreAll();
  await clean();
  await prisma.$disconnect();
});

async function packedOrder() {
  sequence += 1;
  const category = await prisma.category.create({ data: { name: `NCM ${sequence}`, slug: `ncm-${sequence}` } });
  const product = await prisma.product.create({
    data: { categoryId: category.id, name: 'Tee', slug: `ncm-tee-${sequence}`, description: 'Tee', images: [], status: ProductStatus.active, variants: { create: [{ sku: `NCM-${sequence}`, size: 'M', color: 'Black', price: '1000.00', stockQty: 3 }] } },
    include: { variants: true },
  });
  const variant = product.variants[0]!;
  const order = await prisma.order.create({
    data: {
      orderNumber: `WEB-NCM-${sequence}`, status: OrderStatus.packed, paymentStatus: OrderPaymentStatus.paid, paymentMethod: WebPaymentMethod.cod,
      subtotal: '2000.00', shippingFee: '185.00', total: '2185.00', advancePaymentAmount: '385.00', codCollectionAmount: '1800.00',
      shippingBranch: 'ITAHARI', guestSessionId: `ncm-${sequence}`, guestName: 'Test Buyer', guestEmail: 'buyer@example.com', guestPhone: '+977 9847023226', guestFullAddress: 'Main Road\nItahari-3', guestCity: 'Sunsari',
      items: { create: [{ variantId: variant.id, productName: 'Tee', variantSku: variant.sku, variantSize: 'M', variantColor: 'Black', qty: 2, price: '1000.00' }] },
    },
  });
  return { id: order.id, variantId: variant.id };
}

const stateOf = async (id: string) => prisma.order.findUniqueOrThrow({ where: { id }, include: { shipment: { include: { events: true } } } });
const stockOf = async (variantId: string) => (await prisma.productVariant.findUniqueOrThrow({ where: { id: variantId } })).stockQty;
const webhook = (body: unknown, secret = SECRET) => realFetch(`${baseUrl}/api/v1/integrations/ncm/webhook/${secret}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('booking sends the order to NCM and marks it shipped once', async () => {
  const { id } = await packedOrder();
  await bookNcmShipment(id, { weightGrams: 500 });
  assert.deepEqual(bookings[0], {
    name: 'Test Buyer', phone: '9847023226', address: 'Main Road Itahari-3', fbranch: 'CHABAHIL', branch: 'ITAHARI',
    package: `ROGUEON WEB-NCM-${sequence}`, vref_id: String(sequence), delivery_type: 'Door2Door', weight: 1, cod_charge: '1800',
  });
  const order = await stateOf(id);
  assert.equal(order.status, 'shipped');
  assert.equal(order.shipment?.carrierOrderId, String(7000 + sequence));
  await assert.rejects(bookNcmShipment(id, {}), { code: 'SHIPMENT_ALREADY_BOOKED' });
  assert.equal(bookings.length, 1);
});

test('an order marked shipped by hand can still be booked, a delivered one cannot', async () => {
  const { id } = await packedOrder();
  await prisma.order.update({ where: { id }, data: { status: OrderStatus.shipped } });
  await bookNcmShipment(id, {});
  assert.equal((await stateOf(id)).shipment?.bookingStatus, 'booked');
  const other = await packedOrder();
  await prisma.order.update({ where: { id: other.id }, data: { status: OrderStatus.delivered } });
  await assert.rejects(bookNcmShipment(other.id, {}), { code: 'ORDER_NOT_PACKED' });
});

test('two bookings at once create one parcel', async () => {
  const { id } = await packedOrder();
  const results = await Promise.allSettled([bookNcmShipment(id, {}), bookNcmShipment(id, {})]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(bookings.length, 1);
});

test('a rejected booking explains why and can be retried', async () => {
  const { id } = await packedOrder();
  createAnswer = () => Response.json({ Error: { branch: 'Invalid Branch' } }, { status: 400 });
  await assert.rejects(bookNcmShipment(id, {}), { code: 'NCM_BOOKING_FAILED', message: /Invalid Branch/ });
  assert.equal((await stateOf(id)).shipment?.bookingStatus, 'failed');
  createAnswer = () => Response.json({ orderid: 8001 });
  await bookNcmShipment(id, { destinationBranch: 'POKHARA' });
  const order = await stateOf(id);
  assert.equal(order.status, 'shipped');
  assert.equal(order.shipment?.destinationBranch, 'POKHARA');
  assert.equal(order.shipment?.bookingError, null);
});

test('an unanswered booking warns about a possible duplicate', async () => {
  const { id } = await packedOrder();
  createAnswer = () => Promise.reject(new Error('timeout'));
  await assert.rejects(bookNcmShipment(id, {}), { message: /before retrying/ });
  assert.equal((await stateOf(id)).status, 'packed');
});

test('a booking cut off by a restart can be retried, a running one cannot', async () => {
  const { id } = await packedOrder();
  await prisma.shipment.create({ data: { orderId: id, pickupBranch: 'CHABAHIL', destinationBranch: 'ITAHARI' } });
  await assert.rejects(bookNcmShipment(id, {}), { code: 'SHIPMENT_BOOKING_IN_PROGRESS' });
  await assert.rejects(refundCodOrder(id, { action: 'request' }), { code: 'SHIPMENT_BOOKING_IN_PROGRESS' });
  await prisma.$executeRaw`UPDATE "shipments" SET "updatedAt" = now() - interval '1 day' WHERE "orderId" = ${id}`;
  await bookNcmShipment(id, {});
  assert.equal((await stateOf(id)).status, 'shipped');
});

test('a failed delivery attempt does not cancel or restock', async () => {
  const { id, variantId } = await packedOrder();
  await bookNcmShipment(id, {});
  history = ['Sent for Delivery', 'Returned to Warehouse'];
  await refreshNcmShipment(id);
  assert.equal((await stateOf(id)).status, 'shipped');
  assert.equal(await stockOf(variantId), 3);
});

test('a delivered parcel closes the order and emails the customer once', async () => {
  const { id, variantId } = await packedOrder();
  await bookNcmShipment(id, {});
  history = DELIVERED;
  await refreshNcmShipment(id);
  await refreshNcmShipment(id);
  const order = await stateOf(id);
  assert.equal(order.status, 'delivered');
  assert.equal(order.shipment?.events.length, DELIVERED.length);
  assert.equal(await stockOf(variantId), 3);
  assert.equal(await prisma.emailOutbox.count(), 1);
  const [alert, ...others] = await prisma.adminNotification.findMany({ where: { orderId: id } });
  assert.equal(others.length, 0, 'one alert however often the parcel is checked');
  assert.equal(alert?.kind, 'parcel_delivered');
  assert.match(alert.title, /1,800 collected/);
});

test('a return restocks once, sends no delivery email and allows the COD refund', async () => {
  const { id, variantId } = await packedOrder();
  await bookNcmShipment(id, {});
  await assert.rejects(refundCodOrder(id, { action: 'request' }), { code: 'REFUND_NOT_ELIGIBLE' });
  history = RETURNED;
  await Promise.all([refreshNcmShipment(id), refreshNcmShipment(id)]);
  const order = await stateOf(id);
  assert.equal(order.status, 'cancelled');
  assert.equal(order.shipment?.carrierStatus, 'Returned to store');
  assert.equal(await stockOf(variantId), 5);
  assert.equal(await prisma.emailOutbox.count(), 0);
  assert.deepEqual((await prisma.adminNotification.findMany({ where: { orderId: id } })).map((row) => row.kind), ['parcel_returned']);
  await refundCodOrder(id, { action: 'request' });
  assert.equal(await stockOf(variantId), 5);
  assert.equal((await stateOf(id)).refundStatus, 'pending');
});

test('a parcel cancelled at NCM goes back to packed and can be booked again', async () => {
  const { id } = await packedOrder();
  await bookNcmShipment(id, {});
  history = ['Pickup Order Created', 'Cancelled'];
  await refreshNcmShipment(id);
  const order = await stateOf(id);
  assert.equal(order.status, 'packed');
  assert.match(order.shipment?.bookingError ?? '', /cancelled/);
  assert.deepEqual((await prisma.adminNotification.findMany({ where: { orderId: id } })).map((row) => row.kind), ['booking_cancelled']);
  createAnswer = () => Response.json({ orderid: 8002 });
  await bookNcmShipment(id, {});
  assert.equal((await stateOf(id)).shipment?.carrierOrderId, '8002');
});

test('a cancellation missing from the history is found on the order itself', async () => {
  const { id, variantId } = await packedOrder();
  await bookNcmShipment(id, {});
  details = () => Response.json({ detail: 'Server Error' }, { status: 500 });
  await refreshNcmShipment(id);
  assert.equal((await stateOf(id)).status, 'shipped');
  details = () => Response.json({ last_delivery_status: 'Cancelled', payment_status: 'Pending' });
  await syncShipmentsInTransit();
  const order = await stateOf(id);
  assert.equal(order.status, 'packed');
  assert.equal(order.shipment?.carrierStatus, 'Cancelled');
  assert.equal(order.shipment?.carrierOrderId, null);
  assert.equal(await stockOf(variantId), 3);
});

test('an admin can release a parcel that NCM cancelled without saying so', async () => {
  const { id } = await packedOrder();
  await assert.rejects(releaseNcmShipment(id), { code: 'SHIPMENT_NOT_BOOKED' });
  await bookNcmShipment(id, {});
  await releaseNcmShipment(id);
  assert.equal((await stateOf(id)).status, 'packed');
  await bookNcmShipment(id, {});
  history = DELIVERED;
  await refreshNcmShipment(id);
  await assert.rejects(releaseNcmShipment(id), { code: 'ORDER_NOT_SHIPPED' });
});

test('webhooks need the secret, ignore tests and trust NCM history over "Delivered"', async () => {
  const { id } = await packedOrder();
  await bookNcmShipment(id, {});
  const carrierOrderId = 7000 + sequence;
  assert.equal((await webhook({ order_id: '1', status: 'Delivered' }, 'wrong')).status, 401);
  assert.equal((await webhook({})).status, 400);
  assert.equal((await webhook({ event: 'order.status.changed', order_id: 'TEST-123456', status: 'In Transit', test: true })).status, 204);
  assert.equal((await webhook({ order_id: 'made-by-hand', status: 'Delivered', event: 'delivery_completed' })).status, 204);

  history = null;
  const payload = { order_ids: [carrierOrderId], status: 'Delivered', event: 'delivery_completed', timestamp: '2026-09-29T18:25:00Z' };
  assert.equal((await webhook(payload)).status, 204);
  assert.equal((await webhook(payload)).status, 204);
  assert.equal((await stateOf(id)).status, 'shipped');

  // The periodic check settles what the webhook could not.
  history = RETURNED;
  await syncShipmentsInTransit();
  assert.equal((await stateOf(id)).status, 'cancelled');
});

test('a webhook settles the order through NCM history', async () => {
  const { id } = await packedOrder();
  await bookNcmShipment(id, {});
  history = DELIVERED;
  assert.equal((await webhook({ order_id: String(7000 + sequence), status: 'Delivered', event: 'delivery_completed' })).status, 204);
  for (let attempt = 0; attempt < 50 && (await stateOf(id)).status !== 'delivered'; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await stateOf(id)).status, 'delivered');
});

const portalOrder = (cod = '1800.00') => () => Response.json({ orderid: 29675532, cod_charge: cod, delivery_charge: '185.00', last_delivery_status: 'Pickup Order Created', payment_status: 'Pending' });

test('a parcel booked by hand in the NCM portal is linked and tracked, without booking a second one', async () => {
  const { id } = await packedOrder();
  details = portalOrder();
  const { shipment, warning } = await linkNcmShipment(id, '29675532');
  assert.equal(warning, null);
  assert.equal(bookings.length, 0);
  const order = await stateOf(id);
  assert.equal(order.status, 'shipped');
  assert.deepEqual([order.shipment?.bookingStatus, order.shipment?.carrierOrderId, order.shipment?.linkedByHand, order.shipment?.collectionAmount.toFixed(0), order.shipment?.carrierCharge?.toFixed(0)], ['booked', '29675532', true, '1800', '185']);
  assert.equal(shipment?.carrierStatus, 'Pickup Order Created');
  await assert.rejects(linkNcmShipment(id, '29675532'), { code: 'SHIPMENT_ALREADY_BOOKED' });
  await assert.rejects(bookNcmShipment(id, {}), { code: 'SHIPMENT_ALREADY_BOOKED' });

  history = DELIVERED;
  await syncShipmentsInTransit();
  assert.equal((await stateOf(id)).status, 'delivered');
});

test('an order not yet marked packed can be linked, and one NCM already delivered settles at once', async () => {
  const { id } = await packedOrder();
  await prisma.order.update({ where: { id }, data: { status: OrderStatus.confirmed } });
  details = portalOrder();
  history = DELIVERED;
  await linkNcmShipment(id, '29675533');
  assert.equal((await stateOf(id)).status, 'delivered');
});

test('a mistyped or reused NCM order ID is refused and changes nothing', async () => {
  const first = await packedOrder();
  details = () => Response.json({ detail: 'Not found.' }, { status: 404 });
  await assert.rejects(linkNcmShipment(first.id, '123'), { code: 'NCM_ORDER_NOT_FOUND' });
  details = () => Response.json({ Error: 'Order not found' });
  await assert.rejects(linkNcmShipment(first.id, '124'), { code: 'NCM_ORDER_NOT_FOUND' });
  let order = await stateOf(first.id);
  assert.deepEqual([order.status, order.shipment], ['packed', null]);

  details = portalOrder();
  await linkNcmShipment(first.id, '29675534');
  const second = await packedOrder();
  await assert.rejects(linkNcmShipment(second.id, '29675534'), { code: 'NCM_ORDER_ALREADY_LINKED', message: /WEB-NCM-/ });
  order = await stateOf(second.id);
  assert.equal(order.status, 'packed');

  await prisma.order.update({ where: { id: second.id }, data: { status: OrderStatus.pending } });
  await assert.rejects(linkNcmShipment(second.id, '29675535'), { code: 'ORDER_NOT_READY' });
});

test('linking warns when NCM collects a different amount, and keeps what NCM will really collect', async () => {
  const { id } = await packedOrder();
  details = portalOrder('1500.00');
  const { warning } = await linkNcmShipment(id, '29675536');
  assert.match(warning ?? '', /Rs 1500 .*Rs 1800/);
  assert.equal((await stateOf(id)).shipment?.collectionAmount.toFixed(0), '1500');
});

test('a linked booking removed by an Admin can be booked from here again', async () => {
  const { id } = await packedOrder();
  details = portalOrder();
  await linkNcmShipment(id, '29675537');
  await releaseNcmShipment(id);
  assert.equal((await stateOf(id)).status, 'packed');
  await bookNcmShipment(id, {});
  const order = await stateOf(id);
  assert.deepEqual([order.shipment?.bookingStatus, order.shipment?.linkedByHand, bookings.length], ['booked', false, 1]);
});
