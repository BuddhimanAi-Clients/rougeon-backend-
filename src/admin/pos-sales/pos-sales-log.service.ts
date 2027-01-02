import { AppError } from '../../shared/errors/app-error.js';
import { paginatedResult } from '../../shared/http/pagination.js';
import { createPastSale, previewPastSale as previewSale, type CreatePastSaleInput } from '../../pos/sales/sales.service.js';
import { localDateTime } from '../../shared/calendar/calendar.service.js';
import type { ListPosSalesQuery, PastSaleBody, PastSalePreviewBody } from './pos-sales-log.schemas.js';
import { returnsOf } from '../returns/return.service.js';
import * as posSalesRepository from './pos-sales-log.repository.js';

export async function getPosSales(query: ListPosSalesQuery) {
  const [sales, total] = await posSalesRepository.listPosSales(query);
  return paginatedResult(sales, total, query);
}

export async function getPosSale(id: string) {
  const sale = await posSalesRepository.findPosSale(id);
  if (!sale) throw new AppError(404, 'POS_SALE_NOT_FOUND', 'POS sale was not found');
  return { ...sale, returns: await returnsOf({ posSaleId: id }) };
}

export async function resolvePosSaleReview(id: string) {
  const result = await posSalesRepository.resolveReview(id);
  if (result.count === 1) return { id, needsReview: false };

  const sale = await posSalesRepository.findPosSale(id);
  if (!sale) {
    throw new AppError(404, 'POS_SALE_NOT_FOUND', 'POS sale was not found');
  }
  throw new AppError(
    409,
    'POS_SALE_REVIEW_ALREADY_RESOLVED',
    'POS sale review was already resolved',
  );
}

function pastSaleInput(actor: { id: string; name: string }, body: PastSalePreviewBody): CreatePastSaleInput {
  return {
    items: body.items.map(({ variantId, qty }) => ({ variantId, qty })),
    paymentMethod: 'cash',
    ...(body.customerProfileId ? { customerProfileId: body.customerProfileId } : { walkIn: true }),
    applyMembershipDiscount: body.applyMembershipDiscount,
    discountWaiverReason: 'Not given at the time of the sale',
    past: {
      occurredAt: localDateTime(body.date, body.time),
      recordedBy: actor,
      reduceStock: body.reduceStock,
      prices: new Map(body.items.flatMap((item) => (item.price === undefined ? [] : [[item.variantId, item.price] as const]))),
      confirmed: [],
    },
  };
}

export function previewPastSale(actor: { id: string; name: string }, body: PastSalePreviewBody) {
  return previewSale(body.soldById ?? actor.id, pastSaleInput(actor, body));
}

export function addPastSale(actor: { id: string; name: string }, body: PastSaleBody) {
  const input = pastSaleInput(actor, body);
  return createPastSale(body.soldById ?? actor.id, {
    ...input,
    requestId: body.requestId,
    paymentMethod: body.paymentMethod,
    split: body.split,
    ...(body.customerProfileId ? {} : { walkInName: body.walkInName, walkInPhone: body.walkInPhone }),
    past: { ...input.past, note: body.note, confirmed: body.confirmed, expectedTotal: body.expectedTotal },
  });
}
