import { createHash } from 'node:crypto';
import { InventoryReason, InventorySource, OrderStatus, Prisma, ShipmentBookingStatus } from '@prisma/client';
import { logger } from '../../configs/logger.config.js';
import { AppError } from '../errors/app-error.js';
import { createEmailOutbox } from '../email/email.service.js';
import { webOrderDeliveredEmail } from '../email/email-templates.js';
import { reverseOrderMembership } from '../membership/membership.service.js';
import { changeInventory } from '../inventory/inventory.service.js';
import { notifyParcel, pushWaitingNotifications } from '../notifications/notification.service.js';
import { carrierOutcome, createComment, createNcmOrder, fetchComments, fetchOrderCancelled, fetchOrderDetails, fetchStatusHistory, localPhone, ncmConfigured, NcmRejectedError, rupees, vendorReference } from './ncm-client.js';
import { assertReplacementPaid } from '../orders/returns.js';
import { SELF_PICKUP } from './delivery-types.js';
import * as repository from './shipping.repository.js';
import { pickupBranch as defaultPickupBranch } from './rates.service.js';

type BookingInput = { pickupBranch?: string; destinationBranch?: string; deliveryType?: string | undefined; packageDescription?: string; weightGrams?: number; collectionAmount?: string };
type WebhookInput = { order_id?: unknown; order_ids?: unknown; status?: unknown; event?: unknown; timestamp?: unknown; test?: unknown };

// Longer than NCM can take to answer. After this a "pending" booking was cut
// off (for example by a restart) and may be retried.
const BOOKING_STALE_MS = 2 * 60 * 1000;
const SYNC_INTERVAL_MS = 30 * 60 * 1000;
// NCM allows 20,000 order reads a day. 48 runs of 100 parcels, two reads each,
// stay well below it.
const SYNC_BATCH = 100;
const RETURNED_STATUS = 'Returned to store';

export function bookingInProgress(shipment: { bookingStatus: ShipmentBookingStatus; updatedAt: Date } | null | undefined) {
  return shipment?.bookingStatus === ShipmentBookingStatus.pending && Date.now() - shipment.updatedAt.getTime() < BOOKING_STALE_MS;
}

function tierName(snapshot: Prisma.JsonValue | null) {
  return snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) && typeof snapshot.name === 'string' ? snapshot.name : null;
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'unknown';
}

/** No delivery was charged for these, and the parcel never goes to the courier. */
function assertNotPickup(order: { shippingDeliveryType: string }) {
  if (order.shippingDeliveryType === SELF_PICKUP) throw new AppError(409, 'ORDER_IS_PICKUP', 'The customer collects this order, so it has no courier delivery');
}

export async function bookNcmShipment(orderId: string, input: BookingInput) {
  if (!ncmConfigured()) throw new AppError(503, 'NCM_NOT_CONFIGURED', 'Nepal Can Move is not configured yet');
  const { order, recipient, shipment } = await repository.runTransaction(async (tx) => {
    if ((await repository.lockOrder(tx, orderId)).length === 0) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
    const current = await repository.orderForBooking(tx, orderId);
    if (!current) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
    assertNotPickup(current);
    assertReplacementPaid(current.replacementFor);
    if (current.shipment?.bookingStatus === ShipmentBookingStatus.booked) throw new AppError(409, 'SHIPMENT_ALREADY_BOOKED', 'This order already has a Nepal Can Move shipment');
    // "shipped" without a booking was marked by hand; it can still be booked.
    if (current.status !== OrderStatus.packed && current.status !== OrderStatus.shipped) throw new AppError(409, 'ORDER_NOT_PACKED', 'Pack the order before booking delivery');
    if (bookingInProgress(current.shipment)) throw new AppError(409, 'SHIPMENT_BOOKING_IN_PROGRESS', 'Courier booking is already in progress');
    // Falls back to the delivery area the customer picked at checkout.
    const destinationBranch = input.destinationBranch ?? current.shippingBranch;
    if (!destinationBranch) throw new AppError(422, 'DESTINATION_BRANCH_REQUIRED', 'Choose the Nepal Can Move destination branch for this order');
    const { guestName: name, guestPhone: phone, guestFullAddress: address } = current;
    if (!name || !phone || !address) throw new AppError(422, 'DELIVERY_DETAILS_MISSING', 'This order has no customer name, phone or address to deliver to');
    const pending = await repository.savePendingShipment(tx, orderId, {
      pickupBranch: input.pickupBranch ?? defaultPickupBranch(),
      destinationBranch,
      deliveryType: input.deliveryType ?? current.shippingDeliveryType,
      packageDescription: input.packageDescription ?? null,
      weightGrams: input.weightGrams ?? null,
      // The receiver of a PR giveaway never pays.
      collectionAmount: current.posSaleId ? new Prisma.Decimal(0) : current.paymentMethod === 'cod' ? current.codCollectionAmount : new Prisma.Decimal(input.collectionAmount ?? '0'),
    });
    return { order: current, recipient: { name, phone: localPhone(phone), address: address.replace(/\s+/g, ' ').trim() }, shipment: pending };
  });

  let carrierOrderId: string;
  try {
    carrierOrderId = await createNcmOrder({
      ...recipient,
      fbranch: shipment.pickupBranch,
      branch: shipment.destinationBranch,
      package: shipment.packageDescription ?? `ROGUEON ${order.orderNumber}`,
      vref_id: vendorReference(order.orderNumber),
      delivery_type: shipment.deliveryType,
      weight: shipment.weightGrams ? Math.max(1, shipment.weightGrams / 1000) : 1,
      cod_charge: rupees(shipment.collectionAmount),
    });
  } catch (error) {
    // Without a clear "no" from NCM the parcel may exist on their side, and a
    // blind retry would book a second pickup.
    const message = error instanceof NcmRejectedError
      ? `Nepal Can Move rejected this shipment: ${error.message}`
      : `Nepal Can Move did not confirm this booking. Search the NCM portal for ${vendorReference(order.orderNumber)} before retrying, so the parcel is not booked twice.`;
    logger.warn('NCM booking failed', { orderId, error: errorText(error) });
    await repository.failShipment(shipment.id, message);
    throw new AppError(502, 'NCM_BOOKING_FAILED', message);
  }

  try {
    return await repository.runTransaction(async (tx) => {
      await repository.lockOrder(tx, orderId);
      const booked = await repository.completeBooking(tx, shipment.id, carrierOrderId);
      await tx.order.updateMany({ where: { id: orderId, status: OrderStatus.packed }, data: { status: OrderStatus.shipped } });
      return booked;
    });
  } catch (error) {
    const message = `Nepal Can Move booked this parcel as ${carrierOrderId}, but it could not be saved here. Do not book it again before checking the NCM portal.`;
    logger.error('NCM booking could not be saved', { orderId, carrierOrderId, error: errorText(error) });
    await repository.failShipment(shipment.id, message).catch(() => undefined);
    throw new AppError(500, 'NCM_BOOKING_NOT_SAVED', message);
  }
}

/**
 * Links a parcel that staff booked by hand in the NCM portal. NCM is asked
 * first, so a mistyped ID is caught; after that the parcel is tracked like
 * one booked from here (status, delivery, courier cash, alerts).
 */
export async function linkNcmShipment(orderId: string, carrierOrderId: string) {
  if (!ncmConfigured()) throw new AppError(503, 'NCM_NOT_CONFIGURED', 'Nepal Can Move is not configured yet');
  const owner = await repository.findByCarrierOrderId(carrierOrderId);
  if (owner && owner.orderId !== orderId) {
    const other = await repository.orderNumber(owner.orderId);
    throw new AppError(409, 'NCM_ORDER_ALREADY_LINKED', `NCM order ${carrierOrderId} already belongs to ${other ?? 'another order'}. Check the number in the NCM portal.`);
  }
  let details: Awaited<ReturnType<typeof fetchOrderDetails>>;
  try {
    details = await fetchOrderDetails(carrierOrderId);
  } catch (error) {
    if (error instanceof AppError) throw error;
    logger.warn('NCM order lookup failed', { orderId, carrierOrderId, error: errorText(error) });
    throw new AppError(502, 'NCM_STATUS_UNAVAILABLE', 'Nepal Can Move did not answer. Please try again in a moment.');
  }
  if (!details) throw new AppError(422, 'NCM_ORDER_NOT_FOUND', `Nepal Can Move has no order ${carrierOrderId}. Copy the order ID from the NCM portal and try again.`);

  const linked = await repository.runTransaction(async (tx) => {
    if ((await repository.lockOrder(tx, orderId)).length === 0) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
    const current = await repository.orderForBooking(tx, orderId);
    if (!current) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
    assertNotPickup(current);
    assertReplacementPaid(current.replacementFor);
    if (current.shipment?.bookingStatus === ShipmentBookingStatus.booked) throw new AppError(409, 'SHIPMENT_ALREADY_BOOKED', 'This order already has a Nepal Can Move shipment');
    if (bookingInProgress(current.shipment)) throw new AppError(409, 'SHIPMENT_BOOKING_IN_PROGRESS', 'Courier booking is already in progress');
    // The parcel may have left before anyone marked it packed.
    const statuses: OrderStatus[] = [OrderStatus.confirmed, OrderStatus.packed, OrderStatus.shipped];
    if (!statuses.includes(current.status)) throw new AppError(409, 'ORDER_NOT_READY', current.status === OrderStatus.pending ? 'Confirm the payment before linking a courier booking' : 'This order can no longer be sent');
    // The cash NCM will really collect is what staff typed in the portal.
    const expected = current.posSaleId ? new Prisma.Decimal(0) : current.paymentMethod === 'cod' ? current.codCollectionAmount : new Prisma.Decimal(0);
    const collection = details.codCharge === null ? expected : new Prisma.Decimal(details.codCharge);
    const data = {
      pickupBranch: current.shipment?.pickupBranch ?? defaultPickupBranch(),
      destinationBranch: current.shipment?.destinationBranch ?? current.shippingBranch ?? 'Unknown',
      deliveryType: current.shipment?.deliveryType ?? current.shippingDeliveryType ?? 'Door2Door',
      collectionAmount: collection,
      carrierCharge: details.deliveryCharge === null ? null : new Prisma.Decimal(details.deliveryCharge),
      carrierStatus: details.status,
      carrierStatusAt: details.status ? new Date() : null,
      bookingStatus: ShipmentBookingStatus.booked,
      bookingError: null,
      carrierOrderId,
      linkedByHand: true,
    };
    const shipment = await tx.shipment.upsert({ where: { orderId }, create: { ...data, orderId }, update: data });
    await tx.order.update({ where: { id: orderId }, data: { status: OrderStatus.shipped } });
    return { shipment, expected, collection };
  });

  // Pull NCM's history now, so a parcel already delivered settles at once.
  try {
    await syncNcmShipment(orderId);
  } catch (error) {
    logger.warn('NCM status check after linking failed', { orderId, carrierOrderId, error: errorText(error) });
  }
  const shipment = await repository.findByOrderId(orderId);
  const warning = linked.collection.equals(linked.expected) ? null
    : `NCM will collect Rs ${rupees(linked.collection)} but this order expects Rs ${rupees(linked.expected)}. Fix the COD amount in the NCM portal if that is wrong.`;
  return { shipment, warning };
}

/** The status history still counts when this extra check fails. */
async function cancelledAtNcm(carrierOrderId: string) {
  try {
    return await fetchOrderCancelled(carrierOrderId);
  } catch (error) {
    logger.warn('NCM order check failed', { carrierOrderId, error: errorText(error) });
    return false;
  }
}

/** Never collected: the parcel is still at the store, ready to be booked again or refunded. */
async function releaseShipment(tx: Prisma.TransactionClient, orderId: string, shipment: { id: string; carrierOrderId: string }, reason: string) {
  await repository.updateShipment(tx, shipment.id, {
    bookingStatus: ShipmentBookingStatus.failed,
    carrierOrderId: null,
    bookingError: `Nepal Can Move order ${shipment.carrierOrderId} ${reason}.`,
  });
  await tx.order.update({ where: { id: orderId }, data: { status: OrderStatus.packed } });
}

/**
 * For a parcel an Admin sees cancelled in the NCM portal while NCM's API does
 * not say so. It only changes our side; it does not cancel anything at NCM.
 */
export async function releaseNcmShipment(orderId: string) {
  await repository.runTransaction(async (tx) => {
    if ((await repository.lockOrder(tx, orderId)).length === 0) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
    const shipment = await repository.shipmentWithOrder(tx, orderId);
    if (shipment?.bookingStatus !== ShipmentBookingStatus.booked || !shipment.carrierOrderId) throw new AppError(409, 'SHIPMENT_NOT_BOOKED', 'This order has no Nepal Can Move shipment to release');
    if (shipment.order.status !== OrderStatus.shipped) throw new AppError(409, 'ORDER_NOT_SHIPPED', 'Only an order that is on its way can be taken back to packed');
    await releaseShipment(tx, orderId, { id: shipment.id, carrierOrderId: shipment.carrierOrderId }, 'was marked as cancelled by an administrator');
  });
  return repository.findByOrderId(orderId);
}

/**
 * Brings an order in line with NCM's own record of the parcel. Safe to repeat:
 * webhooks, the periodic check and the Admin button all end up here.
 */
export async function syncNcmShipment(orderId: string) {
  const shipment = await repository.findByOrderId(orderId);
  if (shipment?.bookingStatus !== ShipmentBookingStatus.booked || !shipment.carrierOrderId) {
    throw new AppError(409, 'SHIPMENT_NOT_BOOKED', 'This order has no Nepal Can Move shipment to check');
  }
  const { carrierOrderId } = shipment;
  const history = await fetchStatusHistory(carrierOrderId);
  // Also at the last check, when the parcel is delivered: what NCM says now is what the customer paid.
  await refreshCollection(orderId);
  if (carrierOutcome(history) === 'in_transit' && await cancelledAtNcm(carrierOrderId)) history.push({ status: 'Cancelled', at: null });
  const latest = history.at(-1);
  if (!latest) return;
  const outcome = carrierOutcome(history);

  await repository.runTransaction(async (tx) => {
    await repository.lockOrder(tx, orderId);
    const current = await repository.shipmentWithOrder(tx, orderId);
    // Cancelled and booked again while NCM was answering.
    if (current?.carrierOrderId !== carrierOrderId) return;

    const receivedAt = Date.now();
    await repository.replaceEvents(tx, current.id, history.map((entry, index) => ({
      shipmentId: current.id,
      event: entry.status.toLowerCase().replace(/[^a-z0-9]+/g, '_'),
      status: entry.status,
      occurredAt: entry.at,
      // Pages sort and key on this, so each entry gets its own moment.
      receivedAt: new Date(receivedAt + index),
      payloadHash: createHash('sha256').update(`${index}:${entry.status}:${entry.at?.toISOString() ?? ''}`).digest('hex'),
      rawPayload: { orderid: carrierOrderId, status: entry.status, added_time: entry.at?.toISOString() ?? null },
    })));
    await repository.updateShipment(tx, current.id, {
      carrierStatus: outcome === 'returned' ? RETURNED_STATUS : latest.status,
      carrierStatusAt: latest.at ?? new Date(),
    });

    const { order } = current;
    if (outcome === 'cancelled' && order.status === OrderStatus.shipped) {
      await releaseShipment(tx, orderId, { id: current.id, carrierOrderId }, 'was cancelled');
      await notifyParcel(tx, order, 'cancelled');
    }
    if (outcome === 'returned' && order.status === OrderStatus.shipped) {
      for (const item of [...order.items].sort((a, b) => a.variantId.localeCompare(b.variantId))) {
        await changeInventory({ transaction: tx, variantId: item.variantId, changeQty: item.qty, reason: InventoryReason.restock, source: InventorySource.admin, referenceId: orderId });
      }
      await tx.order.update({ where: { id: orderId }, data: { status: OrderStatus.cancelled } });
      await reverseOrderMembership(tx, orderId);
      await notifyParcel(tx, order, 'returned');
    }
    if (outcome === 'delivered' && (order.status === OrderStatus.shipped || order.status === OrderStatus.delivered)) {
      await tx.order.update({ where: { id: orderId }, data: { status: OrderStatus.delivered } });
      // Only the first time: later checks of the same parcel are not news.
      if (order.status === OrderStatus.shipped) await notifyParcel(tx, order, 'delivered');
      // A guest's profile was only matched by phone, so nothing from it is used here.
      const member = order.userId ? order.customerProfile : null;
      const recipient = member?.normalizedEmail ?? order.user?.email ?? order.guestEmail;
      if (recipient) {
        const email = webOrderDeliveredEmail({
          customerName: member?.fullName ?? order.user?.name ?? order.guestName ?? 'Customer',
          order: {
            orderNumber: order.orderNumber,
            placedOnWebsite: order.source === 'website',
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
          },
        });
        await createEmailOutbox({ kind: 'web_delivery_receipt', recipientEmail: recipient, deduplicationKey: `web-delivery-receipt:${orderId}`, payload: email }, tx);
      }
    }
  });
  void pushWaitingNotifications();
}

/** The cash was corrected in the NCM portal after this order's price changed: read the new amount back. */
async function refreshCollection(orderId: string) {
  const shipment = await repository.findByOrderId(orderId);
  const order = await repository.orderCash(orderId);
  if (!shipment?.carrierOrderId || !order || order.paymentMethod !== 'cod' || shipment.collectionAmount.equals(order.codCollectionAmount)) return;
  try {
    const details = await fetchOrderDetails(shipment.carrierOrderId);
    if (details?.codCharge) await repository.updateCollection(shipment.carrierOrderId, new Prisma.Decimal(details.codCharge));
  } catch (error) {
    // The status itself was read; the amount is tried again next time.
    logger.warn('NCM cash check failed', { orderId, error: errorText(error) });
  }
}

export async function refreshNcmShipment(orderId: string) {
  try {
    await syncNcmShipment(orderId);
  } catch (error) {
    if (error instanceof AppError) throw error;
    logger.warn('NCM status check failed', { orderId, error: errorText(error) });
    throw new AppError(502, 'NCM_STATUS_UNAVAILABLE', 'Nepal Can Move did not return this parcel. Please try again in a moment.');
  }
  return repository.findByOrderId(orderId);
}

async function bookedParcel(orderId: string) {
  const shipment = await repository.findByOrderId(orderId);
  if (shipment?.bookingStatus !== ShipmentBookingStatus.booked || !shipment.carrierOrderId) throw new AppError(409, 'SHIPMENT_NOT_BOOKED', 'This order has no Nepal Can Move parcel to comment on');
  return shipment.carrierOrderId;
}

/** The comments on the parcel in NCM's own portal, read live and never stored here. */
export async function listNcmComments(orderId: string) {
  const carrierOrderId = await bookedParcel(orderId);
  try {
    return await fetchComments(carrierOrderId);
  } catch (error) {
    if (error instanceof AppError) throw error;
    logger.warn('NCM comments could not be read', { orderId, error: errorText(error) });
    throw new AppError(502, 'NCM_COMMENTS_UNAVAILABLE', 'The comments could not be read from Nepal Can Move. Try again in a moment.');
  }
}

/** Writes a comment for NCM's staff, such as a request to change the cash to collect. */
export async function addNcmComment(orderId: string, staffId: string, comment: string) {
  const carrierOrderId = await bookedParcel(orderId);
  try {
    await createComment(carrierOrderId, comment);
  } catch (error) {
    if (error instanceof AppError) throw error;
    logger.warn('NCM comment failed', { orderId, carrierOrderId, error: errorText(error) });
    if (error instanceof NcmRejectedError) throw new AppError(502, 'NCM_COMMENT_REJECTED', `Nepal Can Move did not take the comment: ${error.message}. Copy it and add it in the NCM portal.`);
    throw new AppError(502, 'NCM_COMMENT_UNCONFIRMED', 'Nepal Can Move did not answer, so the comment may or may not be there. Check the comments before sending it again, or add it in the NCM portal.');
  }
  logger.info('Comment sent to NCM', { orderId, carrierOrderId, staffId });
}

function text(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * Records an NCM webhook and returns the orders it concerns. It never settles
 * an order by itself: "Delivered" is sent for returns too, so the caller
 * follows up with syncNcmShipment. Parcels booked by hand in the NCM portal
 * are ignored until an Admin links them to their order (linkNcmShipment).
 */
export async function recordNcmWebhook(body: unknown): Promise<string[]> {
  const input: WebhookInput = body && typeof body === 'object' ? body : {};
  const ids = [...new Set((Array.isArray(input.order_ids) ? input.order_ids as unknown[] : [input.order_id])
    .filter((id): id is string | number => typeof id === 'string' || typeof id === 'number')
    .map(String)
    .filter(Boolean))];
  const status = text(input.status) ?? text(input.event);
  const event = text(input.event) ?? text(input.status);
  if (!ids.length || !status || !event) throw new AppError(400, 'INVALID_NCM_WEBHOOK', 'Webhook payload is missing an order reference or carrier state');
  if (input.test) return [];
  const timestamp = text(input.timestamp);
  const occurredAt = timestamp && !Number.isNaN(Date.parse(timestamp)) ? new Date(timestamp) : null;
  const orderIds: string[] = [];
  for (const carrierOrderId of ids) {
    const shipment = await repository.findByCarrierOrderId(carrierOrderId);
    if (!shipment) continue;
    orderIds.push(shipment.orderId);
    const payloadHash = createHash('sha256').update(JSON.stringify({ carrierOrderId, status, event, timestamp })).digest('hex');
    try {
      await repository.addEvent({ shipmentId: shipment.id, event, status, occurredAt, payloadHash, rawPayload: input as Prisma.InputJsonValue, isTest: false });
    } catch (error) {
      // NCM may deliver the same webhook twice.
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error;
    }
  }
  return orderIds;
}

export async function syncOrders(orderIds: string[]) {
  for (const orderId of orderIds) {
    try {
      await syncNcmShipment(orderId);
    } catch (error) {
      // The periodic check tries again.
      logger.warn('NCM status check failed', { orderId, error: errorText(error) });
    }
  }
}

export async function syncShipmentsInTransit() {
  if (!ncmConfigured()) return;
  await syncOrders((await repository.findShipmentsInTransit(SYNC_BATCH)).map((shipment) => shipment.orderId));
}

/** NCM does not retry a webhook that fails, so parcels are also checked on a timer. */
export function startShipmentSync() {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await syncShipmentsInTransit();
    } catch (error) {
      logger.warn('NCM shipment check failed', { error: errorText(error) });
    } finally {
      running = false;
    }
  };
  void run();
  const timer = setInterval(() => { void run(); }, SYNC_INTERVAL_MS);
  timer.unref();
  return () => { clearInterval(timer); };
}
