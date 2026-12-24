import { Prisma } from '@prisma/client';
import { AppError } from '../errors/app-error.js';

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

/**
 * The same split once the Admin has typed what the customer really paid: the
 * courier collects whatever is left. Paying everything makes it a full payment.
 */
export function splitReceived(split: ReturnType<typeof splitPayment>, paymentMethod: 'qr' | 'cod', received: Prisma.Decimal) {
  if (received.gt(split.total)) throw new AppError(422, 'PAYMENT_TOO_HIGH', `The customer paid more than the order total of Rs ${split.total.toFixed(2)}. Check the amount.`);
  if (received.equals(split.total)) return { ...split, paymentMethod: 'qr' as const, advancePercent: new Prisma.Decimal(0), advance: received, collection: new Prisma.Decimal(0) };
  if (paymentMethod === 'qr') throw new AppError(422, 'PAYMENT_INCOMPLETE', 'This is less than the full payment. Choose cash on delivery so the courier collects the rest.');
  return { ...split, paymentMethod, advance: received, collection: split.total.minus(received) };
}
