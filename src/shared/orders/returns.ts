import { Prisma } from '@prisma/client';
import { AppError } from '../errors/app-error.js';
import { changeOrderMembership } from '../membership/membership.service.js';

/*
 * What the rest of the system must know about returns: whether a replacement
 * may leave the store, and how much a purchase is worth after its returns.
 */

/** Selected with an order wherever it can be sent or handed over. */
export const replacementFacts = { select: { id: true, returnNumber: true, balance: true, collectByCourier: true, settledAt: true } } satisfies Prisma.Order$replacementForArgs;
export type ReplacementFacts = { balance: Prisma.Decimal; collectByCourier: boolean; settledAt: Date | null } | null | undefined;

/** A replacement the customer still owes money for, which no courier collects. */
export function replacementUnpaid(replacementFor: ReplacementFacts) {
  return Boolean(replacementFor && replacementFor.balance.gt(0) && !replacementFor.collectByCourier && !replacementFor.settledAt);
}

export function replacementUnpaidError(replacementFor: ReplacementFacts) {
  return new AppError(409, 'REPLACEMENT_NOT_PAID', `The customer still has to pay Rs ${replacementFor!.balance.toFixed(2)} for this replacement. Mark it as received on the return first.`);
}

export function assertReplacementPaid(replacementFor: ReplacementFacts) {
  if (replacementUnpaid(replacementFor)) throw replacementUnpaidError(replacementFor);
}

/** The purchase a return counts on: the first one, also when a replacement is returned in turn. */
export type ReturnRoot = { orderId: string } | { posSaleId: string };
export const rootOf = (row: { rootOrderId: string | null; rootPosSaleId: string | null }): ReturnRoot => row.rootOrderId ? { orderId: row.rootOrderId } : { posSaleId: row.rootPosSaleId! };

/** Goods sent instead, less goods returned, over every return of this purchase that still stands. */
export async function returnsNet(transaction: Prisma.TransactionClient, root: ReturnRoot) {
  const sums = await transaction.orderReturn.aggregate({
    where: { cancelledAt: null, ...('orderId' in root ? { rootOrderId: root.orderId } : { rootPosSaleId: root.posSaleId }) },
    _sum: { goodsAmount: true, creditAmount: true },
  });
  return (sums._sum.goodsAmount ?? new Prisma.Decimal(0)).minus(sums._sum.creditAmount ?? 0);
}

/** A purchase became worth more or less. Counts in the year of the purchase, and only when it counted at all. */
export async function shiftMembership(transaction: Prisma.TransactionClient, root: ReturnRoot, change: Prisma.Decimal) {
  const accrual = await transaction.membershipAccrual.findUnique({ where: root, select: { netMerchandiseAmount: true } });
  if (accrual) await changeOrderMembership(transaction, root, Prisma.Decimal.max(0, accrual.netMerchandiseAmount.plus(change)));
}

/** The discount of a bill decides what its returned items are worth, so it is fixed once something was returned. */
export function assertNoReturns(bill: { returns: ReadonlyArray<unknown>; replacementFor?: ReplacementFacts }) {
  if (bill.replacementFor) throw new AppError(409, 'DISCOUNT_NOT_ALLOWED', 'This order replaces returned items. Its price was set with the return.');
  if (bill.returns.length) throw new AppError(409, 'DISCOUNT_NOT_ALLOWED', 'Items of this purchase were returned or replaced, so its discount can no longer be changed');
}
