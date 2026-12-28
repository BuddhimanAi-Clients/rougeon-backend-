import type { VisitBody, VisitEventBody } from './visit.schemas.js';
import * as visitRepository from './visit.repository.js';
import { visitSource } from './visit.source.js';

const ORDER_WINDOW_MS = 60 * 60 * 1_000;

export async function recordVisit(body: VisitBody) {
  const source = visitSource(body);
  const fromAd = source === 'meta_ad' || body.recentAd;
  await visitRepository.createVisit({
    id: body.id,
    source,
    // Someone who comes back by themselves after tapping an ad still belongs to that ad.
    campaign: body.utmCampaign || (fromAd && body.adCampaign) || null,
    fromAd,
    landingPath: body.path,
  });
}

/** Counting must never get in a shopper's way, so anything that does not add up is dropped. */
export async function recordEvent(visitId: string, event: VisitEventBody) {
  if (!(await visitRepository.visitExists(visitId))) return;
  if ('productId' in event && !(await visitRepository.productExists(event.productId))) return;
  // The order's money is read from the order itself; the browser only says which one.
  if ('orderId' in event && !(await visitRepository.websiteOrderSince(event.orderId, new Date(Date.now() - ORDER_WINDOW_MS)))) return;
  await visitRepository.createEvent({ visitId, ...event });
}
