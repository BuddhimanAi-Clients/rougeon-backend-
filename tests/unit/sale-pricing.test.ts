import assert from 'node:assert/strict';
import test from 'node:test';
import { Prisma } from '@prisma/client';
import { computeMembershipDiscount } from '../../src/shared/membership/discount.js';
import { memberAlternatives, priceVariant, resolveVariantPercents, type ActiveSale } from '../../src/shared/promotions/sale-pricing.js';

const d = (value: string) => new Prisma.Decimal(value);
const sale = (fields: Partial<ActiveSale>): ActiveSale => ({
  id: 'sale', name: 'Sale', headline: null, percent: 10, scope: 'all', startsAt: new Date(0), endsAt: null,
  stackWithMembership: false, showCountdown: true, theme: 'classic', productIds: new Set(), categoryIds: new Set(), variantIds: new Set(), skippedVariantIds: new Set(), ...fields,
});
const variant = (price: string, id = 'p1', categoryId = 'c1', variantId = `${id}-v`) => ({ id: variantId, price: d(price), product: { id, categoryId } });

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

test('a colour can have another discount than its product, or none', () => {
  // Blue follows the product at 10%, red is not on sale, green gets 40%.
  const entries = [
    sale({ scope: 'products', percent: 10, productIds: new Set(['p1']), skippedVariantIds: new Set(['red', 'green']) }),
    sale({ scope: 'products', percent: 40, variantIds: new Set(['green']) }),
  ];
  const price = (id: string) => priceVariant(entries, variant('1000.00', 'p1', 'c1', id)).price.toFixed(2);
  assert.deepEqual([price('blue'), price('red'), price('green')], ['900.00', '1000.00', '600.00']);
  // A store-wide offer still reaches the colour this one leaves out.
  assert.equal(priceVariant([...entries, sale({ percent: 5 })], variant('1000.00', 'p1', 'c1', 'red')).price.toFixed(2), '950.00');
});

test('a size added later follows its colour when the other sizes agree', () => {
  const sizes = ['S', 'M', 'L'].flatMap((size) => ['Red', 'blue', 'Green'].map((color) => ({ id: `${color}-${size}`, productId: 'p1', color })));
  const percents = resolveVariantPercents([
    { variantId: 'Red-S', percent: 0 }, { variantId: 'Red-M', percent: 0 },
    { variantId: 'Green-S', percent: 20 }, { variantId: 'Green-M', percent: 30 },
  ], sizes);
  assert.equal(percents.get('Red-L'), 0);
  assert.equal(percents.has('Green-L'), false);
  assert.equal(percents.has('blue-L'), false);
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

test('a member pays the cheaper outcome when two offers cover an item', () => {
  // Offer A: 20% and combines with membership. Offer B: 25% and does not.
  const a = sale({ id: 'a', percent: 20, stackWithMembership: true });
  const b = sale({ id: 'b', percent: 25, stackWithMembership: false });
  const item = variant('1000.00');
  const chosen = priceVariant([a, b], item);
  assert.equal(chosen.sale?.id, 'b');
  assert.equal(chosen.price.toFixed(2), '750.00');
  const alternatives = memberAlternatives([a, b], item);
  assert.deepEqual(alternatives.map((option) => [option.price.toFixed(2), option.originalPrice]), [['800.00', null]]);

  const line = { price: chosen.price, originalPrice: chosen.originalPrice, qty: 1, eligible: true };
  // The cart still shows 750 for everyone: the subtotal does not move.
  const member = computeMembershipDiscount([{ ...line, alternatives }], d('15'));
  assert.equal(member.subtotal.toFixed(2), '750.00');
  // 15% on top of 800 is 680, cheaper than 750 (or the 850 tier price).
  assert.equal(member.discount.toFixed(2), '70.00');
  assert.equal(member.subtotal.minus(member.discount).toFixed(2), '680.00');
  // Without the fix the member would have paid 750.
  assert.equal(computeMembershipDiscount([line], d('15')).discount.toFixed(2), '0.00');
});

test('the other offer is ignored when it is not cheaper for the member', () => {
  const a = sale({ id: 'a', percent: 20, stackWithMembership: true });
  const b = sale({ id: 'b', percent: 50, stackWithMembership: false });
  const item = variant('1000.00');
  const chosen = priceVariant([a, b], item);
  const line = { price: chosen.price, originalPrice: chosen.originalPrice, qty: 2, eligible: true, alternatives: memberAlternatives([a, b], item) };
  // 500 beats 800 * 0.85 = 680, and a 15% member does not reach lower through the sale price.
  assert.equal(computeMembershipDiscount([line], d('15')).discount.toFixed(2), '0.00');
  // Non-members are never touched.
  assert.equal(computeMembershipDiscount([line], d('0')).discount.toFixed(2), '0.00');
  // A product left out of the member programme gets nothing extra.
  assert.equal(computeMembershipDiscount([{ ...line, eligible: false }], d('15')).discount.toFixed(2), '0.00');
});

test('settled lines and ordinary lines still add up', () => {
  const a = sale({ id: 'a', percent: 20, stackWithMembership: true });
  const b = sale({ id: 'b', percent: 25, scope: 'products', productIds: new Set(['p1']) });
  const hoodie = variant('1000.00', 'p1');
  const tee = variant('500.00', 'p2');
  const lines = [hoodie, tee].map((item) => {
    const chosen = priceVariant([a, b], item);
    return { price: chosen.price, originalPrice: chosen.sale?.stackWithMembership ? null : chosen.originalPrice, qty: 1, eligible: true, alternatives: memberAlternatives([a, b], item) };
  });
  const result = computeMembershipDiscount(lines, d('15'));
  const sum = result.lineDiscounts.reduce((total, value) => total.plus(value), d('0'));
  assert.equal(sum.toFixed(2), result.discount.toFixed(2));
  // Hoodie: 800 * 0.85 = 680 (250 off 1000 -> 750, 70 more). Tee: 400 * 0.85 = 340 (60 more).
  assert.equal(result.discount.toFixed(2), '130.00');
});
