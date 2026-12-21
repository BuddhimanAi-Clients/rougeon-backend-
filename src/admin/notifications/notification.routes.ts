import { Router, type Request } from 'express';
import { z } from 'zod';
import { countUnread, listNotifications, markRead } from '../../shared/notifications/notification.service.js';
import { getPushPublicKey, removePushSubscription, savePushSubscription, sendTestPush } from '../../shared/notifications/push.service.js';
import { validatedBody, validateRequest } from '../../shared/validation/validation.middleware.js';

const endpointSchema = z.string().trim().min(1).max(2_000);
const readBodySchema = z.object({ orderId: z.string().trim().min(1).max(64).optional() });
const subscriptionBodySchema = z.object({
  endpoint: endpointSchema,
  keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }),
});
const deviceBodySchema = z.object({ endpoint: endpointSchema });

const admin = (request: Request) => ({ id: request.auth!.user.id, createdAt: new Date(request.auth!.user.createdAt) });

export const notificationRouter = Router();

notificationRouter.get('/', async (request, response) => {
  response.status(200).json({ data: await listNotifications(admin(request)) });
});

notificationRouter.post('/read', validateRequest({ body: readBodySchema }), async (request, response) => {
  response.status(200).json({ data: await markRead(admin(request), validatedBody<z.infer<typeof readBodySchema>>(request).orderId) });
});

notificationRouter.get('/push', async (_request, response) => {
  response.status(200).json({ data: await getPushPublicKey() });
});

notificationRouter.put('/push', validateRequest({ body: subscriptionBodySchema }), async (request, response) => {
  const { endpoint, keys } = validatedBody<z.infer<typeof subscriptionBodySchema>>(request);
  await savePushSubscription(admin(request).id, { endpoint, ...keys });
  response.status(204).end();
});

notificationRouter.delete('/push', validateRequest({ body: deviceBodySchema }), async (request, response) => {
  await removePushSubscription(admin(request).id, validatedBody<z.infer<typeof deviceBodySchema>>(request).endpoint);
  response.status(204).end();
});

notificationRouter.post('/push/test', validateRequest({ body: deviceBodySchema }), async (request, response) => {
  const user = admin(request);
  await sendTestPush(user.id, validatedBody<z.infer<typeof deviceBodySchema>>(request).endpoint, await countUnread(user));
  response.status(204).end();
});
