import assert from 'node:assert/strict';
import test from 'node:test';
import { Prisma } from '@prisma/client';

process.env.SERVER_URL ??= 'http://localhost:3000';
process.env.CORS_ORIGINS ??= 'http://localhost:5173';
process.env.DATABASE_URL ??= 'postgresql://user:pass@localhost:5432/rogueon';
process.env.BETTER_AUTH_SECRET ??= 'x'.repeat(40);
process.env.STORE_NAME ??= 'ROGUEON';
process.env.STORE_ADDRESS ??= 'Boudha, Kathmandu';

const ncm = await import('../../src/shared/shipping/ncm-client.js');
const outcome = (...statuses: string[]) => ncm.carrierOutcome(statuses.map((status) => ({ status, at: null })));

test('carrierOutcome reads real NCM histories', () => {
  const sent = ['Pickup Order Created', 'Sent for Pickup', 'Pickup Complete', 'Dispatched to ITAHARI', 'Arrived at ITAHARI', 'Sent for Delivery'];
  assert.equal(outcome(), 'in_transit');
  assert.equal(outcome(...sent), 'in_transit');
  assert.equal(outcome(...sent, 'Delivered'), 'delivered');
  // A failed attempt is retried, so it is not a return.
  assert.equal(outcome(...sent, 'Returned to Warehouse'), 'in_transit');
  assert.equal(outcome(...sent, 'Returned to Warehouse', 'Sent for Delivery', 'Delivered'), 'delivered');
  // A return also ends in "Delivered": delivered back to the store.
  const back = [...sent, 'Returned to Warehouse', 'Dispatched to RETURN CHABAHIL', 'Arrived at RETURN CHABAHIL', 'Sent to Vendor'];
  assert.equal(outcome(...back), 'returning');
  assert.equal(outcome(...back, 'Returned to Warehouse', 'Sent to Vendor', 'Delivered'), 'returned');
  // Redirected to another customer after a return had started.
  assert.equal(outcome(...back, 'Sent for Delivery', 'Delivered'), 'delivered');
  assert.equal(outcome('Pickup Order Created', 'Cancelled'), 'cancelled');
  assert.equal(outcome(...sent, 'Undelivered'), 'in_transit');
});

test('orderCancelled reads the order details, not the payment', () => {
  assert.equal(ncm.orderCancelled({ orderid: 134, last_delivery_status: 'Cancelled', payment_status: 'Pending' }), true);
  assert.equal(ncm.orderCancelled([{ orderid: 134, status: 'CANCELLED' }]), true);
  assert.equal(ncm.orderCancelled({ orderid: 134, last_delivery_status: 'Delivered', payment_status: 'Cancelled' }), false);
  assert.equal(ncm.orderCancelled(null), false);
});

test('parseStatusHistory returns the oldest first and keeps ties in order', () => {
  const rows = ncm.parseStatusHistory([
    { orderid: 1, status: 'Sent to Vendor', added_time: '2026-09-25T19:14:00+05:45' },
    { orderid: 1, status: 'Returned to Warehouse', added_time: '2026-09-25T19:14:00+05:45' },
    { orderid: 1, status: 'Pickup Order Created', added_time: '2026-09-10T14:19:00.960365+05:45' },
    { orderid: 1 },
    null,
  ]);
  assert.deepEqual(rows.map((row) => row.status), ['Pickup Order Created', 'Returned to Warehouse', 'Sent to Vendor']);
  assert.deepEqual(ncm.parseStatusHistory({ detail: 'Not found.' }), []);
});

test('rejectionReason and localPhone handle NCM formats', () => {
  assert.equal(ncm.rejectionReason({ Error: { phone: 'Invalid Phone Number', branch: 'Invalid Branch' } }), 'Invalid Phone Number, Invalid Branch');
  assert.equal(ncm.rejectionReason({ detail: 'Invalid token.' }), 'Invalid token.');
  assert.equal(ncm.rejectionReason(null), null);
  assert.equal(ncm.localPhone('+977 984-7023226'), '9847023226');
  assert.equal(ncm.localPhone('00977 9847023226'), '9847023226');
  assert.equal(ncm.localPhone('9770123456'), '9770123456');
  assert.equal(ncm.vendorReference('WEB-20261215-86CC97D9F1'), '86CC97D9F1');
  assert.equal(ncm.rupees(new Prisma.Decimal('5100')), '5100');
  assert.equal(ncm.rupees(new Prisma.Decimal('5100.5')), '5100.50');
});
