import type { Prisma } from '@prisma/client';

const paisa = (value: Prisma.Decimal) => value.mul(100).round().toNumber();

/** Allocates an amount over weights, so the parts add up exactly. */
export function allocate(total: number, weights: number[]) {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (total === 0 || sum === 0) return weights.map((_, index) => (index === weights.length - 1 ? total : 0));
  let given = 0;
  return weights.map((weight, index) => {
    if (index === weights.length - 1) return total - given;
    const share = Math.round((total * weight) / sum);
    given += share;
    return share;
  });
}

type Bill = {
  merchandiseDiscount: Prisma.Decimal;
  manualDiscountAmount: Prisma.Decimal;
  items: ReadonlyArray<{ price: Prisma.Decimal; qty: number; discountAmount: Prisma.Decimal }>;
};

/**
 * What each line of an order or counter sale really cost the customer, in
 * paisa: its price less its member discount and its share of the discount
 * given by hand. Reports and returns share it, so a returned item always
 * takes back exactly what its sale counted for.
 */
export function lineNets(bill: Bill) {
  const gross = bill.items.map((item) => paisa(item.price) * item.qty);
  const member = bill.items.map((item) => paisa(item.discountAmount));
  const memberTotal = paisa(bill.merchandiseDiscount);
  // Line discounts should add up to the bill's; if not, spread the bill's figure.
  const lineMember = member.reduce((a, b) => a + b, 0) === memberTotal ? member : allocate(memberTotal, gross);
  const afterMember = gross.map((amount, index) => amount - lineMember[index]!);
  const manual = allocate(paisa(bill.manualDiscountAmount), afterMember);
  return bill.items.map((_, index) => ({ member: lineMember[index]!, manual: manual[index]!, net: afterMember[index]! - manual[index]! }));
}
