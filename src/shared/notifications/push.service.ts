import webPush from 'web-push';
import { envVariables } from '../../configs/env.config.js';
import { prisma } from '../../configs/database.config.js';
import { logger } from '../../configs/logger.config.js';
import { AppError } from '../errors/app-error.js';

export type PushMessage = { title: string; body: string; url: string; tag: string; unread: number };
export type PushTarget = { endpoint: string; p256dh: string; auth: string };
type VapidKeys = { publicKey: string; privateKey: string };

// Only the browsers' own push services. The address comes from the client and
// this server posts to it, so anything else is refused.
const PUSH_HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com'];
const PUSH_HOST_SUFFIXES = ['.push.services.mozilla.com', '.push.apple.com', '.notify.windows.com'];
const RETRY_DELAYS_MS = [1_000, 4_000];
const TTL_SECONDS = 12 * 60 * 60;
const KEY_ID = 'default';

export function isPushEndpoint(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  return url.protocol === 'https:' && !url.port && !url.username
    && (PUSH_HOSTS.includes(url.hostname) || PUSH_HOST_SUFFIXES.some((suffix) => url.hostname.endsWith(suffix)));
}

let keys: VapidKeys | null = null;

/** Made on first use and kept in the database, so nothing has to be configured on the server. */
async function vapidKeys(): Promise<VapidKeys> {
  if (keys) return keys;
  const select = { publicKey: true, privateKey: true };
  let stored = await prisma.pushKey.findUnique({ where: { id: KEY_ID }, select });
  if (!stored) {
    // Two servers starting together: the first pair wins and both use it.
    await prisma.pushKey.createMany({ data: { id: KEY_ID, ...webPush.generateVAPIDKeys() }, skipDuplicates: true });
    stored = await prisma.pushKey.findUniqueOrThrow({ where: { id: KEY_ID }, select });
  }
  keys = stored;
  return stored;
}

export async function getPushPublicKey() {
  return { publicKey: (await vapidKeys()).publicKey };
}

/** Push services want a contact address; Apple refuses anything but a real https or mailto one. */
function contact() {
  const url = [envVariables.WEB_APP_URL, envVariables.SERVER_URL].find((value) => value?.startsWith('https://'));
  return url ? new URL(url).origin : 'https://www.rogueon.store';
}

type Sender = (target: PushTarget, payload: string, topic: string) => Promise<void>;

const sendWithWebPush: Sender = async (target, payload, topic) => {
  await webPush.sendNotification(
    { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
    payload,
    { vapidDetails: { subject: contact(), ...(await vapidKeys()) }, TTL: TTL_SECONDS, urgency: 'high', topic, timeout: 10_000 },
  );
};

let sender = sendWithWebPush;

/** Tests replace the call to the outside push services. */
export function setPushSender(replacement: Sender | null) {
  sender = replacement ?? sendWithWebPush;
}

const statusOf = (error: unknown) => (error as { statusCode?: number } | null)?.statusCode;

/** Sends to one device. A device that is gone (app removed, alerts blocked) is forgotten. */
export async function sendPush(target: PushTarget, message: PushMessage): Promise<boolean> {
  const payload = JSON.stringify(message);
  // A topic replaces an undelivered alert about the same order: at most 32 URL-safe characters.
  const topic = message.tag.replace(/[^A-Za-z0-9_-]/g, '').slice(-32);
  for (let attempt = 0; ; attempt += 1) {
    try {
      await sender(target, payload, topic);
      return true;
    } catch (error) {
      const status = statusOf(error);
      if (status === 404 || status === 410) {
        await prisma.pushSubscription.deleteMany({ where: { endpoint: target.endpoint } });
        return false;
      }
      const delay = RETRY_DELAYS_MS[attempt];
      const temporary = status === undefined || status === 429 || status >= 500;
      if (!temporary || delay === undefined) {
        logger.warn('Push alert failed', { host: new URL(target.endpoint).hostname, status, error: error instanceof Error ? error.message : 'unknown' });
        return false;
      }
      await new Promise((resolve) => { setTimeout(resolve, delay); });
    }
  }
}

export async function savePushSubscription(userId: string, input: PushTarget) {
  if (!isPushEndpoint(input.endpoint)) throw new AppError(422, 'PUSH_ENDPOINT_INVALID', 'This browser cannot receive alerts');
  const data = { userId, p256dh: input.p256dh, auth: input.auth };
  // A shared device follows whoever is signed in on it now.
  await prisma.pushSubscription.upsert({ where: { endpoint: input.endpoint }, create: { endpoint: input.endpoint, ...data }, update: data });
}

export async function removePushSubscription(userId: string, endpoint: string) {
  await prisma.pushSubscription.deleteMany({ where: { userId, endpoint } });
}

export async function sendTestPush(userId: string, endpoint: string, unread: number) {
  const target = await prisma.pushSubscription.findFirst({ where: { userId, endpoint } });
  if (!target) throw new AppError(404, 'PUSH_NOT_ON', 'Alerts are not on for this device');
  const sent = await sendPush(target, { title: 'Alerts are working', body: 'New orders will show up here, even when the app is closed.', url: '/orders', tag: 'test', unread });
  if (!sent) throw new AppError(502, 'PUSH_FAILED', 'The alert could not be sent. Turn alerts off and on again.');
}
