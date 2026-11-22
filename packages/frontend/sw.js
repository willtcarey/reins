// Service worker: makes the app installable, and shows Web Push notifications (docs/dev/pwa.md,
// docs/dev/notifications.md). Network-only: it has no fetch handler, so every request goes to the server.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

/** Closes the shown notifications with these tags (their sessions were read on another device). */
async function closeTagged(tags) {
  if (!Array.isArray(tags) || tags.length === 0) return;
  const shown = await self.registration.getNotifications();
  for (const notification of shown) if (tags.includes(notification.tag)) notification.close();
}

// Every push shows a notification: Safari and Chrome revoke or replace a push that shows none.
self.addEventListener("push", (event) => {
  let message = {};
  try {
    message = event.data ? event.data.json() : {};
  } catch {
    message = { title: "Reins", body: event.data ? event.data.text() : null };
  }
  const title = typeof message.title === "string" && message.title ? message.title : "Reins";
  event.waitUntil((async () => {
    await closeTagged(message.clear);
    await self.registration.showNotification(title, {
      body: typeof message.body === "string" ? message.body : undefined,
      tag: typeof message.tag === "string" ? message.tag : undefined,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      data: { url: typeof message.url === "string" ? message.url : "/" },
    });
  })());
});

/** The notification was seen: the server clears its tag on the other devices, and drops a held copy. */
async function clearOnServer(tag) {
  if (typeof tag !== "string" || !tag) return;
  try {
    await self.fetch("/api/notifications/clear", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tag }) });
  } catch { /* offline: it stays on the other devices */ }
}

// A click clears the notification elsewhere, and focuses an open Reins window and has it open the URL, else
// opens one at the URL.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url ?? "/", self.location.origin).href;
  event.waitUntil(Promise.all([clearOnServer(event.notification.tag), openReins(url)]));
});

async function openReins(url) {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const open = windows.find((client) => new URL(client.url).origin === self.location.origin);
  if (open) {
    await open.focus();
    open.postMessage({ type: "reins:open", url });
    return;
  }
  await self.clients.openWindow(url);
}
