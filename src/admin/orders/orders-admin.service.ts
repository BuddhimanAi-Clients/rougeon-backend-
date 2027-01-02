import {
  InventoryReason,
  InventorySource,
  OrderPaymentStatus,
  OrderStatus,
  PaymentStatus,
  RefundStatus,
  ShipmentBookingStatus,
  WebPaymentMethod,
  EmailKind,
  OrderSource,
  Prisma,
} from '@prisma/client';
import { AppError } from '../../shared/errors/app-error.js';
import { envVariables } from '../../configs/env.config.js';
import { paginatedResult } from '../../shared/http/pagination.js';
import { changeInventory } from '../../shared/inventory/inventory.service.js';
import { getPrivateObject } from '../../shared/media/media.service.js';
import { countOrderForMembership } from '../../shared/customers/order-customer.service.js';
import { reverseOrderMembership } from '../../shared/membership/membership.service.js';
import { assertCanMove, nextStatuses } from '../../shared/orders/order-state.js';
import { bookingInProgress } from '../../shared/shipping/shipping.service.js';
import { SELF_PICKUP } from '../../shared/shipping/delivery-types.js';
import { resolvePrDelivery } from '../../shared/shipping/pr-delivery.js';
import { createEmailOutbox } from '../../shared/email/email.service.js';
import { webOrderConfirmedEmail } from '../../shared/email/email-templates.js';
import type { ListOrdersQuery, RefundOrderBody, UpdateDeliveryBody, UpdateOrderStatusBody } from './orders-admin.schemas.js';
import { returnsOf } from '../returns/return.service.js';
import * as orderRepository from './orders-admin.repository.js';

type OrderState = NonNullable<Awaited<ReturnType<typeof orderRepository.findOrderState>>>;

/** A PR giveaway still at the store: nothing is with the courier or on its way to it. */
function assertPrParcelAtStore(order: OrderState) {
  if (bookingInProgress(order.shipment)) throw new AppError(409, 'SHIPMENT_BOOKING_IN_PROGRESS', 'Courier booking is in progress. Try again in a moment.');
  if ((order.status !== OrderStatus.confirmed && order.status !== OrderStatus.packed) || order.shipment?.bookingStatus === ShipmentBookingStatus.booked) {
    throw new AppError(409, 'PR_PARCEL_ALREADY_SENT', 'This PR parcel has already left the store');
  }
}

function tierName(snapshot: Prisma.JsonValue | null) {
  return snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) && typeof snapshot.name === 'string' ? snapshot.name : null;
}

export async function getOrders(query: ListOrdersQuery) {
  const [orders, total] = await orderRepository.listOrders(query);
  return paginatedResult(orders, total, query);
}

export async function getPendingPayments(query: ListOrdersQuery) {
  const [orders, total] = await orderRepository.listPendingPayments(query);
  return paginatedResult(orders, total, query);
}

export async function getOrder(id: string) {
  const order = await orderRepository.findOrder(id);
  if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
  return { ...withPrivateProofUrls(order), nextStatuses: nextStatuses(order), returns: await returnsOf({ orderId: id }) };
}

function withPrivateProofUrls<T extends { id: string; payments: Array<{ id: string; screenshotObjectKey: string | null; screenshotUrl: string | null }> }>(order: T) {
  return {
    ...order,
    payments: order.payments.map((payment) => ({
      ...payment,
      screenshotUrl: payment.screenshotObjectKey
        ? `${envVariables.SERVER_URL.replace(/\/$/, '')}/api/v1/admin/orders/${order.id}/payments/${payment.id}/proof`
        : payment.screenshotUrl,
    })),
  };
}

export async function getPaymentProof(orderId: string, paymentId: string) {
  const payment = await orderRepository.findPaymentProof(orderId, paymentId);
  if (!payment?.screenshotObjectKey) {
    throw new AppError(404, 'PAYMENT_PROOF_NOT_FOUND', 'Payment proof was not found');
  }
  return getPrivateObject(payment.screenshotObjectKey);
}

export async function updateOrderStatus(id: string, input: UpdateOrderStatusBody) {
  return orderRepository.runOrderTransaction(async (transaction) => {
    if ((await orderRepository.lockOrder(transaction, id)).length === 0) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
    }
    const order = await orderRepository.findOrderState(transaction, id);
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
    const statusChanged = input.status !== order.status;
    // A PR giveaway is free, so cancelling it only puts the items back in stock.
    if (order.posSaleId && input.status === OrderStatus.cancelled && statusChanged) {
      assertPrParcelAtStore(order);
      for (const item of order.items) {
        await changeInventory({ transaction, variantId: item.variantId, changeQty: item.qty, reason: InventoryReason.restock, source: InventorySource.admin, referenceId: id });
      }
      await orderRepository.updateOrderInTransaction(transaction, id, { status: OrderStatus.cancelled });
      return orderRepository.findOrderDetailInTransaction(transaction, id);
    }
    if (statusChanged) assertCanMove(order, input.status);
    if (!statusChanged && input.trackingRef === undefined) {
      throw new AppError(409, 'ORDER_STATE_UNCHANGED', 'Order status is already set');
    }
    const data: { status: OrderStatus; trackingRef?: string | null } = { status: input.status };
    if (input.trackingRef !== undefined) data.trackingRef = input.trackingRef;
    await orderRepository.updateOrderInTransaction(transaction, id, data);
    return orderRepository.findOrderDetailInTransaction(transaction, id);
  });
}

/** Corrects where a PR parcel goes, before it is booked. A new area gets a new courier fee. */
export async function updateDelivery(id: string, input: UpdateDeliveryBody) {
  const delivery = await resolvePrDelivery(input);
  return orderRepository.runOrderTransaction(async (transaction) => {
    if ((await orderRepository.lockOrder(transaction, id)).length === 0) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
    const order = await orderRepository.findOrderState(transaction, id);
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
    if (!order.posSaleId) throw new AppError(409, 'NOT_A_PR_ORDER', 'Only the delivery details of a PR giveaway can be changed here');
    assertPrParcelAtStore(order);
    await orderRepository.updateOrderInTransaction(transaction, id, delivery);
    return orderRepository.findOrderDetailInTransaction(transaction, id);
  });
}

export function verifyPayment(id: string, adminId: string, action: 'confirm' | 'reject') {
  return orderRepository.runOrderTransaction((transaction) => verifyPaymentInTransaction(transaction, id, adminId, action));
}

/** Confirms the payment of an order made in the same transaction. */
export function confirmPaymentInTransaction(transaction: Prisma.TransactionClient, id: string, adminId: string) {
  return verifyPaymentInTransaction(transaction, id, adminId, 'confirm');
}

async function verifyPaymentInTransaction(transaction: Prisma.TransactionClient, id: string, adminId: string, action: 'confirm' | 'reject') {
  if ((await orderRepository.lockOrder(transaction, id)).length === 0) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
  }
  const order = await orderRepository.findOrderState(transaction, id);
  if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
  if (order.payments.length !== 1) {
    throw new AppError(409, 'PAYMENT_STATE_CONFLICT', 'Order must have exactly one pending payment');
  }
  const paymentId = order.payments[0]!.id;
  await orderRepository.lockPayment(transaction, paymentId);
  const payment = await orderRepository.findPayment(transaction, paymentId);
  if (!payment || payment.status !== PaymentStatus.pending_verification) {
    throw new AppError(409, 'PAYMENT_ALREADY_VERIFIED', 'Payment was already verified');
  }

  const now = new Date();
  if (action === 'reject') {
    await orderRepository.updatePayment(transaction, paymentId, {
      status: PaymentStatus.failed,
      verifiedBy: adminId,
      verifiedAt: now,
    });
    await orderRepository.updateOrderInTransaction(transaction, id, {
      paymentStatus: OrderPaymentStatus.failed,
    });
    return orderRepository.findOrderDetailInTransaction(transaction, id);
  }

  if (order.status !== OrderStatus.pending || order.paymentStatus !== OrderPaymentStatus.unpaid) {
    throw new AppError(409, 'ORDER_STATE_CONFLICT', 'Order is not awaiting payment confirmation');
  }
  // Pre-COD QR orders were persisted before advancePaymentAmount existed and
  // therefore carry the migration default of zero. They remain payable in
  // full; COD orders always verify only their recorded advance.
  const amountDue = order.paymentMethod === WebPaymentMethod.cod || order.advancePaymentAmount.gt(0)
    ? order.advancePaymentAmount
    : order.total;
  if (!payment.amount.equals(amountDue)) {
    throw new AppError(409, 'PAYMENT_AMOUNT_MISMATCH', 'Payment amount does not match order total');
  }
  for (const item of order.items) {
    await changeInventory({
      transaction,
      variantId: item.variantId,
      changeQty: -item.qty,
      reason: InventoryReason.web_order,
      source: order.source === OrderSource.website ? InventorySource.website : InventorySource.admin,
      referenceId: id,
    });
  }
  await orderRepository.updatePayment(transaction, paymentId, {
    status: PaymentStatus.success,
    verifiedBy: adminId,
    verifiedAt: now,
    paidAt: now,
  });
  await orderRepository.updateOrderInTransaction(transaction, id, {
    paymentStatus: OrderPaymentStatus.paid,
    status: OrderStatus.confirmed,
  });
  let receiptEmail = order.guestEmail ?? undefined;
  let customerName = order.guestName ?? 'Customer';
  let eligibleNetSpend: Prisma.Decimal | undefined;
  // Every paid order counts, also from guests and social orders.
  const counted = await countOrderForMembership(transaction, order, now);
  if (counted && order.userId) {
    receiptEmail = counted.profile.normalizedEmail ?? receiptEmail;
    customerName = counted.profile.fullName;
  }
  // Without an account the profile was only matched by phone. The receipt goes to the address
  // on the order, and says what they spent this year only when that is the profile's address.
  if (counted && (order.userId || counted.profile.normalizedEmail === receiptEmail?.toLowerCase())) eligibleNetSpend = counted.eligibleNetSpend;
  if (receiptEmail) {
    // One email carries both the confirmation and the itemised receipt.
    const email = webOrderConfirmedEmail({
      customerName,
      eligibleNetSpend,
      order: {
        orderNumber: order.orderNumber,
        createdAt: order.createdAt,
        paymentMethod: order.paymentMethod,
        items: order.items.map((item) => ({ ...item, lineTotal: item.price.mul(item.qty) })),
        subtotal: order.subtotal,
        merchandiseDiscount: order.merchandiseDiscount,
        membershipDiscountPercent: order.membershipDiscountPercent,
        tierName: tierName(order.membershipTierSnapshot),
        manualDiscount: order.manualDiscountAmount,
        shippingDeliveryFee: order.shippingDeliveryFee,
        shippingPickupFee: order.shippingPickupFee,
        shippingFee: order.shippingFee,
        total: order.total,
        advancePaymentAmount: order.advancePaymentAmount,
        codCollectionAmount: order.codCollectionAmount,
        delivery: { name: order.guestName, phone: order.guestPhone, fullAddress: order.guestFullAddress, city: order.guestCity },
        collectBranch: order.shippingDeliveryType === 'Door2Branch' ? order.shippingBranch : null,
        selfPickup: order.shippingDeliveryType === SELF_PICKUP,
        placedOnWebsite: order.source === OrderSource.website,
      },
    });
    await createEmailOutbox({ kind: EmailKind.web_order_confirmation, recipientEmail: receiptEmail, deduplicationKey: `web-order-confirmed:${order.id}`, payload: email }, transaction);
  }
  return orderRepository.findOrderDetailInTransaction(transaction, id);
}

/**
 * Cancelling a COD order, or any social order, creates a staff-visible refund task. Actual money is
 * returned manually; completion is recorded only after the staff member does it.
 */
export function refundCodOrder(id: string, input: RefundOrderBody) {
  return orderRepository.runOrderTransaction(async (transaction) => {
    if ((await orderRepository.lockOrder(transaction, id)).length === 0) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
    const order = await orderRepository.findOrderForRefund(transaction, id);
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
    if (order.replacementFor) throw new AppError(409, 'REFUND_NOT_ELIGIBLE', 'This order replaces returned items. Cancel it from its return, where the money is settled too.');
    // An Admin typed a social order, so a mistake or a change of mind can be undone.
    const isSocial = order.source !== OrderSource.website;
    if (order.paymentMethod !== WebPaymentMethod.cod && !isSocial) throw new AppError(409, 'REFUND_NOT_ELIGIBLE', 'Only prepaid COD advances can be refunded here. POS sales and full QR orders are not refundable.');

    if (input.action === 'complete') {
      if (order.refundStatus !== RefundStatus.pending) throw new AppError(409, 'REFUND_NOT_PENDING', 'There is no pending manual refund for this order.');
      await orderRepository.updateOrderInTransaction(transaction, id, { refundStatus: RefundStatus.completed, refundCompletedAt: new Date(), ...(input.reference ? { refundReference: input.reference } : {}) });
      return orderRepository.findOrderDetailInTransaction(transaction, id);
    }

    if (order.refundStatus) throw new AppError(409, 'REFUND_ALREADY_RECORDED', 'A refund has already been recorded for this order.');
    if (order.paymentStatus !== OrderPaymentStatus.paid) throw new AppError(409, 'REFUND_NOT_ELIGIBLE', 'The payment must be verified before it can be refunded.');
    const shipment = order.shipment;
    if (bookingInProgress(shipment)) throw new AppError(409, 'SHIPMENT_BOOKING_IN_PROGRESS', 'Courier booking is in progress. Try again in a moment.');
    // Only a completed return cancels an order that is booked with the courier.
    const wasReturned = shipment?.bookingStatus === ShipmentBookingStatus.booked && order.status === OrderStatus.cancelled;
    if (shipment?.bookingStatus === ShipmentBookingStatus.booked && !wasReturned) throw new AppError(409, 'REFUND_NOT_ELIGIBLE', 'This order is with Nepal Can Move. A refund can be requested only after the parcel is returned to the store.');
    if (!wasReturned && order.status !== OrderStatus.confirmed && order.status !== OrderStatus.packed) throw new AppError(409, 'REFUND_NOT_ELIGIBLE', 'Only confirmed or packed orders may be cancelled before courier handoff.');

    // Nothing was paid (a 100% discount, or all of it to the courier), so the order is only cancelled.
    const nothingPaid = order.advancePaymentAmount.lte(0);
    if (nothingPaid && wasReturned) throw new AppError(409, 'REFUND_NOT_ELIGIBLE', 'The customer paid nothing in advance, so there is nothing to return.');

    // The completed return has already restored stock.
    if (!wasReturned) {
      for (const item of order.items) {
        await changeInventory({ transaction, variantId: item.variantId, changeQty: item.qty, reason: InventoryReason.restock, source: InventorySource.admin, referenceId: id });
      }
    }
    await orderRepository.updateOrderInTransaction(transaction, id, {
      status: OrderStatus.cancelled,
      ...(nothingPaid ? {} : {
        refundStatus: RefundStatus.pending,
        refundAmount: order.advancePaymentAmount,
        refundReason: input.reason ?? (wasReturned ? 'Order returned to store' : 'Cancelled before courier handoff'),
        refundRequestedAt: new Date(),
      }),
    });
    await reverseOrderMembership(transaction, id);
    return orderRepository.findOrderDetailInTransaction(transaction, id);
  });
}
