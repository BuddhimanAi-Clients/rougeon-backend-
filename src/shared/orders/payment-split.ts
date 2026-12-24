import { Prisma } from '@prisma/client';

/**
 * What the customer pays now and what the courier collects. Cash on delivery
 * asks for the delivery fee plus a percentage of the goods in advance; full
 * payment asks for everything. Website checkout and social orders share it.
 */
export function splitPayment(input: { paymentMethod: 'qr' | 'cod'; merchandise: Prisma.Decimal; shippingFee: Prisma.Decimal; advancePercent: Prisma.Decimal }) {
  const total = input.merchandise.plus(input.shippingFee);
  const isCod = input.paymentMethod === 'cod';
  const advancePercent = isCod ? input.advancePercent : new Prisma.Decimal(0);
  const advance = isCod
    ? input.shippingFee.plus(input.merchandise.mul(advancePercent).div(100)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
    : total;
  return { total, advancePercent, advance, collection: total.minus(advance) };
}
