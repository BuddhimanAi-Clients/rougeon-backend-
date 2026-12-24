import type { ListCourierCashQuery, MarkCourierCashBody } from './courier-cash.schemas.js';
import * as repository from './courier-cash.repository.js';

export const summary = repository.summary;

/** Cash customers handed to the courier: what the store is still waiting for, or what already came in. */
export async function list(query: ListCourierCashQuery) {
  const [totals, rows] = await Promise.all([repository.summary(), repository.list(query.view === 'received')]);
  return {
    summary: totals,
    data: rows.map(({ user, shipment, codReceivedByStaff, guestName, codCollectionAmount, total, ...order }) => ({
      ...order,
      customer: user?.name ?? guestName,
      total: Number(total),
      amount: Number(codCollectionAmount),
      receivedBy: codReceivedByStaff?.name ?? null,
      // Empty when the parcel was sent without Nepal Can Move.
      trackingId: shipment?.bookingStatus === 'booked' ? shipment.carrierOrderId : null,
      deliveredAt: shipment?.bookingStatus === 'booked' ? shipment.carrierStatusAt : null,
    })),
  };
}

export async function mark(staffId: string, input: MarkCourierCashBody) {
  const { count } = await repository.mark(input.orderIds, input.received, staffId);
  return { changed: count, summary: await repository.summary() };
}
