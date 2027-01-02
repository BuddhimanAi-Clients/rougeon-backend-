import { Prisma } from '@prisma/client';

/** Either a percentage or a fixed amount, as staff typed it. */
export type DiscountInput = { percent?: string | undefined; amount?: string | undefined };

/**
 * What a discount given by hand takes off. The POS and social orders share it.
 * The amount is not capped: the caller refuses one that is more than the goods.
 */
export function discountOff(input: DiscountInput, goods: Prisma.Decimal) {
  const round = (value: Prisma.Decimal) => value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (input.percent !== undefined) {
    const percent = new Prisma.Decimal(input.percent);
    return { percent, amount: round(goods.mul(percent).div(100)) };
  }
  const amount = new Prisma.Decimal(input.amount ?? 0);
  return { percent: goods.isZero() ? new Prisma.Decimal(0) : round(amount.mul(100).div(goods)), amount };
}
