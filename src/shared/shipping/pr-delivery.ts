import { randomBytes } from 'node:crypto';
import { OrderPaymentStatus, OrderStatus, Prisma, WebPaymentMethod } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';
import { normalizeNepalPhone } from '../customers/customer.service.js';
import type { DeliveryType } from './delivery-types.js';
import { quoteDelivery } from './rates.service.js';

/**
 * A PR giveaway the cashier sends by courier. It becomes an order linked to
 * the POS sale, so an Admin packs, books and follows it like any website
 * order. The receiver pays nothing; the courier fees on it are the store's cost.
 */
export type PrDeliveryInput = {
  name: string;
  phone: string;
  address: string;
  branch: string;
  deliveryType: DeliveryType;
};

/** Checks the receiver's details and asks the courier for the fee. Call it outside a transaction. */
export async function resolvePrDelivery(input: PrDeliveryInput) {
  const phone = normalizeNepalPhone(input.phone);
  const quote = await quoteDelivery(input.branch, input.deliveryType);
  return {
    guestName: input.name,
    guestPhone: phone,
    guestFullAddress: input.address,
    shippingBranch: quote.branch,
    shippingDeliveryType: quote.deliveryType,
    shippingDeliveryFee: quote.deliveryFee,
    shippingPickupFee: quote.pickupFee,
  };
}

export type ResolvedPrDelivery = Awaited<ReturnType<typeof resolvePrDelivery>>;

export const prDeliverySelect = {
  id: true,
  orderNumber: true,
  status: true,
  guestName: true,
  guestPhone: true,
  guestFullAddress: true,
  shippingBranch: true,
  shippingDeliveryType: true,
  shipment: { select: { bookingStatus: true, carrierOrderId: true, carrierStatus: true } },
} satisfies Prisma.OrderSelect;

type PrDeliveryRecord = Prisma.OrderGetPayload<{ select: typeof prDeliverySelect }>;

/** What the till shows about a parcel. */
export function serializePrDelivery(delivery: PrDeliveryRecord | null) {
  if (!delivery) return null;
  return {
    orderNumber: delivery.orderNumber,
    status: delivery.status,
    name: delivery.guestName,
    phone: delivery.guestPhone,
    address: delivery.guestFullAddress,
    branch: delivery.shippingBranch,
    deliveryType: delivery.shippingDeliveryType,
    trackingId: delivery.shipment?.bookingStatus === 'booked' ? delivery.shipment.carrierOrderId : null,
    carrierStatus: delivery.shipment?.bookingStatus === 'booked' ? delivery.shipment.carrierStatus : null,
  };
}

type PrSaleItem = {
  variantId: string;
  productName: string;
  productImageUrl: string | null;
  variantSku: string;
  variantSize: string;
  variantColor: string;
  qty: number;
  price: Prisma.Decimal;
  originalPrice: Prisma.Decimal | null;
  saleName: string | null;
  membershipDiscountEligible: boolean;
};

/** The POS sale has already taken the stock, so the order starts as confirmed: ready to pack. */
export function createPrDeliveryOrder(
  transaction: Prisma.TransactionClient,
  sale: { id: string; subtotal: Prisma.Decimal; items: PrSaleItem[] },
  delivery: ResolvedPrDelivery,
) {
  const date = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  return transaction.order.create({
    data: {
      ...delivery,
      orderNumber: `PR-${date}-${randomBytes(5).toString('hex').toUpperCase()}`,
      posSaleId: sale.id,
      status: OrderStatus.confirmed,
      // Nothing is owed. There is no payment row, so it never counts as a sale.
      paymentMethod: WebPaymentMethod.qr,
      paymentStatus: OrderPaymentStatus.paid,
      subtotal: sale.subtotal,
      merchandiseDiscount: sale.subtotal,
      shippingFee: 0,
      total: 0,
      items: { create: sale.items.map((item) => ({
        variantId: item.variantId,
        productName: item.productName,
        productImageUrl: item.productImageUrl,
        variantSku: item.variantSku,
        variantSize: item.variantSize,
        variantColor: item.variantColor,
        qty: item.qty,
        price: item.price,
        originalPrice: item.originalPrice,
        saleName: item.saleName,
        membershipDiscountEligible: item.membershipDiscountEligible,
      })) },
    },
    select: prDeliverySelect,
  });
}

const RECEIVER_LIMIT = 6;

/** People PR parcels went to before, latest details first, so nobody types an address twice. */
export async function findPrReceivers(search: string | undefined) {
  const contains = search ? { contains: search, mode: 'insensitive' as const } : undefined;
  const rows = await prisma.order.findMany({
    where: {
      posSaleId: { not: null },
      ...(contains ? { OR: [{ guestName: contains }, { guestPhone: contains }, { posSale: { is: { prRecipient: contains } } }] } : {}),
    },
    select: { guestName: true, guestPhone: true, guestFullAddress: true, shippingBranch: true, shippingDeliveryType: true, posSale: { select: { prRecipient: true } } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 60,
  });
  const byPhone = new Map(rows.toReversed().map((row) => [row.guestPhone, row]));
  return rows.filter((row) => byPhone.get(row.guestPhone) === row).slice(0, RECEIVER_LIMIT).map((row) => ({
    recipient: row.posSale?.prRecipient ?? row.guestName,
    name: row.guestName,
    phone: row.guestPhone,
    address: row.guestFullAddress,
    branch: row.shippingBranch,
    deliveryType: row.shippingDeliveryType,
  }));
}
