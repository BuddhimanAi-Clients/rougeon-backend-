import assert from 'node:assert/strict';
import test from 'node:test';
import { Prisma } from '@prisma/client';
import { computeMembershipDiscount } from '../../src/shared/membership/discount.js';
import { priceVariant, type ActiveSale } from '../../src/shared/promotions/sale-pricing.js';

const d = (value: string) => new Prisma.Decimal(value);
const sale = (fields: Partial<ActiveSale>): ActiveSale => ({
  id: 'sale', name: 'Sale', headline: null, percent: 10, scope: 'all', startsAt: new Date(0), endsAt: null,
  stackWithMembership: false, showCountdown: true, theme: 'classic', productIds: new Set(), categoryIds: new Set(), ...fields,
});
const variant = (price: string, id = 'p1', categoryId = 'c1') => ({ price: d(price), product: { id, categoryId } });

test('a sale price is rounded down to a whole rupee', () => {
  const result = priceVariant([sale({ percent: 15 })], variant('4999.00'));
  assert.equal(result.price.toFixed(2), '4249.00');
  assert.equal(result.originalPrice?.toFixed(2), '4999.00');
});

test('no sale, or a price that would round to nothing, keeps the normal price', () => {
  assert.deepEqual(priceVariant([], variant('500.00')).originalPrice, null);
  const tiny = priceVariant([sale({ percent: 50 })], variant('1.00'));
  assert.equal(tiny.price.toFixed(2), '1.00');
  assert.equal(tiny.sale, null);
});

test('scope decides which products are on sale', () => {
  const everything = [sale({ productIds: new Set(['left-out']) })];
  assert.ok(priceVariant(everything, variant('100.00')).sale);
  assert.equal(priceVariant(everything, variant('100.00', 'left-out')).sale, null);
  const category = [sale({ scope: 'categories', categoryIds: new Set(['c1']), productIds: new Set(['left-out']) })];
  assert.ok(priceVariant(category, variant('100.00')).sale);
  assert.equal(priceVariant(category, variant('100.00', 'left-out')).sale, null);
  assert.equal(priceVariant(category, variant('100.00', 'p1', 'c2')).sale, null);
  const picked = [sale({ scope: 'products', productIds: new Set(['p1']) })];
  assert.ok(priceVariant(picked, variant('100.00')).sale);
  assert.equal(priceVariant(picked, variant('100.00', 'p2')).sale, null);
});

test('overlapping sales never add up: the biggest one wins', () => {
  const result = priceVariant([sale({ percent: 10 }), sale({ id: 'big', percent: 30 })], variant('1000.00'));
  assert.equal(result.sale?.id, 'big');
  assert.equal(result.price.toFixed(2), '700.00');
});

test('a member gets the lower of the sale price and the tier price', () => {
  // Sale 10% off 1000. A 5% member already pays less than their tier price.
  const line = { price: d('900'), originalPrice: d('1000'), qty: 2, eligible: true };
  assert.equal(computeMembershipDiscount([line], d('5')).discount.toFixed(2), '0.00');
  // A 30% member still reaches 700 each, so 200 more comes off each item.
  const member = computeMembershipDiscount([line, { price: d('500'), qty: 1, eligible: true }], d('30'));
  assert.equal(member.subtotal.toFixed(2), '2300.00');
  assert.deepEqual(member.lineDiscounts.map((value) => value.toFixed(2)), ['400.00', '150.00']);
  assert.equal(member.discount.toFixed(2), '550.00');
  // Items excluded from membership stay at the sale price.
  assert.equal(computeMembershipDiscount([{ ...line, eligible: false }], d('30')).discount.toFixed(2), '0.00');
});
