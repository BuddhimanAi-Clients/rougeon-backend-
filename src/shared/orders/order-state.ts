import { OrderStatus, PaymentStatus, ShipmentBookingStatus } from '@prisma/client';
import { AppError } from '../errors/app-error.js';
import { replacementUnpaid, replacementUnpaidError, type ReplacementFacts } from './returns.js';
import { SELF_PICKUP } from '../shipping/delivery-types.js';

/**
 * The one place that says how an order may move by hand. Two moves happen elsewhere on purpose:
 * pending -> confirmed when a payment is approved, and anything the courier reports.
 */
const transitions: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  pending: [OrderStatus.cancelled],
  confirmed: [OrderStatus.packed],
  packed: [OrderStatus.shipped],
  shipped: [OrderStatus.delivered],
  delivered: [],
  cancelled: [],
};

/** Handed over at the store, so it is never on its way; an urgent one may skip packing. */
const pickupTransitions: typeof transitions = {
  ...transitions,
  confirmed: [OrderStatus.packed, OrderStatus.delivered],
  packed: [OrderStatus.delivered],
};

function movesFor(order: OrderFacts) {
  return (order.shippingDeliveryType === SELF_PICKUP ? pickupTransitions : transitions)[order.status];
}

type OrderFacts = {
  status: OrderStatus;
  shippingDeliveryType: string;
  payments: ReadonlyArray<{ status: PaymentStatus }>;
  shipment: { bookingStatus: ShipmentBookingStatus } | null;
  replacementFor?: ReplacementFacts;
};

/** Why a move that is normally allowed must wait, or null. */
function blocker(order: OrderFacts, next: OrderStatus) {
  if (
    next === OrderStatus.cancelled &&
    order.payments.some((payment) => payment.status === PaymentStatus.pending_verification)
  ) {
    return new AppError(
      409,
      'PAYMENT_AWAITING_REVIEW',
      'The customer has sent a payment screenshot. Confirm or reject it before cancelling.',
    );
  }
  if ((next === OrderStatus.shipped || next === OrderStatus.delivered) && replacementUnpaid(order.replacementFor)) return replacementUnpaidError(order.replacementFor);
  if (
    next === OrderStatus.delivered &&
    order.shipment?.bookingStatus === ShipmentBookingStatus.booked
  ) {
    // Marking it by hand would stop the courier check, and a return would never restock.
    return new AppError(
      409,
      'COURIER_CONFIRMS_DELIVERY',
      'This parcel is with the courier. It is marked delivered when the courier confirms it; use "Check courier status" to update it now.',
    );
  }
  return null;
}

/** The moves staff can make right now. The admin panel shows exactly these. */
export function nextStatuses(order: OrderFacts) {
  return movesFor(order).filter((next) => !blocker(order, next));
}

export function assertCanMove(order: OrderFacts, next: OrderStatus) {
  if (!movesFor(order).includes(next)) {
    throw new AppError(
      409,
      'INVALID_ORDER_TRANSITION',
      `Cannot move order from ${order.status} to ${next}`,
    );
  }
  const reason = blocker(order, next);
  if (reason) throw reason;
}
