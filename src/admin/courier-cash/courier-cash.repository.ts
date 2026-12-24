import { OrderPaymentStatus, OrderStatus, Prisma, WebPaymentMethod } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';

const LIST_LIMIT = 200;
const cashOrder = { posSaleId: null, paymentMethod: WebPaymentMethod.cod, codCollectionAmount: { gt: 0 } } satisfies Prisma.OrderWhereInput;
/** Delivered, so the customer has paid the courier. */
const collected = { ...cashOrder, status: OrderStatus.delivered } satisfies Prisma.OrderWhereInput;

async function total(where: Prisma.OrderWhereInput) {
  const result = await prisma.order.aggregate({ where, _count: true, _sum: { codCollectionAmount: true } });
  return { orders: result._count, amount: Number((result._sum.codCollectionAmount ?? new Prisma.Decimal(0)).toFixed(2)) };
}

export async function summary() {
  const [due, onTheWay] = await Promise.all([
    total({ ...collected, codReceivedAt: null }),
    total({ ...cashOrder, paymentStatus: OrderPaymentStatus.paid, status: { in: [OrderStatus.confirmed, OrderStatus.packed, OrderStatus.shipped] } }),
  ]);
  return { due, onTheWay };
}

export function list(received: boolean) {
  return prisma.order.findMany({
    where: { ...collected, codReceivedAt: received ? { not: null } : null },
    select: {
      id: true, orderNumber: true, guestName: true, total: true, codCollectionAmount: true, createdAt: true, codReceivedAt: true,
      user: { select: { name: true } },
      codReceivedByStaff: { select: { name: true } },
      shipment: { select: { bookingStatus: true, carrierOrderId: true, carrierStatusAt: true } },
    },
    orderBy: received ? [{ codReceivedAt: 'desc' }, { id: 'desc' }] : [{ createdAt: 'asc' }, { id: 'asc' }],
    take: LIST_LIMIT,
  });
}

export function mark(orderIds: string[], received: boolean, staffId: string) {
  // Orders already in that state keep their first date and name.
  return prisma.order.updateMany({
    where: { ...collected, id: { in: orderIds }, codReceivedAt: received ? null : { not: null } },
    data: received ? { codReceivedAt: new Date(), codReceivedByStaffId: staffId } : { codReceivedAt: null, codReceivedByStaffId: null },
  });
}
