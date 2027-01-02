import { Prisma } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';
import { logger } from '../../configs/logger.config.js';
import { lockSale } from '../../pos/sales/sales.repository.js';
import { AppError } from '../../shared/errors/app-error.js';
import { changeOrderMembership } from '../../shared/membership/membership.service.js';
import { assertChangeAgreed, changedDiscount, changeRecord } from '../../shared/orders/manual-discount.js';
import { assertNoReturns } from '../../shared/orders/returns.js';
import type { DiscountChangeBody, DiscountChangePreviewBody } from '../../shared/orders/manual-discount.schemas.js';
import { getPosSale } from './pos-sales-log.service.js';

async function lockedSale(transaction: Prisma.TransactionClient, id: string) {
  await lockSale(transaction, id);
  const sale = await transaction.posSale.findUnique({ where: { id }, include: { returns: { where: { cancelledAt: null }, select: { id: true } } } });
  if (!sale) throw new AppError(404, 'POS_SALE_NOT_FOUND', 'POS sale was not found');
  return sale;
}

/**
 * What the sale becomes with another discount. It was paid in full at the
 * counter, so the difference was given back or paid on top: by QR for a QR
 * sale, in cash otherwise. For a split payment the Admin can say how.
 */
function planChange(sale: Awaited<ReturnType<typeof lockedSale>>, input: DiscountChangePreviewBody) {
  if (sale.manualDiscountKind === 'pr') throw new AppError(409, 'DISCOUNT_NOT_ALLOWED', 'A PR giveaway is free already');
  assertNoReturns(sale);
  const goods = sale.subtotal.minus(sale.merchandiseDiscount);
  const off = changedDiscount(input.discount, goods);
  const total = goods.minus(off.amount);
  const canSplit = sale.paymentMethod === 'split';
  if (input.paid !== undefined && !canSplit) throw new AppError(422, 'POS_SALE_NOT_SPLIT', 'This sale was not paid partly in cash and partly by QR');
  const paid = input.paid !== undefined ? new Prisma.Decimal(input.paid)
    : sale.paymentMethod === 'qr' ? new Prisma.Decimal(0)
      : total.minus(Prisma.Decimal.min(sale.qrAmount, total));
  if (paid.gt(total)) throw new AppError(422, 'PAYMENT_TOO_HIGH', `This is more than the new total of Rs ${total.toFixed(2)}`);
  const before = { percent: sale.manualDiscountPercent, amount: sale.manualDiscountAmount, reason: sale.manualDiscountReason, total: sale.total, paid: sale.cashAmount, rest: sale.qrAmount };
  const after = { ...off, total, paid, rest: total.minus(paid) };
  return { goods, before, after, canSplit, needsConfirmation: !paid.equals(before.paid) || !after.rest.equals(before.rest) };
}

/** What the change would do. Nothing is saved. */
export function previewSaleDiscount(id: string, input: DiscountChangePreviewBody) {
  return prisma.$transaction(async (transaction) => {
    const { goods, before, after, canSplit, needsConfirmation } = planChange(await lockedSale(transaction, id), input);
    const money = (state: typeof after) => ({ percent: state.percent.toFixed(2), amount: state.amount.toFixed(2), total: state.total.toFixed(2), paid: state.paid.toFixed(2), rest: state.rest.toFixed(2) });
    return { goods: goods.toFixed(2), before: money(before), after: money(after), isPaid: true, canSplit, needsConfirmation, courierTold: null };
  });
}

/** Adds, changes or removes the discount of a counter sale that already happened. Stock and the sale's day stay the same. */
export async function changeSaleDiscount(id: string, actor: { id: string; name: string }, input: DiscountChangeBody) {
  await prisma.$transaction(async (transaction) => {
    const { before, after, needsConfirmation } = planChange(await lockedSale(transaction, id), input);
    assertChangeAgreed(input, { before, after, needsConfirmation });
    await transaction.posSale.update({ where: { id }, data: {
      manualDiscountKind: input.discount ? 'discount' : null,
      manualDiscountPercent: after.percent,
      manualDiscountAmount: after.amount,
      manualDiscountReason: input.discount ? input.reason : null,
      total: after.total,
      cashAmount: after.paid,
      // The payment method stays "split" even when one part is now 0: an offline till may send the sale again and is matched by it.
      qrAmount: after.rest,
    } });
    await transaction.discountChange.create({ data: { posSaleId: id, ...changeRecord(actor, input.reason, before, after) } });
    await changeOrderMembership(transaction, { posSaleId: id }, after.total);
  });
  logger.info('POS sale discount changed by an admin', { saleId: id, staffId: actor.id });
  return getPosSale(id);
}
