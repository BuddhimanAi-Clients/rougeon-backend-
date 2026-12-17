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
  /**
   * What the same item would cost under each other offer that also covers it
   * (same meaning as `price` and `originalPrice`). The line is priced at the
   * biggest offer, but a member whose tier makes another offer cheaper pays that
   * lower amount instead.
   */
  alternatives?: ReadonlyArray<{ price: Prisma.Decimal; originalPrice: Prisma.Decimal | null }>;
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

/** What the member pays for a line: the tier price on top of the offer, or the lower of the two when the offer does not combine. */
function memberFinal(price: Prisma.Decimal, originalPrice: Prisma.Decimal | null | undefined, qty: number, percent: Prisma.Decimal) {
  const total = price.mul(qty);
  if (!originalPrice) return total.minus(percentOf(total, percent));
  const original = originalPrice.mul(qty);
  return Prisma.Decimal.min(total, original.minus(percentOf(original, percent)));
}

/** The lowest total the member can reach through another offer, if that beats the line's own offer. */
function cheaperAlternative(line: DiscountLineInput, percent: Prisma.Decimal) {
  if (!line.alternatives?.length || !percent.gt(0)) return null;
  let best = memberFinal(line.price, line.originalPrice, line.qty, percent);
  let found = false;
  for (const alternative of line.alternatives) {
    const total = memberFinal(alternative.price, alternative.originalPrice, line.qty, percent);
    if (total.lt(best)) { best = total; found = true; }
  }
  return found ? best : null;
}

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
  // Lines already settled by a cheaper offer; the shared percentage skips them.
  const settled = new Set<number>();
  lines.forEach((line, index) => {
    const lineTotal = line.price.mul(line.qty);
    subtotal = subtotal.plus(lineTotal);
    if (!line.eligible) return;
    eligibleSubtotal = eligibleSubtotal.plus(lineTotal);
    const cheaper = cheaperAlternative(line, percent);
    if (cheaper) {
      const saving = lineTotal.minus(cheaper);
      lineDiscounts[index] = saving;
      beyondSaleTotal = beyondSaleTotal.plus(saving);
      settled.add(index);
      return;
    }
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
      if (!line.eligible || line.originalPrice || settled.has(index)) return;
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
