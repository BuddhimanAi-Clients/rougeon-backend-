import { randomUUID } from 'node:crypto';
import { EmailKind, MembershipAccrualSource, Prisma, type PosPaymentMethod } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';
import { AppError } from '../../shared/errors/app-error.js';
import { paginatedResult } from '../../shared/http/pagination.js';
import { changeInventory } from '../../shared/inventory/inventory.service.js';
import {
  MAX_POS_ITEM_QUANTITY,
  MAX_POS_SALE_ITEMS,
} from './sales.constants.js';
import {
  createSaleWithItems,
  getByClientSaleId,
  getByClientSaleIdInTransaction,
  getById,
  getBySaleNumberInTransaction,
  getByStaffId,
  getStaffForSale,
  getVariantsForSale,
  lockOfflineSaleKey,
  lockSaleVariants,
  markSaleNeedsReview,
} from './sales.repository.js';
import type { ListSalesQuery } from './sales.schemas.js';
import { accrueMembership, membershipSnapshot, quoteMembership } from '../../shared/membership/membership.service.js';
import { computeMembershipDiscount, type DiscountLineInput } from '../../shared/membership/discount.js';
import { memberAlternatives, priceVariant } from '../../shared/promotions/sale-pricing.js';
import { getActiveSales } from '../../shared/promotions/sale.service.js';
import { createEmailOutbox } from '../../shared/email/email.service.js';
import { posReceiptEmail } from '../../shared/email/email-templates.js';
import { logger } from '../../configs/logger.config.js';
import { notifyPrParcel, pushWaitingNotifications } from '../../shared/notifications/notification.service.js';
import { createPrDeliveryOrder, resolvePrDelivery, serializePrDelivery, type PrDeliveryInput } from '../../shared/shipping/pr-delivery.js';
import { resolvePosPayment, type SplitInput } from './payment-split.js';

export type CreateSaleInput = {
  items: {
    variantId: string;
    qty: number;
  }[];
  paymentMethod: PosPaymentMethod;
  split?: SplitInput | undefined;
  customerProfileId?: string | undefined;
  applyMembershipDiscount?: boolean;
  discountWaiverReason?: string | undefined;
  expectedSubtotal?: string | undefined;
  /** The same id is the same attempt: it returns the sale already recorded. */
  requestId?: string | undefined;
  manualDiscount?: ManualDiscountInput | undefined;
};

export type ManualDiscountInput = {
  kind: 'discount' | 'pr';
  percent?: string | undefined;
  amount?: string | undefined;
  reason: string;
  recipient?: string | undefined;
  /** Only for PR: send it by courier instead of handing it over. */
  delivery?: PrDeliveryInput | undefined;
};

/**
 * Money taken off at the till after any member discount. A percentage is of
 * what is left after the member discount; an amount may not exceed it. A PR
 * giveaway takes everything off.
 */
export function manualDiscountFor(input: ManualDiscountInput | undefined, afterMember: Prisma.Decimal) {
  const zero = new Prisma.Decimal(0);
  if (!input) return { percent: zero, amount: zero };
  if (input.kind === 'pr') return { percent: new Prisma.Decimal(100), amount: afterMember };
  if (input.percent !== undefined) {
    const percent = new Prisma.Decimal(input.percent);
    return { percent, amount: afterMember.mul(percent).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP) };
  }
  const amount = new Prisma.Decimal(input.amount ?? 0);
  if (amount.gt(afterMember)) {
    throw new AppError(422, 'POS_DISCOUNT_TOO_LARGE', `The discount is more than the ticket total of Rs. ${afterMember.toFixed(2)}.`);
  }
  return { percent: afterMember.isZero() ? zero : amount.mul(100).div(afterMember).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP), amount };
}

export type CreateOfflineSaleInput = CreateSaleInput & {
  clientSaleId: string;
  occurredAt: Date;
};

type StoredSale = NonNullable<Awaited<ReturnType<typeof getByClientSaleId>>>;

type SaleCreationResult = {
  sale: StoredSale;
  replayed: boolean;
};

function validateSaleItems(items: CreateSaleInput['items']): void {
  if (items.length === 0 || items.length > MAX_POS_SALE_ITEMS) {
    throw new AppError(
      422,
      'INVALID_POS_SALE_SIZE',
      `A sale must contain between 1 and ${MAX_POS_SALE_ITEMS} items`,
    );
  }

  const variantIds = new Set<string>();

  for (const item of items) {
    if (
      !Number.isSafeInteger(item.qty) ||
      item.qty <= 0 ||
      item.qty > MAX_POS_ITEM_QUANTITY
    ) {
      throw new AppError(
        422,
        'INVALID_POS_SALE_QUANTITY',
        `Sale quantities must be integers between 1 and ${MAX_POS_ITEM_QUANTITY}`,
      );
    }

    if (variantIds.has(item.variantId)) {
      throw new AppError(
        422,
        'DUPLICATE_POS_SALE_VARIANT',
        'A variant may appear only once in a sale',
      );
    }

    variantIds.add(item.variantId);
  }
}

/** The number is unique, so building it from the request id makes a resent request recognisable. */
function generateSaleNumber(requestId: string = randomUUID()): string {
  return `SALE-${requestId.toUpperCase()}`;
}

function primaryProductImage(images: Prisma.JsonValue) {
  return Array.isArray(images) ? images.find((image): image is string => typeof image === 'string') ?? null : null;
}

function serializeSale(sale: StoredSale) {
  return {
    ...sale,
    delivery: serializePrDelivery(sale.delivery),
    subtotal: sale.subtotal.toFixed(2),
    merchandiseDiscount: sale.merchandiseDiscount.toFixed(2),
    membershipDiscountPercent: sale.membershipDiscountPercent.toFixed(2),
    membershipDiscountWaivedPercent: sale.membershipDiscountWaivedPercent.toFixed(2),
    membershipDiscountWaivedAmount: sale.membershipDiscountWaivedAmount.toFixed(2),
    manualDiscountPercent: sale.manualDiscountPercent.toFixed(2),
    manualDiscountAmount: sale.manualDiscountAmount.toFixed(2),
    total: sale.total.toFixed(2),
    cashAmount: sale.cashAmount.toFixed(2),
    qrAmount: sale.qrAmount.toFixed(2),
    items: sale.items.map((item) => ({
      ...item,
      price: item.price.toFixed(2),
      originalPrice: item.originalPrice?.toFixed(2) ?? null,
      discountAmount: item.discountAmount.toFixed(2),
    })),
  };
}

function assertIdempotentReplayMatches(
  existing: StoredSale,
  input: CreateOfflineSaleInput,
): void {
  const quantitiesByVariantId = new Map(
    existing.items.map((item) => [item.variantId, item.qty]),
  );
  const matches =
    existing.paymentMethod === input.paymentMethod &&
    existing.createdAt.getTime() === input.occurredAt.getTime() &&
    existing.items.length === input.items.length &&
    input.items.every(
      (item) => quantitiesByVariantId.get(item.variantId) === item.qty,
    );

  if (!matches) {
    throw new AppError(
      409,
      'POS_OFFLINE_IDEMPOTENCY_CONFLICT',
      'clientSaleId was already used for a different offline sale',
    );
  }
}

export async function listSalesForStaff(
  staffId: string,
  query: ListSalesQuery,
) {
  const [sales, total] = await getByStaffId(staffId, query);
  return paginatedResult(
    sales.map((sale) => ({
      ...sale,
      subtotal: sale.subtotal.toFixed(2),
      total: sale.total.toFixed(2),
      cashAmount: sale.cashAmount.toFixed(2),
      qrAmount: sale.qrAmount.toFixed(2),
    })),
    total,
    query,
  );
}

export async function getSaleDetail(saleId: string, staffId: string) {
  const sale = await getById(saleId, staffId);

  if (!sale) {
    throw new AppError(404, 'POS_SALE_NOT_FOUND', 'Sale not found');
  }

  return serializeSale(sale);
}

async function createSaleWithInventoryPolicy(
  staffId: string,
  input: CreateSaleInput | CreateOfflineSaleInput,
  allowNegativeStock: boolean,
): Promise<SaleCreationResult> {
  validateSaleItems(input.items);

  const offlineInput = 'clientSaleId' in input ? input : undefined;
  const clientSaleId = offlineInput?.clientSaleId;
  if (offlineInput) {
    const existing = await getByClientSaleId(staffId, offlineInput.clientSaleId);
    if (existing) {
      assertIdempotentReplayMatches(existing, offlineInput);
      return { sale: existing, replayed: true };
    }
  }

  const requestId = offlineInput ? undefined : input.requestId;
  const saleNumber = generateSaleNumber(requestId);
  // Asked before the transaction, so a slow courier never holds the stock lock.
  const prDelivery = !offlineInput && input.manualDiscount?.kind === 'pr' && input.manualDiscount.delivery
    ? await resolvePrDelivery(input.manualDiscount.delivery)
    : null;

  try {
    return await prisma.$transaction(async (transaction) => {
      if (offlineInput) {
        await lockOfflineSaleKey(
          transaction,
          staffId,
          offlineInput.clientSaleId,
        );
        const existing = await getByClientSaleIdInTransaction(
          transaction,
          staffId,
          offlineInput.clientSaleId,
        );
        if (existing) {
          assertIdempotentReplayMatches(existing, offlineInput);
          return { sale: existing, replayed: true };
        }
      }
      if (requestId) {
        // The lock makes a copy that arrives meanwhile wait, so it never sees the first one's stock as missing.
        await lockOfflineSaleKey(transaction, staffId, requestId);
        const existing = await getBySaleNumberInTransaction(transaction, staffId, saleNumber);
        if (existing) return { sale: existing, replayed: true };
      }

      const staff = await getStaffForSale(transaction, staffId);
      if (!staff) {
        throw new AppError(
          403,
          'POS_STAFF_NOT_ALLOWED',
          'The authenticated account cannot create POS sales',
        );
      }

      const variantIds = input.items.map((item) => item.variantId);
      const lockOrderedVariantIds = [...variantIds].sort((left, right) =>
        left.localeCompare(right),
      );
      const lockedVariants = await lockSaleVariants(transaction, lockOrderedVariantIds);
      const variants = await getVariantsForSale(transaction, variantIds, Boolean(offlineInput));

      if (variants.length !== variantIds.length) {
        throw new AppError(
          404,
          'POS_SALE_VARIANT_NOT_FOUND',
          'One or more active sale variants were not found',
        );
      }

      const variantById = new Map(
        variants.map((variant) => [variant.id, variant]),
      );
      const stockByVariantId = new Map(lockedVariants.map((variant) => [variant.id, variant.stockQty]));
      if (!allowNegativeStock) {
        for (const item of input.items) {
          const stockQty = stockByVariantId.get(item.variantId);
          const variant = variantById.get(item.variantId);
          if (stockQty !== undefined && stockQty < item.qty) {
            throw new AppError(409, 'INSUFFICIENT_STOCK', `Only ${stockQty} units of ${variant?.sku ?? 'this variant'} remain.`);
          }
        }
      }

      const customer = input.customerProfileId
        ? await transaction.customerProfile.findFirst({ where: { id: input.customerProfileId, state: 'active', normalizedPhone: { not: null }, normalizedEmail: { not: null }, birthDate: { not: null }, preferredCalendar: { not: null } } })
        : null;
      const manual = offlineInput ? undefined : input.manualDiscount;
      const isPr = manual?.kind === 'pr';
      if (input.customerProfileId && !customer) {
        throw new AppError(422, 'POS_CUSTOMER_REQUIRED', 'That customer profile is not complete or active. Select another customer.');
      }
      if (!offlineInput && !customer && !isPr) {
        throw new AppError(422, 'POS_CUSTOMER_REQUIRED', 'Select or create a customer before completing this sale');
      }
      // A PR giveaway is free, so membership neither discounts nor counts it.
      const membership = customer && !isPr ? await quoteMembership(transaction, customer.id, offlineInput?.occurredAt ?? new Date()) : null;

      // An offline ticket gets the prices that applied when it was rung up.
      const sales = await getActiveSales('pos', { at: offlineInput?.occurredAt, client: transaction });
      const discountLines: DiscountLineInput[] = [];
      const saleLines = input.items.map((item) => {
        const variant = variantById.get(item.variantId);

        if (!variant) {
          throw new AppError(
            404,
            'POS_SALE_VARIANT_NOT_FOUND',
            'One or more active sale variants were not found',
          );
        }

        const { price, originalPrice, sale } = priceVariant(sales, variant);
        const eligible = variant.product.membershipDiscountEligible;
        discountLines.push({ price, qty: item.qty, eligible, originalPrice: sale?.stackWithMembership ? null : originalPrice, alternatives: memberAlternatives(sales, variant) });

        return {
          variantId: item.variantId,
          productName: variant.product.name,
          productImageUrl: variant.product.media[0]?.publicUrl ?? primaryProductImage(variant.product.images),
          variantSku: variant.sku,
          variantSize: variant.size,
          variantColor: variant.color,
          qty: item.qty,
          price,
          originalPrice,
          saleName: sale?.name ?? null,
          membershipDiscountEligible: eligible,
        };
      });

      // The discount the customer is entitled to on this ticket: the tier
      // percentage applied only to products an administrator left eligible.
      const zero = new Prisma.Decimal(0);
      const entitledPercent = membership?.discountPercent ?? zero;
      const entitled = computeMembershipDiscount(discountLines, entitledPercent);
      // A cashier can withhold that discount, never add one. It only counts as
      // a waiver when there was a real discount to withhold.
      const discountWaived = input.applyMembershipDiscount === false && entitled.discount.gt(0);
      const applied = discountWaived ? computeMembershipDiscount(discountLines, zero) : entitled;
      const appliedPercent = discountWaived || applied.discount.isZero() ? zero : entitledPercent;
      const saleItems = saleLines.map((line, index) => ({ ...line, discountAmount: applied.lineDiscounts[index] ?? zero }));
      const subtotal = applied.subtotal;
      if (!offlineInput && input.expectedSubtotal !== undefined && !subtotal.equals(input.expectedSubtotal)) {
        throw new AppError(409, 'PRICES_CHANGED', 'A sale has just started or ended. Check the new total with the customer before completing.');
      }
      const merchandiseDiscount = applied.discount;
      const manualDiscount = manualDiscountFor(manual, subtotal.minus(merchandiseDiscount));
      const total = subtotal.minus(merchandiseDiscount).minus(manualDiscount.amount);

      // Offline sales already happened, so a split that does not add up is
      // corrected and flagged instead of being refused.
      const paymentMethod: PosPaymentMethod = isPr ? 'cash' : input.paymentMethod;
      const payment = resolvePosPayment(paymentMethod, total, isPr ? undefined : input.split, { lenient: Boolean(offlineInput) });

      const tierSnapshot = membership?.tier ? membershipSnapshot(membership.tier) : null;
      const createdSale = await createSaleWithItems(transaction, {
        staffId,
        ...(customer ? { customerProfileId: customer.id } : {}),
        ...(clientSaleId ? { clientSaleId } : {}),
        cashierName: staff.name,
        ...(offlineInput ? { occurredAt: offlineInput.occurredAt } : {}),
        saleNumber,
        paymentMethod,
        cashAmount: payment.cashAmount,
        qrAmount: payment.qrAmount,
        subtotal,
        merchandiseDiscount,
        membershipDiscountPercent: appliedPercent,
        ...(tierSnapshot ? { membershipTierSnapshot: tierSnapshot } : {}),
        membershipDiscountWaived: discountWaived,
        membershipDiscountWaivedPercent: discountWaived ? entitledPercent : zero,
        membershipDiscountWaivedAmount: discountWaived ? entitled.discount : zero,
        ...(discountWaived && input.discountWaiverReason ? { membershipDiscountWaivedReason: input.discountWaiverReason } : {}),
        ...(manual ? {
          manualDiscountKind: manual.kind,
          manualDiscountPercent: manualDiscount.percent,
          manualDiscountAmount: manualDiscount.amount,
          manualDiscountReason: manual.reason,
          ...(isPr && manual.recipient ? { prRecipient: manual.recipient } : {}),
        } : {}),
        total,
        items: saleItems,
      });

      const inventoryItems = [...saleItems].sort((left, right) =>
        left.variantId.localeCompare(right.variantId),
      );

      let needsReview = payment.adjusted;

      for (const item of inventoryItems) {
        const inventoryResult = await changeInventory({
          transaction,
          variantId: item.variantId,
          changeQty: -item.qty,
          reason: isPr ? 'pr_giveaway' : 'pos_sale',
          source: 'pos',
          referenceId: createdSale.id,
          allowNegative: allowNegativeStock,
        });

        if (inventoryResult.stockQty < 0) needsReview = true;
      }

      if (needsReview) {
        await markSaleNeedsReview(transaction, createdSale.id);
      }

      const delivery = prDelivery ? await createPrDeliveryOrder(transaction, createdSale, prDelivery) : null;
      if (delivery) await notifyPrParcel(transaction, delivery, manual?.recipient ?? null, createdSale.items);

      if (manual) {
        logger.info(isPr ? 'POS PR giveaway recorded' : 'POS manual discount given', {
          saleId: createdSale.id,
          saleNumber: createdSale.saleNumber,
          staffId,
          percent: manualDiscount.percent.toFixed(2),
          amount: manualDiscount.amount.toFixed(2),
          recipient: manual.recipient,
          ...(delivery ? { deliveryOrder: delivery.orderNumber } : {}),
          reason: manual.reason,
        });
      }

      if (paymentMethod === 'split') {
        logger.info('POS sale paid by split payment', {
          saleId: createdSale.id,
          saleNumber: createdSale.saleNumber,
          staffId,
          total: total.toFixed(2),
          cashAmount: payment.cashAmount.toFixed(2),
          qrAmount: payment.qrAmount.toFixed(2),
          adjusted: payment.adjusted,
        });
      }

      if (discountWaived) {
        // Durable record lives on the sale row; this line makes it searchable
        // in the application log as well.
        logger.info('POS membership discount withheld by staff', {
          saleId: createdSale.id,
          saleNumber: createdSale.saleNumber,
          staffId,
          customerProfileId: customer?.id,
          withheldPercent: entitledPercent.toFixed(2),
          withheldAmount: entitled.discount.toFixed(2),
          reason: input.discountWaiverReason,
        });
      }

      if (customer && !isPr) {
        const accrual = await accrueMembership({ transaction, customerProfileId: customer.id, source: MembershipAccrualSource.pos_sale, posSaleId: createdSale.id, netMerchandiseAmount: total, now: offlineInput?.occurredAt ?? new Date() });
        const email = posReceiptEmail({
          customerName: customer.fullName,
          saleNumber: createdSale.saleNumber,
          createdAt: createdSale.createdAt,
          cashierName: staff.name,
          paymentMethod,
          cashAmount: payment.cashAmount,
          qrAmount: payment.qrAmount,
          items: saleItems.map((item) => ({ ...item, lineTotal: item.price.mul(item.qty) })),
          subtotal,
          merchandiseDiscount,
          membershipDiscountPercent: appliedPercent,
          tierName: membership?.tier?.name ?? null,
          discountWaived,
          manualDiscount: manualDiscount.amount,
          manualDiscountLabel: manual ? `Discount (${manualDiscount.percent.toFixed(0)}%)` : null,
          total,
          eligibleNetSpend: accrual.membership.eligibleNetSpend,
          newlyUnlockedTier: accrual.newlyUnlocked?.name ?? null,
        });
        await createEmailOutbox({
          kind: EmailKind.pos_receipt,
          recipientEmail: customer.normalizedEmail!,
          deduplicationKey: `pos-receipt:${createdSale.id}`,
          payload: email,
        }, transaction);
      }

      return {
        sale: { ...createdSale, delivery, needsReview },
        replayed: false,
      };
    });
  } catch (error) {
    if (
      clientSaleId &&
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      const existing = await getByClientSaleId(staffId, clientSaleId);
      if (existing && offlineInput) {
        assertIdempotentReplayMatches(existing, offlineInput);
        return { sale: existing, replayed: true };
      }
    }

    throw error;
  }
}

export async function createSale(staffId: string, input: CreateSaleInput) {
  const result = await createSaleWithInventoryPolicy(staffId, input, false);
  if (result.sale.delivery) void pushWaitingNotifications();
  return serializeSale(result.sale);
}

export async function createOfflineSale(
  staffId: string,
  input: CreateOfflineSaleInput,
) {
  const result = await createSaleWithInventoryPolicy(staffId, input, true);

  return {
    sale: serializeSale(result.sale),
    needsReview: result.sale.needsReview,
    replayed: result.replayed,
  };
}
