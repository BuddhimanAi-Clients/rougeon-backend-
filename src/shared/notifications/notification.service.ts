import { AdminNotificationKind, OrderStatus, PaymentStatus, Prisma, UserRole } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';
import { logger } from '../../configs/logger.config.js';
import { sendPush } from './push.service.js';

/**
 * Tells the Admins that an order needs them. The row is written with the
 * order, so an alert can never be lost or be about an order that was not saved.
 * Pushing happens after that: a slow push service never holds up a customer.
 */

const KEEP_DAYS = 30;
const PUSH_MAX_AGE_MS = 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 30_000;
const LIST_LIMIT = 40;

const rupees = (value: Prisma.Decimal) => `Rs ${Number(value.toFixed(2)).toLocaleString('en-IN')}`;
const pieces = (items: Array<{ qty: number }>) => {
  const total = items.reduce((sum, item) => sum + item.qty, 0);
  return `${total} ${total === 1 ? 'item' : 'items'}`;
};
const place = (branch: string | null) => (branch ? branch.toLowerCase().replace(/(^|[\s(-])[a-z]/g, (letter) => letter.toUpperCase()) : null);
const line = (...parts: Array<string | null | undefined>) => parts.filter(Boolean).join(' · ');

type OrderFacts = { id: string; guestName: string | null; total: Prisma.Decimal; shippingBranch: string | null; items: Array<{ qty: number }> };

export function notifyOrderPlaced(transaction: Prisma.TransactionClient, order: OrderFacts) {
  return transaction.adminNotification.create({ data: {
    kind: AdminNotificationKind.order_placed,
    orderId: order.id,
    title: `New order · ${rupees(order.total)}`,
    body: line(order.guestName, pieces(order.items), place(order.shippingBranch)),
  } });
}

export function notifyPaymentSubmitted(transaction: Prisma.TransactionClient, order: { id: string; guestName: string | null; advancePaymentAmount: Prisma.Decimal }) {
  return transaction.adminNotification.create({ data: {
    kind: AdminNotificationKind.payment_submitted,
    orderId: order.id,
    title: `Check payment · ${rupees(order.advancePaymentAmount)}`,
    body: `${order.guestName ?? 'The customer'} sent a payment screenshot`,
  } });
}

export function notifyPrParcel(transaction: Prisma.TransactionClient, order: { id: string; guestName: string | null; shippingBranch: string | null }, recipient: string | null, items: Array<{ qty: number }>) {
  return transaction.adminNotification.create({ data: {
    kind: AdminNotificationKind.pr_parcel,
    orderId: order.id,
    title: line('PR parcel to pack', recipient),
    body: line(order.guestName, pieces(items), place(order.shippingBranch)),
  } });
}

type ParcelFacts = { id: string; orderNumber: string; guestName: string | null; posSaleId: string | null; codCollectionAmount: Prisma.Decimal };

/** Nepal Can Move handed the parcel over, brought it back to the store, or cancelled its booking. */
export function notifyParcel(transaction: Prisma.TransactionClient, order: ParcelFacts, event: 'delivered' | 'returned' | 'cancelled') {
  const cash = !order.posSaleId && order.codCollectionAmount.gt(0);
  const { kind, title, body } = {
    delivered: {
      kind: AdminNotificationKind.parcel_delivered,
      title: cash ? `Delivered · ${rupees(order.codCollectionAmount)} collected` : 'Delivered',
      body: cash ? 'Nepal Can Move has the cash' : order.posSaleId ? 'The PR parcel arrived' : 'Already paid in full',
    },
    returned: { kind: AdminNotificationKind.parcel_returned, title: 'Parcel came back', body: 'Order cancelled, items back in stock' },
    cancelled: { kind: AdminNotificationKind.booking_cancelled, title: 'Courier booking cancelled', body: 'Book it again or cancel the order' },
  }[event];
  return transaction.adminNotification.create({ data: { kind, orderId: order.id, title, body: line(order.guestName, body, order.orderNumber) } });
}

/** What an Admin has not opened yet, newest per order. */
function visibleTo(user: { createdAt: Date }): Prisma.AdminNotificationWhereInput {
  const oldest = new Date(Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000);
  // Someone who became an Admin today does not start with a month of unread alerts.
  return { createdAt: { gte: user.createdAt > oldest ? user.createdAt : oldest } };
}

export async function countUnread(user: { id: string; createdAt: Date }) {
  const rows = await prisma.adminNotification.findMany({
    where: { ...visibleTo(user), reads: { none: { userId: user.id } } },
    distinct: ['orderId'],
    select: { orderId: true },
  });
  return rows.length;
}

/** Where the order stands now, so an alert someone else already dealt with says so. */
function stateOf(kind: AdminNotificationKind, order: { status: OrderStatus; posSaleId: string | null; payments: Array<{ status: PaymentStatus }> }) {
  if (order.status === OrderStatus.cancelled) return 'cancelled';
  if (kind === AdminNotificationKind.booking_cancelled && order.status === OrderStatus.packed) return 'to_book';
  if (order.status === OrderStatus.pending) return order.payments[0]?.status === PaymentStatus.pending_verification ? 'check_payment' : 'waiting_payment';
  return order.status === OrderStatus.confirmed ? 'to_pack' : 'done';
}

export async function listNotifications(user: { id: string; createdAt: Date }) {
  // One row per order: a payment screenshot moves its order to the top instead of adding a second row.
  const rows = await prisma.adminNotification.findMany({
    where: visibleTo(user),
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    distinct: ['orderId'],
    take: LIST_LIMIT,
    include: {
      order: { select: { orderNumber: true, status: true, posSaleId: true, payments: { select: { status: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1 } } },
      reads: { where: { userId: user.id }, select: { userId: true } },
    },
  });
  return {
    unread: await countUnread(user),
    items: rows.map((row) => ({
      id: row.id, kind: row.kind, title: row.title, body: row.body, createdAt: row.createdAt,
      orderId: row.orderId, orderNumber: row.order.orderNumber, state: stateOf(row.kind, row.order), read: row.reads.length > 0,
    })),
  };
}

/** Marks everything about one order, or everything, as read by this Admin only. */
export async function markRead(user: { id: string; createdAt: Date }, orderId?: string) {
  const rows = await prisma.adminNotification.findMany({
    where: { ...visibleTo(user), ...(orderId ? { orderId } : {}), reads: { none: { userId: user.id } } },
    select: { id: true },
  });
  await prisma.adminNotificationRead.createMany({ data: rows.map((row) => ({ notificationId: row.id, userId: user.id })), skipDuplicates: true });
  return { unread: await countUnread(user) };
}

async function pushOut(notification: { id: string; kind: AdminNotificationKind; title: string; body: string; orderId: string }) {
  // Claimed first, so two servers or a retry never alert twice.
  const claimed = await prisma.adminNotification.updateMany({ where: { id: notification.id, pushedAt: null }, data: { pushedAt: new Date() } });
  if (claimed.count === 0) return;
  const admins = await prisma.user.findMany({
    where: { role: UserRole.admin, isActive: true, pushSubscriptions: { some: {} } },
    select: { id: true, createdAt: true, pushSubscriptions: { select: { endpoint: true, p256dh: true, auth: true } } },
  });
  // The bell shows this as a label; a pushed alert has only its text.
  const body = notification.kind === AdminNotificationKind.order_placed ? `${notification.body}\nWaiting for their payment screenshot` : notification.body;
  await Promise.all(admins.map(async (admin) => {
    const unread = await countUnread(admin);
    await Promise.all(admin.pushSubscriptions.map((target) => sendPush(target, {
      title: notification.title, body, url: `/orders/${notification.orderId}`, tag: notification.orderId, unread,
    })));
  }));
}

let running: Promise<void> | null = null;
let again = false;

/** Pushes what is waiting. Safe to call at any time; call it after the order is saved. */
export function pushWaitingNotifications(): Promise<void> {
  if (running) { again = true; return running; }
  running = (async () => {
    do {
      again = false;
      const waiting = await prisma.adminNotification.findMany({
        // After an outage, an hour-old alert is only noise; it still waits in the bell.
        where: { pushedAt: null, createdAt: { gte: new Date(Date.now() - PUSH_MAX_AGE_MS) } },
        orderBy: { createdAt: 'asc' },
        take: 50,
        select: { id: true, kind: true, title: true, body: true, orderId: true },
      });
      await Promise.all(waiting.map(pushOut));
    } while (again);
  })()
    .catch((error: unknown) => { logger.warn('Admin alerts could not be pushed', { error: error instanceof Error ? error.message : 'unknown' }); })
    .finally(() => { running = null; });
  return running;
}

/** Picks up alerts a restart left behind, and clears old ones. */
export function startNotificationSweep() {
  const run = () => { void pushWaitingNotifications(); };
  const clean = () => {
    void prisma.adminNotification.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - 2 * KEEP_DAYS * 24 * 60 * 60 * 1000) } } }).catch(() => undefined);
  };
  run();
  clean();
  const timers = [setInterval(run, SWEEP_INTERVAL_MS), setInterval(clean, 24 * 60 * 60 * 1000)];
  timers.forEach((timer) => { timer.unref(); });
  return () => { timers.forEach((timer) => { clearInterval(timer); }); };
}
