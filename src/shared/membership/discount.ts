import { Prisma } from '@prisma/client';

export type DiscountLineInput = {
  price: Prisma.Decimal;
  qty: number;
  /** Product-level switch set by an administrator. */
  eligible: boolean;
  /**
   * Set for an item on a sale that does not combine with membership: its normal
   * price. The member then gets the lower of the sale price and their tier
   * price, never both discounts.
   */
  originalPrice?: Prisma.Decimal | null;
};

export type DiscountResult = {
  subtotal: Prisma.Decimal;
  /** Sum of the lines the membership percentage is allowed to touch. */
  eligibleSubtotal: Prisma.Decimal;
  /** Total discount, rounded once to two decimal places. */
  discount: Prisma.Decimal;
  /** Per-line share of `discount`, in input order; always sums to `discount`. */
  lineDiscounts: Prisma.Decimal[];
};

const ZERO = new Prisma.Decimal(0);

const percentOf = (amount: Prisma.Decimal, percent: Prisma.Decimal) =>
  amount.mul(percent).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

/**
 * Applies a membership percentage only to eligible lines.
 *
 * The total is rounded once (half up) from the eligible subtotal, which keeps
 * a fully-eligible bill identical to the previous whole-bill calculation. Each
 * eligible line then receives its rounded share and the largest eligible line
 * absorbs any rounding remainder, so the lines always add up to the total.
 *
 * Sale lines that do not combine with membership are worked out on their own:
 * they only gain what the tier price takes off beyond the sale price.
 */
export function computeMembershipDiscount(
  lines: readonly DiscountLineInput[],
  percent: Prisma.Decimal,
): DiscountResult {
  let subtotal = ZERO;
  let eligibleSubtotal = ZERO;
  let percentBase = ZERO;
  let beyondSaleTotal = ZERO;
  const lineDiscounts = lines.map(() => ZERO);
  lines.forEach((line, index) => {
    const lineTotal = line.price.mul(line.qty);
    subtotal = subtotal.plus(lineTotal);
    if (!line.eligible) return;
    eligibleSubtotal = eligibleSubtotal.plus(lineTotal);
    if (!line.originalPrice) {
      percentBase = percentBase.plus(lineTotal);
      return;
    }
    const originalTotal = line.originalPrice.mul(line.qty);
    const beyondSale = percentOf(originalTotal, percent).minus(originalTotal.minus(lineTotal));
    if (beyondSale.gt(0)) {
      lineDiscounts[index] = beyondSale;
      beyondSaleTotal = beyondSaleTotal.plus(beyondSale);
    }
  });

  const applies = percent.gt(0) && percentBase.gt(0);
  const percentDiscount = applies ? percentOf(percentBase, percent) : ZERO;
  if (applies) {
    let allocated = ZERO;
    let largestIndex = -1;
    let largestTotal = ZERO;
    lines.forEach((line, index) => {
      if (!line.eligible || line.originalPrice) return;
      const lineTotal = line.price.mul(line.qty);
      const share = percentOf(lineTotal, percent);
      lineDiscounts[index] = share;
      allocated = allocated.plus(share);
      if (largestIndex === -1 || lineTotal.gt(largestTotal)) {
        largestIndex = index;
        largestTotal = lineTotal;
      }
    });
    const remainder = percentDiscount.minus(allocated);
    if (largestIndex !== -1 && !remainder.isZero()) {
      lineDiscounts[largestIndex] = lineDiscounts[largestIndex]!.plus(remainder);
    }
  }

  return { subtotal, eligibleSubtotal, discount: percentDiscount.plus(beyondSaleTotal), lineDiscounts };
}
