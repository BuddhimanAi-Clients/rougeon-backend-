import { randomUUID } from 'node:crypto';
import { EmailKind, MembershipAccrualSource, Prisma, type PosPaymentMethod } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';
import { envVariables } from '../../configs/env.config.js';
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
  getCountsAfter,
  getSalesWithVariant,
  getStaffForSale,
  getVariantsForSale,
  lockOfflineSaleKey,
  listSales,
  lockSaleVariants,
  markSaleNeedsReview,
} from './sales.repository.js';
import type { ListSalesQuery } from './sales.schemas.js';
import { accrueMembership, membershipSnapshot, quoteMembership } from '../../shared/membership/membership.service.js';
import { computeMembershipDiscount, type DiscountLineInput } from '../../shared/membership/discount.js';
import { memberAlternatives, priceVariant } from '../../shared/promotions/sale-pricing.js';
import { getActiveSales } from '../../shared/promotions/sale.service.js';
import { walkInPhone } from '../../shared/customers/customer.service.js';
import { localDateParts, localDayBounds } from '../../shared/calendar/calendar.service.js';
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
  /** The customer gave no profile; a name or number may still be noted. */
  walkIn?: boolean;
  walkInName?: string | undefined;
  walkInPhone?: string | undefined;
};

export const PAST_SALE_WARNINGS = ['STOCK_COUNTED_LATER', 'POSSIBLE_DUPLICATE', 'OLD_DATE'] as const;
export type PastSaleWarningCode = (typeof PAST_SALE_WARNINGS)[number];
type PastSaleNotice<Code extends string> = { code: Code; message: string; variantId?: string };

/** A sale that happened earlier and is entered by an admin now. */
export type CreatePastSaleInput = CreateSaleInput & {
  past: {
    occurredAt: Date;
    recordedBy: { id: string; name: string };
    note?: string | undefined;
    /** False: the items were already taken out of the count, so only the sale is recorded. */
    reduceStock: boolean;
    /** What each unit was really sold for, when that differs from today's price. */
    prices: Map<string, string>;
    /** Warnings the admin has read and accepted. */
    confirmed: PastSaleWarningCode[];
    /** The total the admin saw. */
    expectedTotal?: string | undefined;
    dryRun?: boolean;
  };
};

export type PastSalePreview = {
  occurredAt: Date;
  lines: { variantId: string; productName: string; sku: string; size: string; color: string; qty: number; systemPrice: string; price: string; stockQty: number; stockAfter: number; lineTotal: string }[];
  subtotal: string;
  memberDiscount: string;
  memberPercent: string;
  entitledDiscount: string;
  total: string;
  problems: PastSaleNotice<'INSUFFICIENT_STOCK'>[];
  warnings: PastSaleNotice<PastSaleWarningCode>[];
};

/** Thrown inside the transaction, so a preview runs the real rules and leaves nothing behind. */
class PreviewReady extends Error {
  constructor(readonly preview: PastSalePreview) { super('Past sale preview'); }
}

const OLD_SALE_DAYS = 30;
const DAY = 86_400_000;
const MAX_PAST_DAYS = 5 * 366;
const shopTime = (date: Date) => date.toLocaleString('en-GB', { timeZone: envVariables.BUSINESS_TIMEZONE, day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true });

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
  isAdmin = false,
) {
  // An admin fills in customer details for the whole shop, so that list is not only their own sales.
  const [sales, total] = await listSales(isAdmin && query.customer === 'unknown' ? undefined : staffId, query);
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

/** Without a staffId: any cashier's sale, for an admin. */
export async function getSaleDetail(saleId: string, staffId: string | undefined) {
  const sale = await getById(saleId, staffId);

  if (!sale) {
    throw new AppError(404, 'POS_SALE_NOT_FOUND', 'Sale not found');
  }

  return serializeSale(sale);
}

/** Reasons to stop and look before a past sale is saved. */
async function pastSaleWarnings(
  transaction: Prisma.TransactionClient,
  past: CreatePastSaleInput['past'],
  lines: { variantId: string; productName: string; variantSize: string; variantColor: string; qty: number }[],
) {
  const warnings: PastSalePreview['warnings'] = [];
  if (past.reduceStock) {
    const counts = await getCountsAfter(transaction, lines.map((line) => line.variantId), past.occurredAt);
    for (const count of counts) {
      const line = lines.find((item) => item.variantId === count.variantId);
      if (!line) continue;
      const name = `${line.productName} (${line.variantSize}, ${line.variantColor})`;
      warnings.push({
        code: 'STOCK_COUNTED_LATER',
        variantId: count.variantId,
        message: count.reason === 'initial_stock'
          ? `${name} was added to the system on ${shopTime(count.createdAt)}, after this sale. Its stock may already leave this sale out.`
          : `The stock of ${name} was corrected by hand on ${shopTime(count.createdAt)}, after this sale. This sale may already be taken off.`,
      });
    }
  }
  const first = lines[0];
  if (first) {
    const quantities = new Map(lines.map((line) => [line.variantId, line.qty]));
    const sameDay = await getSalesWithVariant(transaction, first.variantId, localDayBounds(localDateParts(past.occurredAt)));
    const same = sameDay.filter((sale) => sale.items.length === lines.length && sale.items.every((item) => quantities.get(item.variantId) === item.qty));
    if (same.length) {
      warnings.push({
        code: 'POSSIBLE_DUPLICATE',
        message: `${same.length === 1 ? 'A sale' : `${same.length} sales`} with exactly these items ${same.length === 1 ? 'is' : 'are'} already recorded that day: ${same.slice(0, 3).map((sale) => `${shopTime(sale.createdAt)} by ${sale.cashierName}`).join('; ')}.`,
      });
    }
  }
  const days = Math.floor((Date.now() - past.occurredAt.getTime()) / DAY);
  if (days > OLD_SALE_DAYS) warnings.push({ code: 'OLD_DATE', message: `This sale is ${days} days old. Reports for that time will change.` });
  return warnings;
}

function assertPastDate(occurredAt: Date) {
  const age = Date.now() - occurredAt.getTime();
  if (Number.isNaN(age)) throw new AppError(422, 'PAST_SALE_DATE_INVALID', 'Enter a valid date and time');
  if (age < 0) throw new AppError(422, 'PAST_SALE_IN_FUTURE', 'The date and time of the sale cannot be in the future');
  if (age > MAX_PAST_DAYS * DAY) throw new AppError(422, 'PAST_SALE_TOO_OLD', 'The sale is more than five years old. Check the year');
}

/**
 * An offline sale is never refused for its date, because the goods have already left the shop. But
 * the date also decides which offer prices apply, so an unlikely one is checked by an admin.
 */
function hasDoubtfulDate(occurredAt: Date) {
  const age = Date.now() - occurredAt.getTime();
  return age < -10 * 60 * 1000 || age > OLD_SALE_DAYS * DAY;
}

async function createSaleWithInventoryPolicy(
  staffId: string,
  input: CreateSaleInput | CreateOfflineSaleInput | CreatePastSaleInput,
  allowNegativeStock: boolean,
): Promise<SaleCreationResult> {
  validateSaleItems(input.items);

  const offlineInput = 'clientSaleId' in input ? input : undefined;
  const past = 'past' in input ? input.past : undefined;
  if (past) assertPastDate(past.occurredAt);
  // When the sale happened, if that is not now.
  const occurredAt = offlineInput?.occurredAt ?? past?.occurredAt;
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
      const variants = await getVariantsForSale(transaction, variantIds, Boolean(occurredAt));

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
      const problems: PastSalePreview['problems'] = [];
      if (!allowNegativeStock && past?.reduceStock !== false) {
        for (const item of input.items) {
          const stockQty = stockByVariantId.get(item.variantId);
          const variant = variantById.get(item.variantId);
          if (stockQty !== undefined && stockQty < item.qty) {
            if (past) {
              problems.push({ code: 'INSUFFICIENT_STOCK', variantId: item.variantId, message: `${variant ? `${variant.product.name} (${variant.size}, ${variant.color})` : 'This item'}: ${stockQty > 0 ? `only ${stockQty} left in stock.` : 'none left in stock.'}` });
              continue;
            }
            throw new AppError(409, 'INSUFFICIENT_STOCK', `Only ${stockQty} units of ${variant?.sku ?? 'this variant'} remain.`);
          }
        }
      }

      const customer = input.customerProfileId
        ? await transaction.customerProfile.findFirst({ where: { id: input.customerProfileId, state: 'active' } })
        : null;
      const manual = offlineInput ? undefined : input.manualDiscount;
      const isPr = manual?.kind === 'pr';
      if (input.customerProfileId && !customer) {
        throw new AppError(422, 'POS_CUSTOMER_REQUIRED', 'That customer profile is not active. Select another customer.');
      }
      if (!offlineInput && !customer && !isPr && !input.walkIn) {
        throw new AppError(422, 'POS_CUSTOMER_REQUIRED', 'Select or create a customer before completing this sale');
      }
      // A PR giveaway is free, so membership neither discounts nor counts it.
      const membership = customer && !isPr ? await quoteMembership(transaction, customer.id, occurredAt ?? new Date()) : null;

      // An offline ticket gets the prices that applied when it was rung up.
      const sales = await getActiveSales('pos', { at: occurredAt, client: transaction });
      const discountLines: DiscountLineInput[] = [];
      const systemPrices = new Map<string, Prisma.Decimal>();
      const saleLines = input.items.map((item) => {
        const variant = variantById.get(item.variantId);

        if (!variant) {
          throw new AppError(
            404,
            'POS_SALE_VARIANT_NOT_FOUND',
            'One or more active sale variants were not found',
          );
        }

        const priced = priceVariant(sales, variant);
        systemPrices.set(item.variantId, priced.price);
        const typed = past?.prices.get(item.variantId);
        // A price typed for a past sale is what the customer paid per unit, so no offer or member discount comes off it again.
        const charged = typed !== undefined && !priced.price.equals(typed) ? new Prisma.Decimal(typed) : null;
        const { price, originalPrice, sale } = charged
          ? { price: charged, originalPrice: variant.price.gt(charged) ? variant.price : null, sale: null }
          : priced;
        const eligible = !charged && variant.product.membershipDiscountEligible;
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
      const payment = resolvePosPayment(paymentMethod, total, isPr ? undefined : input.split, { lenient: Boolean(offlineInput) || past?.dryRun === true });

      if (past) {
        if (saleLines.some((line) => !line.price.equals(systemPrices.get(line.variantId)!)) && !past.dryRun && !past.note) {
          throw new AppError(422, 'PAST_SALE_NOTE_REQUIRED', 'Add a note saying why the price was different');
        }
        const warnings = await pastSaleWarnings(transaction, past, saleLines);
        if (past.dryRun) {
          throw new PreviewReady({
            occurredAt: past.occurredAt,
            lines: saleLines.map((line) => {
              const stockQty = stockByVariantId.get(line.variantId) ?? 0;
              return {
                variantId: line.variantId, productName: line.productName, sku: line.variantSku, size: line.variantSize, color: line.variantColor, qty: line.qty,
                systemPrice: systemPrices.get(line.variantId)!.toFixed(2), price: line.price.toFixed(2), stockQty, stockAfter: past.reduceStock ? stockQty - line.qty : stockQty, lineTotal: line.price.mul(line.qty).toFixed(2),
              };
            }),
            subtotal: subtotal.toFixed(2),
            memberDiscount: merchandiseDiscount.toFixed(2),
            memberPercent: entitledPercent.toFixed(2),
            entitledDiscount: entitled.discount.toFixed(2),
            total: total.toFixed(2),
            problems,
            warnings,
          });
        }
        if (problems.length) throw new AppError(409, 'INSUFFICIENT_STOCK', problems.map((problem) => problem.message).join(' '));
        if (past.expectedTotal !== undefined && !total.equals(past.expectedTotal)) {
          throw new AppError(409, 'PRICES_CHANGED', `The total is now Rs. ${total.toFixed(2)}. Check it before saving.`);
        }
        const unread = warnings.filter((warning) => !past.confirmed.includes(warning.code));
        if (unread.length) throw new AppError(409, 'PAST_SALE_NEEDS_CONFIRMATION', unread.map((warning) => warning.message).join(' '));
      }

      const tierSnapshot = membership?.tier ? membershipSnapshot(membership.tier) : null;
      const createdSale = await createSaleWithItems(transaction, {
        staffId,
        ...(customer ? { customerProfileId: customer.id } : {}),
        ...(clientSaleId ? { clientSaleId } : {}),
        cashierName: staff.name,
        ...(occurredAt ? { occurredAt } : {}),
        ...(customer || isPr ? {} : { walkInName: input.walkInName ?? null, walkInPhone: walkInPhone(input.walkInPhone, Boolean(offlineInput)) }),
        ...(past ? { recorded: { at: new Date(), byId: past.recordedBy.id, byName: past.recordedBy.name, note: past.note ?? null, stockReduced: past.reduceStock } } : {}),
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

      let needsReview = payment.adjusted || Boolean(offlineInput && hasDoubtfulDate(offlineInput.occurredAt));

      for (const item of past?.reduceStock === false ? [] : inventoryItems) {
        const inventoryResult = await changeInventory({
          transaction,
          variantId: item.variantId,
          changeQty: -item.qty,
          reason: isPr ? 'pr_giveaway' : 'pos_sale',
          source: past ? 'admin' : 'pos',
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

      if (past) {
        logger.info('Past POS sale added by an admin', { saleId: createdSale.id, saleNumber: createdSale.saleNumber, staffId, recordedById: past.recordedBy.id, occurredAt: past.occurredAt.toISOString(), stockReduced: past.reduceStock, confirmed: past.confirmed });
      }

      if (customer && !isPr) {
        const accrual = await accrueMembership({ transaction, customerProfileId: customer.id, source: MembershipAccrualSource.pos_sale, posSaleId: createdSale.id, netMerchandiseAmount: total, now: occurredAt ?? new Date() });
        // A receipt days later would only confuse the customer.
        if (past || !customer.normalizedEmail) return { sale: { ...createdSale, delivery, needsReview }, replayed: false };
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
          recipientEmail: customer.normalizedEmail,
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

/** What a past sale would come to and what to check first. Saves nothing. */
export async function previewPastSale(staffId: string, input: CreatePastSaleInput): Promise<PastSalePreview> {
  try {
    await createSaleWithInventoryPolicy(staffId, { ...input, requestId: undefined, past: { ...input.past, dryRun: true } }, false);
  } catch (error) {
    if (error instanceof PreviewReady) return error.preview;
    throw error;
  }
  throw new Error('A past sale preview must not save a sale');
}

export async function createPastSale(staffId: string, input: CreatePastSaleInput) {
  const result = await createSaleWithInventoryPolicy(staffId, input, false);
  return serializeSale(result.sale);
}
