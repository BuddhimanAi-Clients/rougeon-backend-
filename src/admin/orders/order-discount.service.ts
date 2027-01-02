import { OrderPaymentStatus, OrderStatus, PaymentStatus, Prisma, ShipmentBookingStatus, WebPaymentMethod } from '@prisma/client';
import { logger } from '../../configs/logger.config.js';
import { AppError } from '../../shared/errors/app-error.js';
import { changeOrderMembership } from '../../shared/membership/membership.service.js';
import { assertChangeAgreed, changedDiscount, changeRecord } from '../../shared/orders/manual-discount.js';
import type { DiscountChangeBody, DiscountChangePreviewBody } from '../../shared/orders/manual-discount.schemas.js';
import { assertNoReturns } from '../../shared/orders/returns.js';
import { splitPayment } from '../../shared/orders/payment-split.js';
import { SELF_PICKUP } from '../../shared/shipping/delivery-types.js';
import { bookingInProgress } from '../../shared/shipping/shipping.service.js';
import * as orderRepository from './orders-admin.repository.js';
import { getOrder } from './orders-admin.service.js';

type OrderState = NonNullable<Awaited<ReturnType<typeof orderRepository.findOrderState>>>;

function assertCanChange(order: OrderState) {
  if (order.posSaleId) throw new AppError(409, 'DISCOUNT_NOT_ALLOWED', 'A PR giveaway is free already');
  if (order.status === OrderStatus.cancelled || order.refundStatus) throw new AppError(409, 'DISCOUNT_NOT_ALLOWED', 'This order was cancelled, so its discount cannot be changed');
  assertNoReturns(order);
  // The customer has just paid the old amount; approving it checks that amount.
  if (order.payments.length) throw new AppError(409, 'PAYMENT_AWAITING_REVIEW', 'The customer has sent a payment screenshot. Confirm or reject it first, then change the discount.');
  if (bookingInProgress(order.shipment)) throw new AppError(409, 'SHIPMENT_BOOKING_IN_PROGRESS', 'Courier booking is in progress. Try again in a moment.');
}

/**
 * What the order becomes with another discount. Money that was paid does not
 * change by itself: the courier collects more or less, and only what the
 * customer paid too much (or what the Admin types) changes the store's part.
 */
function planChange(order: OrderState, input: DiscountChangePreviewBody) {
  assertCanChange(order);
  const goods = order.subtotal.minus(order.merchandiseDiscount);
  const off = changedDiscount(input.discount, goods);
  const merchandise = goods.minus(off.amount);
  const total = merchandise.plus(order.shippingFee);
  // Orders from before cash on delivery existed carry no advance: they were paid in full.
  const paidBefore = order.paymentMethod === WebPaymentMethod.qr ? order.total.minus(order.codCollectionAmount) : order.advancePaymentAmount;
  const before = { percent: order.manualDiscountPercent, amount: order.manualDiscountAmount, reason: order.manualDiscountReason, total: order.total, paid: paidBefore, collection: order.codCollectionAmount };
  const isPaid = order.paymentStatus === OrderPaymentStatus.paid;

  if (!isPaid) {
    if (input.paid !== undefined) throw new AppError(422, 'ORDER_NOT_PAID', 'The customer has not paid yet, so the amount to pay is worked out for them');
    const split = splitPayment({ paymentMethod: order.paymentMethod, merchandise, shippingFee: order.shippingFee, advancePercent: order.codMerchandiseAdvancePercent });
    if (split.advance.lte(0)) throw new AppError(422, 'NOTHING_TO_PAY', 'With this discount there is nothing left to pay, so the customer could not finish the order');
    return { goods, before, after: { ...off, total, paid: split.advance, collection: split.collection }, paymentMethod: order.paymentMethod, isPaid, canCollect: false, needsConfirmation: false, courierTold: null };
  }

  const delivered = order.status === OrderStatus.delivered;
  const isCod = order.paymentMethod === WebPaymentMethod.cod;
  const canCollect = isCod || (!delivered && order.shippingDeliveryType !== SELF_PICKUP);
  const paid = input.paid !== undefined ? new Prisma.Decimal(input.paid) : isCod ? Prisma.Decimal.min(paidBefore, total) : total;
  if (paid.gt(total)) throw new AppError(422, 'PAYMENT_TOO_HIGH', `This is more than the new total of Rs ${total.toFixed(2)}. Give the rest back to the customer and type what the store kept.`);
  const collection = total.minus(paid);
  if (collection.gt(0) && !canCollect) throw new AppError(422, 'PAYMENT_INCOMPLETE', `No courier collects money for this order any more, so the customer must have paid the whole Rs ${total.toFixed(2)}`);
  const shipment = order.shipment;
  const withCourier = order.status === OrderStatus.shipped && shipment?.bookingStatus === ShipmentBookingStatus.booked;
  return {
    goods, before, after: { ...off, total, paid, collection }, isPaid, canCollect,
    paymentMethod: collection.gt(0) ? WebPaymentMethod.cod : order.paymentMethod,
    needsConfirmation: !paid.equals(paidBefore) || (delivered && !collection.equals(before.collection)),
    // NCM has no way to change the cash from here, so the Admin does it in their portal.
    courierTold: withCourier && !shipment.collectionAmount.equals(collection) ? shipment.collectionAmount : null,
  };
}

async function lockedOrder(transaction: Prisma.TransactionClient, id: string) {
  await orderRepository.lockOrder(transaction, id);
  const order = await orderRepository.findOrderState(transaction, id);
  if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
  return order;
}

/** What the change would do. Nothing is saved. */
export function previewOrderDiscount(id: string, input: DiscountChangePreviewBody) {
  return orderRepository.runOrderTransaction(async (transaction) => {
    const { goods, before, after, isPaid, canCollect, needsConfirmation, courierTold } = planChange(await lockedOrder(transaction, id), input);
    const money = (state: typeof after) => ({ percent: state.percent.toFixed(2), amount: state.amount.toFixed(2), total: state.total.toFixed(2), paid: state.paid.toFixed(2), rest: state.collection.toFixed(2) });
    return { goods: goods.toFixed(2), before: money(before), after: money(after), isPaid, canSplit: isPaid && canCollect, needsConfirmation, courierTold: courierTold?.toFixed(2) ?? null };
  });
}

/** Adds, changes or removes the discount of an order that already exists. */
export async function changeOrderDiscount(id: string, actor: { id: string; name: string }, input: DiscountChangeBody) {
  await orderRepository.runOrderTransaction(async (transaction) => {
    const order = await lockedOrder(transaction, id);
    const { before, after, paymentMethod, isPaid, needsConfirmation } = planChange(order, input);
    assertChangeAgreed(input, { before, after, needsConfirmation });
    await orderRepository.updateOrderInTransaction(transaction, id, {
      manualDiscountPercent: after.percent,
      manualDiscountAmount: after.amount,
      manualDiscountReason: input.discount ? input.reason : null,
      total: after.total,
      advancePaymentAmount: after.paid,
      codCollectionAmount: after.collection,
      paymentMethod,
    });
    await orderRepository.updateCurrentPaymentAmount(transaction, id, isPaid ? [PaymentStatus.success] : [PaymentStatus.awaiting_proof, PaymentStatus.failed], after.paid);
    await orderRepository.addDiscountChange(transaction, { orderId: id, ...changeRecord(actor, input.reason, before, after) });
    await changeOrderMembership(transaction, { orderId: id }, after.total.minus(order.shippingFee));
  });
  logger.info('Order discount changed by an admin', { orderId: id, staffId: actor.id });
  return getOrder(id);
}
