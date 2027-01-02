import { randomBytes } from 'node:crypto';
import { OrderPaymentStatus, OrderStatus, PaymentStatus, Prisma, ProductStatus, WebPaymentMethod } from '@prisma/client';
import { logger } from '../../configs/logger.config.js';
import { normalizeNepalPhone } from '../../shared/customers/customer.service.js';
import { findOrCreateOrderCustomer } from '../../shared/customers/order-customer.service.js';
import { AppError } from '../../shared/errors/app-error.js';
import { discountOff, type DiscountInput } from '../../shared/orders/manual-discount.js';
import { splitPayment, splitReceived } from '../../shared/orders/payment-split.js';
import { priceVariant } from '../../shared/promotions/sale-pricing.js';
import { getActiveSales } from '../../shared/promotions/sale.service.js';
import { SELF_PICKUP } from '../../shared/shipping/delivery-types.js';
import { quoteDelivery } from '../../shared/shipping/rates.service.js';
import { bookNcmShipment } from '../../shared/shipping/shipping.service.js';
import * as orderRepository from './orders-admin.repository.js';
import { confirmPaymentInTransaction, getOrder } from './orders-admin.service.js';
import type { SocialOrderBody, SocialOrderPreviewBody } from './social-order.schemas.js';

// The weight the order page also starts with.
const DEFAULT_WEIGHT_GRAMS = 500;

function createOrderNumber() {
  const date = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  return `SOC-${date}-${randomBytes(5).toString('hex').toUpperCase()}`;
}

function firstImage(images: Prisma.JsonValue) {
  return Array.isArray(images) ? images.find((image): image is string => typeof image === 'string') ?? null : null;
}

/** Today's website prices, running offers included, and what is missing from stock. */
async function priceItems(transaction: Prisma.TransactionClient, items: SocialOrderBody['items']) {
  const variants = new Map((await orderRepository.findVariantsForOrder(transaction, items.map((item) => item.variantId))).map((variant) => [variant.id, variant]));
  const sales = await getActiveSales('web', { client: transaction });
  const lines = items.map(({ variantId, qty }) => {
    const variant = variants.get(variantId);
    if (!variant) throw new AppError(404, 'VARIANT_NOT_FOUND', 'A product in this order was not found');
    if (variant.archivedAt || variant.product.status !== ProductStatus.active) throw new AppError(409, 'PRODUCT_NOT_SELLABLE', `${variant.product.name} is no longer for sale. Remove it from the order.`);
    const { price, originalPrice, sale } = priceVariant(sales, variant);
    return { variant, qty, price, originalPrice, saleName: sale?.name ?? null, lineTotal: price.mul(qty) };
  });
  const problems = lines.filter(({ variant, qty }) => variant.stockQty < qty).map(({ variant }) => ({
    variantId: variant.id,
    message: `${variant.product.name} ${variant.size} / ${variant.color}: ${variant.stockQty > 0 ? `only ${variant.stockQty} in stock` : 'none left in stock'}`,
  }));
  return { lines, problems, subtotal: lines.reduce((sum, line) => sum.plus(line.lineTotal), new Prisma.Decimal(0)) };
}

/** What the Admin takes off the goods, after any running offer. */
function takeOff(discount: DiscountInput | undefined, subtotal: Prisma.Decimal) {
  const none = { percent: new Prisma.Decimal(0), amount: new Prisma.Decimal(0), problem: null };
  if (!discount) return none;
  const off = discountOff(discount, subtotal);
  if (off.amount.gt(subtotal)) return { ...none, problem: `The discount is more than the products cost (Rs ${subtotal.toFixed(2)}).` };
  return { ...off, problem: null };
}

/** Full payment needs no advance percentage; cash on delivery uses the website's. */
async function paymentSettings(transaction: Prisma.TransactionClient, paymentMethod: 'qr' | 'cod') {
  const configuration = await orderRepository.findActiveQrConfiguration(transaction);
  if (!configuration && paymentMethod === 'cod') throw new AppError(503, 'PAYMENT_CONFIGURATION_UNAVAILABLE', 'Add a payment QR under Payment settings first. The cash on delivery advance is set there.');
  return { qrConfigurationId: configuration?.id ?? null, advancePercent: configuration?.codMerchandiseAdvancePercent ?? new Prisma.Decimal(0) };
}

/** The courier's fee, or nothing when the customer collects. Null while no area is chosen. */
async function quoteFor({ deliveryType, branch }: Pick<SocialOrderPreviewBody, 'deliveryType' | 'branch'>) {
  if (deliveryType === SELF_PICKUP) {
    const none = new Prisma.Decimal(0);
    return { branch: null, deliveryType, deliveryFee: none, pickupFee: none, total: none };
  }
  return branch ? quoteDelivery(branch, deliveryType) : null;
}

/** Everything the form shows before the order exists. Nothing is saved. */
export async function previewSocialOrder(input: SocialOrderPreviewBody) {
  const quote = await quoteFor(input);
  return orderRepository.runOrderTransaction(async (transaction) => {
    const priced = await priceItems(transaction, input.items);
    const { advancePercent } = await paymentSettings(transaction, input.paymentMethod);
    const discount = takeOff(input.discount, priced.subtotal);
    const split = quote && splitPayment({ paymentMethod: input.paymentMethod, merchandise: priced.subtotal.minus(discount.amount), shippingFee: quote.total, advancePercent });
    return {
      lines: priced.lines.map((line) => ({
        variantId: line.variant.id, price: line.price.toFixed(2), originalPrice: line.originalPrice?.toFixed(2) ?? null, saleName: line.saleName,
        lineTotal: line.lineTotal.toFixed(2), stockQty: line.variant.stockQty,
      })),
      problems: priced.problems,
      subtotal: priced.subtotal.toFixed(2),
      discount: { percent: discount.percent.toFixed(2), amount: discount.amount.toFixed(2), problem: discount.problem },
      advancePercent: advancePercent.toFixed(2),
      delivery: quote && split && { fee: quote.total.toFixed(2), deliveryType: quote.deliveryType, total: split.total.toFixed(2), payNow: split.advance.toFixed(2), payCourier: split.collection.toFixed(2) },
    };
  });
}

async function saveOrder(adminId: string, input: SocialOrderBody) {
  const phone = normalizeNepalPhone(input.customer.phone);
  // Asked before the transaction: a slow courier must not hold stock locks.
  const quote = await quoteFor(input);
  if (!quote) throw new AppError(422, 'DELIVERY_AREA_REQUIRED', 'Choose the delivery area');
  return orderRepository.runOrderTransaction(async (transaction) => {
    // Before the order is written: its items refer to these rows, and two orders
    // for the last piece would otherwise block each other.
    await orderRepository.lockVariants(transaction, input.items.map((item) => item.variantId));
    const { lines, problems, subtotal } = await priceItems(transaction, input.items);
    if (problems.length) throw new AppError(409, 'INSUFFICIENT_STOCK', problems.map((problem) => problem.message).join('. '));
    const { qrConfigurationId, advancePercent } = await paymentSettings(transaction, input.paymentMethod);
    const discount = takeOff(input.discount, subtotal);
    if (discount.problem) throw new AppError(422, 'DISCOUNT_TOO_LARGE', discount.problem);
    const asked = splitPayment({ paymentMethod: input.paymentMethod, merchandise: subtotal.minus(discount.amount), shippingFee: quote.total, advancePercent });
    if (!asked.total.equals(input.expectedTotal)) throw new AppError(409, 'PRICES_CHANGED', 'The price or delivery fee just changed. Check the new total with the customer and try again.');
    const split = input.amountReceived ? splitReceived(asked, input.paymentMethod, new Prisma.Decimal(input.amountReceived)) : { ...asked, paymentMethod: input.paymentMethod };
    // Found or made here, so a wrong date of birth stops the form. Confirming the payment counts the order.
    const profile = await findOrCreateOrderCustomer(transaction, input.customer);
    const { id } = await orderRepository.createOrder(transaction, {
      customerProfileId: profile?.id ?? null,
      orderNumber: createOrderNumber(),
      requestId: input.requestId,
      source: input.source,
      sourceHandle: input.sourceHandle ?? null,
      staffNote: input.staffNote ?? null,
      createdByStaffId: adminId,
      status: OrderStatus.pending,
      paymentStatus: OrderPaymentStatus.unpaid,
      paymentMethod: split.paymentMethod === 'cod' ? WebPaymentMethod.cod : WebPaymentMethod.qr,
      subtotal,
      manualDiscountPercent: discount.percent,
      manualDiscountAmount: discount.amount,
      manualDiscountReason: input.discount?.reason ?? null,
      shippingFee: quote.total,
      shippingDeliveryFee: quote.deliveryFee,
      shippingPickupFee: quote.pickupFee,
      shippingBranch: quote.branch,
      shippingDeliveryType: quote.deliveryType,
      total: split.total,
      advancePaymentAmount: split.advance,
      codCollectionAmount: split.collection,
      codMerchandiseAdvancePercent: split.advancePercent,
      guestName: input.customer.name,
      guestPhone: phone,
      guestEmail: input.customer.email?.toLowerCase() ?? null,
      guestFullAddress: input.customer.address ?? null,
      guestCity: quote.branch,
      items: { create: lines.map(({ variant, qty, price, originalPrice, saleName }) => ({
        variantId: variant.id, productName: variant.product.name, productImageUrl: firstImage(variant.product.images), variantSku: variant.sku, variantSize: variant.size, variantColor: variant.color,
        qty, price, originalPrice, saleName, membershipDiscountEligible: variant.product.membershipDiscountEligible,
      })) },
      payments: { create: { method: WebPaymentMethod.qr, status: PaymentStatus.pending_verification, amount: split.advance, qrConfigurationId } },
    });
    // The same step as confirming a website payment: stock, status and email.
    await confirmPaymentInTransaction(transaction, id, adminId);
    if (input.bookNow) await orderRepository.updateOrderInTransaction(transaction, id, { status: OrderStatus.packed });
    return id;
  });
}

/** An order agreed in chat or by phone. From here it is handled like a website order. */
export async function createSocialOrder(adminId: string, input: SocialOrderBody) {
  const saved = async () => {
    const existing = await orderRepository.findOrderByRequestId(input.requestId);
    return existing && { order: await getOrder(existing.id), bookingError: null };
  };
  const earlier = await saved();
  if (earlier) return earlier;
  let id: string;
  try {
    id = await saveOrder(adminId, input);
  } catch (error) {
    // The same request arrived twice at once; the other one made the order.
    const twin = error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002' ? await saved() : null;
    if (twin) return twin;
    throw error;
  }
  let bookingError: string | null = null;
  if (input.bookNow) {
    try {
      await bookNcmShipment(id, { weightGrams: DEFAULT_WEIGHT_GRAMS });
    } catch (error) {
      // The order stands; the courier can be booked again from its page.
      logger.warn('Courier booking after a social order failed', { orderId: id, error: error instanceof Error ? error.message : 'unknown' });
      bookingError = error instanceof AppError ? error.message : 'The courier could not be booked. Try again from the order page.';
    }
  }
  return { order: await getOrder(id), bookingError };
}
