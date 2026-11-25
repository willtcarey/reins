/**
 * `notifications` (docs/dev/server-sdk.md *Notifications*): a notification to the user's devices, for an
 * extension and an agent's script alike (`notifications/notifications.ts`).
 */

import { Type } from "@sinclair/typebox";
import type { ScriptNamespace } from "@reins/sdk/server";
import { MAX_BODY, MAX_TITLE } from "../notifications/notifications.js";
import { sdkMethod, type CallContext } from "./declaration.js";

export const NotificationResultSchema = Type.Object({
  delivered: Type.Integer({ description: "How many devices it was given to." }),
  skipped: Type.Union([Type.Literal("in-use"), Type.Null()], { description: "\"in-use\" when none was tried: Reins is in use on a device now, so the user sees it there." }),
  held: Type.Boolean({ description: "The user is at a computer with Reins behind: only that computer got it now; the other devices get it when the user leaves it, unless it is cleared first." }),
});

export const NotificationClearedSchema = Type.Object({
  cleared: Type.Boolean({ description: "False when no device had a notification with the tag, and none was held." }),
});

const send = sdkMethod({
  description:
    "Send a notification to the user's devices (an iPhone, the desktop app) that turned notifications on. " +
    "It is not sent while the user is using Reins on any device. url is the Reins route a click opens (a " +
    "session's url, from reins.sessions); visiting it clears the notification. A later notification with the " +
    "same tag replaces it (by default the same url's), and reins.notifications.clear(tag) removes it.\n\n" +
    "  return await reins.notifications.send({ title: \"Deploy finished\", body: \"api is live\", url: (await reins.sessions.current()).url });\n" +
    "  return await reins.notifications.send({ title: \"Node beepboop is offline\", url: \"/#/settings/nodes\" });",
  params: [{
    name: "notification",
    schema: Type.Object({
      title: Type.String({ minLength: 1, maxLength: MAX_TITLE }),
      body: Type.Optional(Type.String({ maxLength: MAX_BODY })),
      url: Type.Optional(Type.String({ minLength: 1, maxLength: 500, description: "The Reins route a click opens: \"/\" or \"/#/…\" (\"/#/settings/nodes\", a session's url); visiting it, or a route under it, clears the notification. By default \"/\"." })),
      tag: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "Replaces an earlier notification with this tag; clear(tag) removes it. By default its url (for \"/\", a new one each time)." })),
      markdown: Type.Optional(Type.Boolean({ description: "The title and body are Markdown, such as an agent's text: sent as plain text (no **, `, links' URLs). By default they are sent as given." })),
    }),
  }],
  returns: NotificationResultSchema,
  tags: ["notifications", "notify", "notification", "push", "alert", "phone", "tell", "user"],
  run: (context, notification) => context.models.notifications.send(notification),
});

const clear = sdkMethod({
  description:
    "Remove the notifications with this tag from every device, as reading a session removes the session's: " +
    "a device with Reins open closes them at once, another when it next opens Reins or gets a notification. " +
    "One kept for the phone while the user was at a computer is dropped. cleared is false when there was " +
    "none to clear.\n\n" +
    "  return await reins.notifications.clear(\"node:beepboop\");",
  params: [{ name: "tag", schema: Type.String({ minLength: 1, maxLength: 200 }) }],
  returns: NotificationClearedSchema,
  tags: ["notifications", "notification", "clear", "remove", "dismiss", "read"],
  run: async (context, tag) => ({ cleared: context.models.notifications.clear(tag) }),
});

export const NOTIFICATIONS = { namespace: "notifications", methods: { send, clear }, types: { NotificationResult: NotificationResultSchema, NotificationCleared: NotificationClearedSchema } } satisfies ScriptNamespace<CallContext>;
