import { OrderStatus, Prisma, ShipmentBookingStatus } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';
import { replacementFacts } from '../orders/returns.js';

export function runTransaction<T>(operation: (tx: Prisma.TransactionClient) => Promise<T>) { return prisma.$transaction(operation); }

export function lockOrder(tx: Prisma.TransactionClient, orderId: string) {
  return tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT "id" FROM "orders" WHERE "id" = ${orderId} FOR UPDATE`);
}

export function orderForBooking(tx: Prisma.TransactionClient, id: string) {
  return tx.order.findUnique({ where: { id }, include: { shipment: true, replacementFor: replacementFacts } });
}

/** An order keeps one shipment row, so a retry reuses the failed one. */
export function savePendingShipment(tx: Prisma.TransactionClient, orderId: string, data: Omit<Prisma.ShipmentUncheckedCreateInput, 'orderId'>) {
  const pending = { ...data, bookingStatus: ShipmentBookingStatus.pending, bookingError: null, carrierOrderId: null, carrierStatus: null, carrierStatusAt: null, linkedByHand: false };
  return tx.shipment.upsert({ where: { orderId }, create: { ...pending, orderId }, update: pending });
}

export function failShipment(id: string, bookingError: string) {
  return prisma.shipment.update({ where: { id }, data: { bookingStatus: ShipmentBookingStatus.failed, bookingError } });
}

export function completeBooking(tx: Prisma.TransactionClient, id: string, carrierOrderId: string) {
  return tx.shipment.update({ where: { id }, data: { bookingStatus: ShipmentBookingStatus.booked, carrierOrderId, bookingError: null } });
}

export function findByCarrierOrderId(carrierOrderId: string) {
  return prisma.shipment.findUnique({ where: { carrierOrderId }, select: { id: true, orderId: true } });
}

export async function orderNumber(orderId: string) {
  return (await prisma.order.findUnique({ where: { id: orderId }, select: { orderNumber: true } }))?.orderNumber ?? null;
}

export function findByOrderId(orderId: string) {
  return prisma.shipment.findUnique({ where: { orderId } });
}

/** Parcels still travelling, least recently checked first. */
export function findShipmentsInTransit(take: number) {
  return prisma.shipment.findMany({
    where: { bookingStatus: ShipmentBookingStatus.booked, carrierOrderId: { not: null }, order: { status: OrderStatus.shipped } },
    select: { orderId: true },
    orderBy: { updatedAt: 'asc' },
    take,
  });
}

export function shipmentWithOrder(tx: Prisma.TransactionClient, orderId: string) {
  return tx.shipment.findUnique({ where: { orderId }, include: { order: { include: { user: true, customerProfile: true, items: true } } } });
}

export function addEvent(data: Prisma.ShipmentEventUncheckedCreateInput) {
  return prisma.shipmentEvent.create({ data });
}

export async function replaceEvents(tx: Prisma.TransactionClient, shipmentId: string, events: Prisma.ShipmentEventCreateManyInput[]) {
  await tx.shipmentEvent.deleteMany({ where: { shipmentId } });
  await tx.shipmentEvent.createMany({ data: events });
}

export function updateShipment(tx: Prisma.TransactionClient, id: string, data: Prisma.ShipmentUpdateInput) {
  return tx.shipment.update({ where: { id }, data });
}

export function orderCash(orderId: string) {
  return prisma.order.findUnique({ where: { id: orderId }, select: { paymentMethod: true, codCollectionAmount: true } });
}

export function updateCollection(carrierOrderId: string, collectionAmount: Prisma.Decimal) {
  return prisma.shipment.updateMany({ where: { carrierOrderId }, data: { collectionAmount } });
}
