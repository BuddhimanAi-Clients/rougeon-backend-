import { randomBytes } from 'node:crypto';
import {
  OrderPaymentStatus,
  OrderStatus,
  PaymentStatus,
  Prisma,
  ProductStatus,
  UserRole,
  WebPaymentMethod,
} from '@prisma/client';
import { AppError } from '../../shared/errors/app-error.js';
import type { CartOwner } from '../cart/cart.schemas.js';
import { paymentInstructions } from '../payments/payment-instructions.service.js';
import { findCompleteUserProfile } from '../../shared/customers/customer.service.js';
import { membershipSnapshot, quoteMembership } from '../../shared/membership/membership.service.js';
import { computeMembershipDiscount, type DiscountLineInput } from '../../shared/membership/discount.js';
import { memberAlternatives, priceVariant } from '../../shared/promotions/sale-pricing.js';
import { getActiveSales } from '../../shared/promotions/sale.service.js';
import { notifyOrderPlaced, pushWaitingNotifications } from '../../shared/notifications/notification.service.js';
import { splitPayment } from '../../shared/orders/payment-split.js';
import { quoteDelivery } from '../../shared/shipping/rates.service.js';
import type { CheckoutBody } from './checkout.schemas.js';
import * as checkoutRepository from './checkout.repository.js';

function createOrderNumber() {
  const date = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  return `WEB-${date}-${randomBytes(5).toString('hex').toUpperCase()}`;
}

function firstProductImage(images: Prisma.JsonValue) {
  if (!Array.isArray(images)) {
    return undefined;
  }
  return images.find((image): image is string => typeof image === 'string');
}

export async function checkout(owner: CartOwner, input: CheckoutBody) {
  // The courier is asked before the transaction opens: a slow NCM response
  // must never hold cart and stock locks.
  let requestedBranch: string | null = null;
  if ('guest' in input) {
    requestedBranch = input.guest.ncmBranch ?? null;
  } else if ('userId' in owner) {
    const address = await checkoutRepository.findAddressBranch(owner.userId, input.shippingAddressId);
    if (!address) {
      throw new AppError(404, 'ADDRESS_NOT_FOUND', 'Address was not found');
    }
    requestedBranch = address.ncmBranch;
  }
  const deliveryQuote = await quoteDelivery(requestedBranch, input.deliveryType);

  const result = await checkoutRepository.runCheckoutTransaction(async (transaction) => {
    const cart = await checkoutRepository.findCart(transaction, owner);
    if (!cart) {
      throw new AppError(422, 'EMPTY_CART', 'Cart is empty');
    }
    await checkoutRepository.lockCart(transaction, cart.id);
    const cartState = await checkoutRepository.findCartState(transaction, cart.id);
    if (!cartState || cartState.items.length === 0) {
      throw new AppError(422, 'EMPTY_CART', 'Cart is empty');
    }

    let delivery: {
      userId?: string;
      customerProfileId?: string;
      guestSessionId?: string;
      shippingAddressId?: string;
      guestName: string;
      guestEmail?: string;
      guestPhone: string;
      guestFullAddress: string;
      guestCity: string;
    };

    let membershipDiscountPercent = new Prisma.Decimal(0);
    let membershipTierSnapshot: Prisma.JsonObject | null = null;
    if ('userId' in owner) {
      if (!('shippingAddressId' in input)) {
        throw new AppError(
          400,
          'SHIPPING_ADDRESS_REQUIRED',
          'Authenticated checkout requires shippingAddressId',
        );
      }
      const [user, address] = await Promise.all([
        checkoutRepository.findUser(transaction, owner.userId),
        checkoutRepository.findAddress(
          transaction,
          owner.userId,
          input.shippingAddressId,
        ),
      ]);
      if (!user || !user.isActive || user.role !== UserRole.customer) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      if (!address) {
        throw new AppError(404, 'ADDRESS_NOT_FOUND', 'Address was not found');
      }
      if ((address.ncmBranch ?? null) !== requestedBranch) {
        throw new AppError(409, 'ADDRESS_CHANGED', 'Your address changed. Please review delivery and try again.');
      }
      // Without a finished membership there is no discount yet, but the order still counts once it is paid.
      const profile = await findCompleteUserProfile(transaction, owner.userId);
      if (profile) {
        const membership = await quoteMembership(transaction, profile.id);
        membershipDiscountPercent = membership.discountPercent;
        membershipTierSnapshot = membershipSnapshot(membership.tier);
      }
      delivery = {
        userId: owner.userId,
        ...(profile ? { customerProfileId: profile.id } : {}),
        shippingAddressId: address.id,
        guestName: user.name,
        guestPhone: address.phone,
        guestFullAddress: address.fullAddress,
        guestCity: address.city,
      };
    } else {
      if (!('guest' in input)) {
        throw new AppError(
          400,
          'GUEST_DELIVERY_REQUIRED',
          'Guest checkout requires delivery details',
        );
      }
      delivery = {
        guestSessionId: owner.sessionId,
        guestName: input.guest.name,
        ...(input.guest.email ? { guestEmail: input.guest.email.toLowerCase() } : {}),
        guestPhone: input.guest.phone,
        guestFullAddress: input.guest.fullAddress,
        guestCity: input.guest.city,
      };
    }

    const orderItems: Array<Prisma.OrderItemUncheckedCreateWithoutOrderInput & { price: Prisma.Decimal; membershipDiscountEligible: boolean }> = [];
    const membershipLines: DiscountLineInput[] = [];
    const sales = await getActiveSales('web', { client: transaction });
    for (const item of cartState.items) {
      if (item.variant.archivedAt || item.variant.product.status !== ProductStatus.active) {
        throw new AppError(
          409,
          'PRODUCT_NOT_SELLABLE',
          `${item.variant.product.name} is no longer available`,
        );
      }
      if (item.variant.stockQty < item.qty) {
        throw new AppError(
          409,
          'INSUFFICIENT_STOCK',
          `Insufficient stock for ${item.variant.sku}`,
        );
      }
      const { price, originalPrice, sale } = priceVariant(sales, item.variant);
      const eligible = item.variant.product.membershipDiscountEligible;
      membershipLines.push({ price, qty: item.qty, eligible, originalPrice: sale?.stackWithMembership ? null : originalPrice, alternatives: memberAlternatives(sales, item.variant) });
      orderItems.push({
        variantId: item.variant.id,
        productName: item.variant.product.name,
        productImageUrl: firstProductImage(item.variant.product.images) ?? null,
        variantSku: item.variant.sku,
        variantSize: item.variant.size,
        variantColor: item.variant.color,
        qty: item.qty,
        price,
        originalPrice,
        saleName: sale?.name ?? null,
        membershipDiscountEligible: eligible,
      });
    }

    // The tier percentage only reaches products an administrator left eligible.
    const discount = computeMembershipDiscount(membershipLines, membershipDiscountPercent);
    orderItems.forEach((item, index) => { item.discountAmount = discount.lineDiscounts[index] ?? new Prisma.Decimal(0); });
    const subtotal = discount.subtotal;
    if (input.expectedSubtotal !== undefined && !subtotal.equals(input.expectedSubtotal)) {
      throw new AppError(409, 'PRICES_CHANGED', 'Prices in your bag have changed. Please review your bag and try again.');
    }
    const merchandiseDiscount = discount.discount;
    if (merchandiseDiscount.isZero()) membershipDiscountPercent = new Prisma.Decimal(0);
    const discountedMerchandise = subtotal.minus(merchandiseDiscount);
    const shippingDeliveryFee = deliveryQuote.deliveryFee;
    const shippingPickupFee = deliveryQuote.pickupFee;
    const shippingFee = deliveryQuote.total;
    const qrConfiguration = await checkoutRepository.findActivePaymentQrConfiguration(transaction);
    if (!qrConfiguration) {
      throw new AppError(503, 'PAYMENT_CONFIGURATION_UNAVAILABLE', 'Online payment instructions are not configured. Please try again later.');
    }
    const paymentMethod = input.paymentMethod;
    const { total, advancePercent: codMerchandiseAdvancePercent, advance: advancePaymentAmount, collection: codCollectionAmount } = splitPayment({
      paymentMethod, merchandise: discountedMerchandise, shippingFee, advancePercent: qrConfiguration.codMerchandiseAdvancePercent,
    });
    const order = await checkoutRepository.createOrder(transaction, {
      orderNumber: createOrderNumber(),
      status: OrderStatus.pending,
      subtotal,
      merchandiseDiscount,
      membershipDiscountPercent,
      ...(membershipTierSnapshot ? { membershipTierSnapshot } : {}),
      shippingFee,
      shippingDeliveryFee,
      shippingPickupFee,
      shippingBranch: deliveryQuote.branch,
      shippingDeliveryType: deliveryQuote.deliveryType,
      total,
      advancePaymentAmount,
      codCollectionAmount,
      codMerchandiseAdvancePercent,
      paymentMethod: paymentMethod === 'cod' ? WebPaymentMethod.cod : WebPaymentMethod.qr,
      paymentStatus: OrderPaymentStatus.unpaid,
      ...delivery,
      items: { create: orderItems },
      payments: {
        create: {
          method: WebPaymentMethod.qr,
          status: PaymentStatus.awaiting_proof,
          amount: advancePaymentAmount,
          qrConfigurationId: qrConfiguration.id,
        },
      },
    });
    await checkoutRepository.clearCart(transaction, cart.id);
    await notifyOrderPlaced(transaction, order);

    const payment = order.payments[0]!;
    return {
      order: {
        id: order.id,
        orderNumber: order.orderNumber,
        status: order.status,
        paymentStatus: order.paymentStatus,
        paymentMethod: order.paymentMethod,
        subtotal: order.subtotal.toFixed(2),
        merchandiseDiscount: order.merchandiseDiscount.toFixed(2),
        membershipDiscountPercent: order.membershipDiscountPercent.toFixed(2),
        shippingFee: order.shippingFee.toFixed(2),
        shippingDeliveryFee: order.shippingDeliveryFee.toFixed(2),
        shippingPickupFee: order.shippingPickupFee.toFixed(2),
        shippingBranch: order.shippingBranch,
        shippingDeliveryType: order.shippingDeliveryType,
        total: order.total.toFixed(2),
        advancePaymentAmount: order.advancePaymentAmount.toFixed(2),
        codCollectionAmount: order.codCollectionAmount.toFixed(2),
        codMerchandiseAdvancePercent: order.codMerchandiseAdvancePercent.toFixed(2),
        createdAt: order.createdAt,
      },
      payment: {
        id: payment.id,
        status: payment.status,
        amount: payment.amount.toFixed(2),
        createdAt: payment.createdAt,
      },
      paymentInstructions: paymentInstructions({ ...order, total: advancePaymentAmount }, qrConfiguration),
    };
  });
  void pushWaitingNotifications();
  return result;
}
