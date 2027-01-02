import { Prisma } from '@prisma/client';
import { AppError } from '../errors/app-error.js';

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

/** The same for something already saved: null is no discount, and too much is refused. */
export function changedDiscount(input: DiscountInput | null, goods: Prisma.Decimal) {
  if (!input) return { percent: new Prisma.Decimal(0), amount: new Prisma.Decimal(0) };
  const off = discountOff(input, goods);
  if (off.amount.gt(goods)) throw new AppError(422, 'DISCOUNT_TOO_LARGE', `The discount is more than the products cost (Rs ${goods.toFixed(2)}).`);
  return off;
}

/** What a saved discount is changed from or to, and the money that goes with it. */
export type DiscountState = { percent: Prisma.Decimal; amount: Prisma.Decimal; total: Prisma.Decimal; paid: Prisma.Decimal };

/** Refuses a change nobody has looked at properly, before anything is written. */
export function assertChangeAgreed(input: { reason: string; expectedTotal: string; moneyConfirmed: boolean }, plan: { before: DiscountState & { reason: string | null }; after: DiscountState; needsConfirmation: boolean }) {
  const { before, after } = plan;
  if (!after.total.equals(input.expectedTotal)) throw new AppError(409, 'PRICES_CHANGED', `The total is now Rs ${after.total.toFixed(2)}. Check it and save again.`);
  const sameReason = after.amount.isZero() && after.percent.isZero() ? true : before.reason === input.reason;
  if (sameReason && before.amount.equals(after.amount) && before.percent.equals(after.percent) && before.paid.equals(after.paid)) throw new AppError(409, 'DISCOUNT_UNCHANGED', 'Nothing was changed');
  if (plan.needsConfirmation && !input.moneyConfirmed) throw new AppError(409, 'MONEY_NOT_CONFIRMED', 'Confirm what the customer really paid');
}

/** The line kept in the history. */
export function changeRecord(actor: { id: string; name: string }, reason: string, before: DiscountState & { reason: string | null }, after: DiscountState) {
  return {
    changedById: actor.id, changedByName: actor.name, reason, beforeReason: before.reason,
    beforePercent: before.percent, beforeAmount: before.amount, afterPercent: after.percent, afterAmount: after.amount,
    totalBefore: before.total, totalAfter: after.total, paidBefore: before.paid, paidAfter: after.paid,
  };
}
