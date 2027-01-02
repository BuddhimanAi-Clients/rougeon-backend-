import { envVariables } from '../../configs/env.config.js';
import { AppError } from '../errors/app-error.js';

// The parts of Nepal Can Move's API that need the vendor token. Branches and
// rates are public and live in rates.service.ts.
const DEFAULT_BASE_URL = 'https://portal.nepalcanmove.com';
const BOOKING_TIMEOUT_MS = 30_000;
const STATUS_TIMEOUT_MS = 10_000;

export type NcmBooking = {
  name: string;
  phone: string;
  address: string;
  fbranch: string;
  branch: string;
  package: string;
  vref_id: string;
  delivery_type: string;
  weight: number;
  cod_charge: string;
};

export type NcmStatus = { status: string; at: Date | null };

export type CarrierOutcome = 'in_transit' | 'returning' | 'delivered' | 'returned' | 'cancelled';

/** NCM answered and said no: nothing was booked, so a retry is safe. */
export class NcmRejectedError extends Error {}

export function ncmConfigured() {
  return Boolean(envVariables.NCM_API_TOKEN);
}

function request(path: string, init: { method?: string; body?: string; timeoutMs: number }) {
  if (!envVariables.NCM_API_TOKEN) throw new AppError(503, 'NCM_NOT_CONFIGURED', 'Nepal Can Move is not configured yet');
  return fetch(new URL(path, envVariables.NCM_API_BASE_URL ?? DEFAULT_BASE_URL), {
    method: init.method ?? 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Token ${envVariables.NCM_API_TOKEN}`,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(init.body ? { body: init.body } : {}),
    signal: AbortSignal.timeout(init.timeoutMs),
  });
}

/** NCM reports problems as { Error: { field: reason } }, { detail } or { message }. */
export function rejectionReason(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  const error = record.Error ?? record.error ?? record.detail ?? record.message ?? record.Message;
  if (typeof error === 'string') return error.trim().slice(0, 400) || null;
  if (!error || typeof error !== 'object') return null;
  const reasons = Object.values(error).flat().filter((value): value is string => typeof value === 'string');
  return reasons.join(', ').slice(0, 400) || null;
}

/** NCM expects a bare local number, without the country code or separators. */
export function localPhone(phone: string) {
  const digits = phone.replace(/\D/g, '').replace(/^00/, '');
  return digits.length > 10 && digits.startsWith('977') ? digits.slice(3) : digits;
}

/**
 * NCM rejects a full order number as "Vendor Reference ID Too Long", so it gets
 * the unique last part: WEB-20261215-86CC97D9F1 becomes 86CC97D9F1.
 */
export function vendorReference(orderNumber: string) {
  return orderNumber.slice(orderNumber.lastIndexOf('-') + 1).slice(-10);
}

/** NCM's own form takes whole rupees; paisa are sent only when there are any. */
export function rupees(amount: { toFixed(places: number): string }) {
  return amount.toFixed(2).replace(/\.00$/, '');
}

export async function createNcmOrder(booking: NcmBooking): Promise<string> {
  const response = await request('/api/v1/order/create', { method: 'POST', body: JSON.stringify(booking), timeoutMs: BOOKING_TIMEOUT_MS });
  const payload = (await response.json().catch(() => null)) as { orderid?: string | number } | null;
  if (response.ok && payload?.orderid) return String(payload.orderid);
  const reason = rejectionReason(payload);
  if (response.status >= 400 && response.status < 500) throw new NcmRejectedError(reason ?? `NCM responded ${response.status}`);
  throw new Error(`NCM responded ${response.status}`);
}

export function parseStatusHistory(payload: unknown): NcmStatus[] {
  if (!Array.isArray(payload)) return [];
  const rows: NcmStatus[] = [];
  for (const row of payload as unknown[]) {
    if (!row || typeof row !== 'object') continue;
    const { status, added_time: addedTime } = row as { status?: unknown; added_time?: unknown };
    if (typeof status !== 'string' || !status.trim()) continue;
    const at = typeof addedTime === 'string' ? new Date(addedTime) : null;
    rows.push({ status: status.trim(), at: at && !Number.isNaN(at.getTime()) ? at : null });
  }
  // NCM lists the newest first. Reversing before the stable sort keeps the
  // right order for two statuses recorded at the same moment.
  return rows.reverse().sort((a, b) => (a.at && b.at ? a.at.getTime() - b.at.getTime() : 0));
}

export async function fetchStatusHistory(carrierOrderId: string): Promise<NcmStatus[]> {
  const response = await request(`/api/v1/order/status?id=${encodeURIComponent(carrierOrderId)}`, { timeoutMs: STATUS_TIMEOUT_MS });
  if (!response.ok) throw new Error(`NCM responded ${response.status}`);
  return parseStatusHistory(await response.json());
}

/**
 * A cancellation shows on the order in NCM's portal but may be missing from the
 * status history, so it is read from the order itself.
 */
export function orderCancelled(payload: unknown) {
  const order: unknown = Array.isArray(payload) ? payload[0] : payload;
  if (!order || typeof order !== 'object') return false;
  return Object.entries(order).some(([key, value]) => /status/i.test(key) && !/payment/i.test(key) && typeof value === 'string' && /cancel/i.test(value));
}

export async function fetchOrderCancelled(carrierOrderId: string): Promise<boolean> {
  const response = await request(`/api/v1/order?id=${encodeURIComponent(carrierOrderId)}`, { timeoutMs: STATUS_TIMEOUT_MS });
  if (!response.ok) throw new Error(`NCM responded ${response.status}`);
  return orderCancelled(await response.json());
}

export type NcmComment = { text: string; by: string; at: Date | null };

/** What the store and NCM's staff wrote on an order, newest first. */
export async function fetchComments(carrierOrderId: string): Promise<NcmComment[]> {
  const response = await request(`/api/v1/order/comment?id=${encodeURIComponent(carrierOrderId)}`, { timeoutMs: STATUS_TIMEOUT_MS });
  if (!response.ok) throw new Error(`NCM responded ${response.status}`);
  const payload: unknown = await response.json();
  // An order without comments may come back as a message instead of a list.
  if (!Array.isArray(payload)) return [];
  return (payload as unknown[]).flatMap((row) => {
    const { comments, addedBy, added_time: addedTime } = (row ?? {}) as { comments?: unknown; addedBy?: unknown; added_time?: unknown };
    if (typeof comments !== 'string' || !comments.trim()) return [];
    const at = typeof addedTime === 'string' ? new Date(addedTime) : null;
    return [{ text: comments.trim(), by: typeof addedBy === 'string' ? addedBy : '', at: at && !Number.isNaN(at.getTime()) ? at : null }];
  });
}

export async function createComment(carrierOrderId: string, text: string) {
  const response = await request('/api/v1/comment', { method: 'POST', body: JSON.stringify({ orderid: carrierOrderId, comments: text }), timeoutMs: STATUS_TIMEOUT_MS });
  if (response.ok) return;
  const reason = rejectionReason(await response.json().catch(() => null));
  if (response.status >= 400 && response.status < 500) throw new NcmRejectedError(reason ?? `NCM responded ${response.status}`);
  throw new Error(`NCM responded ${response.status}`);
}

export type NcmOrderDetails = { codCharge: string | null; deliveryCharge: string | null; status: string | null };

/** An order as NCM's portal shows it, or null when NCM has no order with this ID. */
export async function fetchOrderDetails(carrierOrderId: string): Promise<NcmOrderDetails | null> {
  const response = await request(`/api/v1/order?id=${encodeURIComponent(carrierOrderId)}`, { timeoutMs: STATUS_TIMEOUT_MS });
  if (response.status === 404 || response.status === 400) return null;
  if (!response.ok) throw new Error(`NCM responded ${response.status}`);
  const payload: unknown = await response.json().catch(() => null);
  const order: unknown = Array.isArray(payload) ? payload[0] : payload;
  if (!order || typeof order !== 'object') return null;
  const record = order as Record<string, unknown>;
  // NCM answers an unknown ID with a message instead of an order.
  if (record.orderid === undefined && record.last_delivery_status === undefined && record.cod_charge === undefined) return null;
  const money = (value: unknown) => (typeof value === 'string' || typeof value === 'number') && /^\d+(\.\d+)?$/.test(String(value).trim()) ? String(value).trim() : null;
  return { codCharge: money(record.cod_charge), deliveryCharge: money(record.delivery_charge), status: typeof record.last_delivery_status === 'string' && record.last_delivery_status.trim() ? record.last_delivery_status.trim() : null };
}

/**
 * Reads where a parcel ended up from its full history (oldest first).
 *
 * The last status alone is not enough: NCM also ends a *return* with
 * "Delivered", meaning delivered back to the store. A return is recognised by
 * "Sent to Vendor" or a "RETURN <branch>" leg after the last delivery attempt.
 * "Returned to Warehouse" is only a failed attempt; NCM usually tries again.
 */
export function carrierOutcome(history: NcmStatus[]): CarrierOutcome {
  const latest = history.at(-1)?.status ?? '';
  if (/cancel/i.test(latest)) return 'cancelled';
  const lastAttempt = history.findLastIndex((entry) => /sent for delivery/i.test(entry.status));
  const returning = history.slice(lastAttempt + 1).some((entry) => /sent to vendor|\breturn\b|\brtv\b/i.test(entry.status));
  if (/^delivered\b/i.test(latest)) return returning ? 'returned' : 'delivered';
  return returning ? 'returning' : 'in_transit';
}
