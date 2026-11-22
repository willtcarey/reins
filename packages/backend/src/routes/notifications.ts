/**
 * Notification Routes (docs/dev/notifications.md)
 *
 *   GET    /api/notifications/vapid-key          — {publicKey}: the server's VAPID public key, for `pushManager.subscribe`
 *   GET    /api/notifications/devices            — every device: {id, name, kind, enabled, subscribed, createdAt}
 *   POST   /api/notifications/devices            — register a device ({name, kind, subscription?}; a `webpush` one needs
 *                                                   its push subscription, a `tauri` one has none): 201 the device
 *   PATCH  /api/notifications/devices/:id        — {name?, enabled?, subscription?}: the device after
 *   DELETE /api/notifications/devices/:id        — 204
 *   POST   /api/notifications/devices/:id/test   — "Send test", whether or not Reins is in use: {delivered}
 *   POST   /api/notifications/devices/:id/cleared — the tags of its notifications cleared since it was last told,
 *                                                   which it closes now: {tags}
 *   POST   /api/notifications/clear              — {tag}: clears it on every device and drops a held copy, as
 *                                                   `reins.notifications.clear` does; a click on a notification: {cleared}
 *
 * The event switches are settings (`notify_session_finished`, `notify_session_failed`, routes/settings.ts).
 */

import { Type } from "@sinclair/typebox";
import type { RouterGroup } from "../router.js";
import { badRequest, notFound } from "../errors.js";
import { parseBody } from "./validate.js";
import { requestOrigin } from "../nodes/node-link.js";
import { DeviceNotFoundError, InvalidDeviceError } from "../notifications/devices.js";

const BASE = "/api/notifications";

const B64URL = "^[A-Za-z0-9_-]+={0,2}$";
const SubscriptionSchema = Type.Object({
  endpoint: Type.String({ minLength: 1, maxLength: 2048, pattern: "^https?://" }),
  keys: Type.Object({
    p256dh: Type.String({ minLength: 80, maxLength: 100, pattern: B64URL }),
    auth: Type.String({ minLength: 16, maxLength: 32, pattern: B64URL }),
  }),
});
const NameSchema = Type.String({ minLength: 1, maxLength: 100 });

const RegisterBody = Type.Object({
  name: NameSchema,
  kind: Type.Union([Type.Literal("webpush"), Type.Literal("tauri")]),
  subscription: Type.Optional(SubscriptionSchema),
});
const ClearBody = Type.Object({ tag: Type.String({ minLength: 1, maxLength: 200 }) });

const UpdateBody = Type.Object({
  name: Type.Optional(NameSchema),
  enabled: Type.Optional(Type.Boolean()),
  subscription: Type.Optional(SubscriptionSchema),
});

/** The model's refusals as HTTP errors. */
async function deviceRequest<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof DeviceNotFoundError) notFound(error.message);
    if (error instanceof InvalidDeviceError) badRequest(error.message);
    throw error;
  }
}

export function registerNotificationRoutes(router: RouterGroup) {
  router.get(`${BASE}/vapid-key`, async (ctx) => Response.json({ publicKey: await ctx.models.notifications.vapidKey() }));

  router.get(`${BASE}/devices`, (ctx) => Response.json(ctx.models.notifications.devices.list()));

  router.post(`${BASE}/devices`, async (ctx) => {
    const body = await parseBody(RegisterBody, ctx.req);
    const device = await deviceRequest(() => ctx.models.notifications.devices.register({ ...body, origin: requestOrigin(ctx.req) }));
    return Response.json(device, { status: 201 });
  });

  router.patch(`${BASE}/devices/:id`, async (ctx) => {
    const { subscription, ...changes } = await parseBody(UpdateBody, ctx.req);
    return Response.json(await deviceRequest(() => ctx.models.notifications.devices.update(ctx.params.id!, {
      ...changes,
      ...(subscription ? { subscription: { subscription, origin: requestOrigin(ctx.req) } } : {}),
    })));
  });

  router.delete(`${BASE}/devices/:id`, async (ctx) => {
    await deviceRequest(() => ctx.models.notifications.devices.remove(ctx.params.id!));
    return new Response(null, { status: 204 });
  });

  router.post(`${BASE}/devices/:id/test`, async (ctx) =>
    Response.json({ delivered: await deviceRequest(() => ctx.models.notifications.test(ctx.params.id!)) }));

  router.post(`${BASE}/devices/:id/cleared`, async (ctx) =>
    Response.json({ tags: await deviceRequest(() => ctx.models.notifications.takeCleared(ctx.params.id!)) }));

  router.post(`${BASE}/clear`, async (ctx) => {
    const { tag } = await parseBody(ClearBody, ctx.req);
    return Response.json({ cleared: ctx.models.notifications.clear(tag) });
  });
}
