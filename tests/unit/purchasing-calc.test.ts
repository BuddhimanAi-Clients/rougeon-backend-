import assert from 'node:assert/strict';
import test from 'node:test';
import { derivedStatus, documentNumber, itemFigures, orderFigures, type ItemFacts, type OrderFacts } from '../../src/admin/purchasing/purchasing.calc.js';

const item = (fields: Partial<ItemFacts> = {}): ItemFacts => ({ id: 'i1', orderedQty: 100, unitCost: '500.00', receipts: [], returns: [], ...fields });
const order = (items: ItemFacts[], fields: Partial<OrderFacts> = {}): OrderFacts => ({ status: 'ordered', freightCost: '0', dutyCost: '0', otherCost: '0', items, ...fields });
const delivery = (acceptedQty: number, rejectedQty = 0, voided = false) => ({ acceptedQty, rejectedQty, voided });

test('a partial delivery leaves the rest owed, and rejected units are owed again', () => {
  const figures = itemFigures(item({ receipts: [delivery(60, 10)] }));
  assert.equal(figures.acceptedQty, 60);
  assert.equal(figures.heldRejectedQty, 10);
  assert.equal(figures.outstandingQty, 40);
  assert.equal(figures.billedPaisa, 60 * 50_000);
});

test('a voided delivery counts for nothing', () => {
  const figures = itemFigures(item({ receipts: [delivery(100, 0, true), delivery(30)] }));
  assert.equal(figures.acceptedQty, 30);
  assert.equal(figures.outstandingQty, 70);
});

test('defects returned from stock are owed again until credited or written off', () => {
  const back = (resolution: 'pending' | 'replacement' | 'credit' | 'written_off') => itemFigures(item({
    receipts: [delivery(100)],
    returns: [{ qty: 5, source: 'stock', resolution, cancelled: false }],
  }));
  assert.equal(back('pending').outstandingQty, 5);
  assert.equal(back('replacement').outstandingQty, 5);
  assert.equal(back('replacement').billedPaisa, 95 * 50_000);
  assert.equal(back('credit').outstandingQty, 0);
  assert.equal(back('credit').billedPaisa, 95 * 50_000);
  assert.equal(back('written_off').outstandingQty, 0);
  assert.equal(back('written_off').billedPaisa, 100 * 50_000);
});

test('sending rejected units back empties the held pile without changing the bill', () => {
  const figures = itemFigures(item({ receipts: [delivery(90, 10)], returns: [{ qty: 10, source: 'rejected', resolution: 'credit', cancelled: false }] }));
  assert.equal(figures.heldRejectedQty, 0);
  assert.equal(figures.billedPaisa, 90 * 50_000);
});

test('an over-delivery is reported, never negative outstanding', () => {
  const figures = itemFigures(item({ receipts: [delivery(110)] }));
  assert.equal(figures.outstandingQty, 0);
  assert.equal(figures.overQty, 10);
});

test('extra costs are spread by value and billed only once goods arrive', () => {
  const lines = [item({ id: 'a', orderedQty: 10, unitCost: '100.00' }), item({ id: 'b', orderedQty: 10, unitCost: '300.00' })];
  const before = orderFigures(order(lines, { freightCost: '400.00' }));
  assert.equal(before.totals.billed, '0.00');
  assert.equal(before.totals.orderValue, '4400.00');
  assert.deepEqual(before.items.map((line) => line.landedUnitCost), ['110.00', '330.00']);
  lines[0]!.receipts = [delivery(10)];
  assert.equal(orderFigures(order(lines, { freightCost: '400.00' })).totals.billed, '1400.00');
  assert.equal(orderFigures(order(lines, { status: 'cancelled', freightCost: '400.00' })).totals.billed, '0.00');
});

test('status follows deliveries, but drafts, closed and cancelled orders keep theirs', () => {
  assert.equal(derivedStatus(order([item()])), 'ordered');
  assert.equal(derivedStatus(order([item({ receipts: [delivery(40)] })])), 'partially_received');
  assert.equal(derivedStatus(order([item({ receipts: [delivery(100)] })])), 'received');
  assert.equal(derivedStatus(order([item({ receipts: [delivery(90, 10)] })])), 'partially_received');
  assert.equal(derivedStatus(order([item({ receipts: [delivery(100)] })], { status: 'closed' })), 'closed');
  assert.equal(derivedStatus(order([item()], { status: 'draft' })), 'draft');
});

test('document numbers are zero padded', () => {
  assert.equal(documentNumber('PO', 7), 'PO-0007');
  assert.equal(documentNumber('GRN', 12345), 'GRN-12345');
});

test('a line with no cost is left out of the money and flagged, never treated as free', () => {
  const lines = [item({ id: 'a', orderedQty: 10, unitCost: null }), item({ id: 'b', orderedQty: 30, unitCost: '300.00' })];
  const before = orderFigures(order(lines, { freightCost: '400.00' }));
  assert.equal(before.totals.unpricedQty, 10);
  assert.equal(before.totals.goodsValue, '9000.00');
  assert.equal(before.costMissing, false);
  // Freight is shared by unit, so the priced line does not carry the other line's share.
  assert.deepEqual(before.items.map((line) => line.landedUnitCost), [null, '310.00']);
  lines[0]!.receipts = [delivery(10)];
  assert.equal(orderFigures(order(lines)).costMissing, true);
  assert.equal(orderFigures(order(lines, { status: 'cancelled' })).costMissing, false);
});
