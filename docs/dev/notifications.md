# Notifications

How Reins notifies the user's devices. User side: [features/notifications.md](../features/notifications.md).

## Modules

```
packages/backend/src/notifications/
  web-push.ts             # RFC 8291 aes128gcm encryption, RFC 8292 VAPID, sendWebPush (WebCrypto, no library)
  notification-store.ts   # devices, the outbox and the VAPID keys (migration 068)
  audience.ts             # the in-use rule: inUse, audience (pure, from the pages' presence)
  devices.ts              # NotificationDevices (Notifications.devices): list, register, update, remove; their errors
  notifications.ts        # Notifications: send, flush, test, clear, clearSession, takeCleared, sessionSettled (the default events), vapidKey
packages/backend/src/routes/notifications.ts   # /api/notifications/*: parses, calls ctx.models.notifications, maps its errors
packages/backend/src/sdk-host/notifications.ts # reins.notifications.send and clear, for scripts and extensions
packages/backend/src/ws.ts                     # the page's `presence` message
packages/frontend/src/models/notifications.ts  # NotificationDevice (this page), its platforms (Web Push, Tauri), followPage
packages/frontend/src/models/stores/notifications-store.ts, components/settings/notifications-section.ts
packages/frontend/sw.js                         # push and notificationclick
packages/tauri/src-tauri/src/main.rs           # the plugin, its capability and the click handler
```

## Devices and the outbox

- **`notification_devices`**: `id` (a UUID), `name`, `kind` (`webpush` or `tauri`), `enabled`, the push subscription (`endpoint`, `p256dh`, `auth`; a `webpush` device only) and `origin`, the page origin it registered from (the VAPID `sub`, as Apple refuses a token without a contact). A `webpush` device whose push service answered 404 or 410 keeps its row with no subscription (`subscribed: false`), so Settings can say to turn it on again; `PATCH` with a new subscription restores it.
- **`notification_outbox`**: what each device is to get, got, or must close: one row per device and tag, with the message (`OutboxMessage`: title, body, tag, url, as JSON), its `url`, `queued_at` and a `state`:
  - **`pending`**: queued, not given yet (the device may not have it now: *The in-use rule*);
  - **`delivered`**: given;
  - **`cleared`**: given, then cleared (*Clearing*), until the device is told, which deletes the row.

  A later notification with the same tag replaces the device's row, whatever its state.
- **`notification_vapid_keys`**: one row, made at the first use (`vapidKeys()`), the private JWK encrypted with the server's key (`crypto.ts`, as credentials are). It is never logged or sent: only the public key leaves the server (`GET /api/notifications/vapid-key`).
- The browser keeps its device ID in `localStorage` (`reins:notification-device`). A page whose device is not in the server's list forgets it (removed elsewhere).

## Sending

`Notifications.send` (`Models.notifications`) checks the input (a title; a session that exists; a `url` that is `/` or starts with `/#/`, the hash routes the page opens, so a click cannot leave Reins). While Reins is in use on a page (`inUse`), it stops there (`skipped: "in-use"`). Else it queues the message as `pending` for each enabled, subscribed device, and **flushes** the outbox.

**`flush`** (also on every presence change: below) drops `pending` rows older than the push TTL (24 h) and those of a device turned off or unsubscribed meanwhile, then gives each other `pending` row whose device may have it now (`audience`) a `DeviceNotification`: the message plus `clear`, the tags of the device's `cleared` rows (taken, so told once). Given: `delivered`. Not given (a push service error, the desktop app not running): the row is dropped, not retried. The rest stay `pending`. `send` resolves to `{ delivered, skipped, held }` for its own tag: `held` when some device's row is still pending. Outbox work runs one at a time (`inTurn`), so no row is given twice.

- **Web Push** (`sendWebPush`): one aes128gcm record, `TTL` 24 h, `Urgency: normal`, `Topic` (the tag's SHA-256, 32 base64url characters: the push service replaces a message it still holds for the device), a VAPID token valid 12 hours. 2xx: delivered. 404/410: the subscription is dropped (above). Any other status or a network failure (15 s timeout) is logged as a warning and not retried.
- **Tauri**: a `{ type: "notification", notification }` frame to each of the process's browser connections whose presence names the device. None open (the app is not running): not delivered. Never broadcast.
- **`test(deviceId)`** queues and gives it to one device whatever its switch or the in-use rule.

**Why our own Web Push:** the protocol is three HKDF derivations, one AES-GCM record and an ES256 JWT, all in WebCrypto; it is tested against RFC 8291's example (`__tests__/notifications/web-push.test.ts`). The `web-push` package would add a dependency (and `node:crypto`-based code paths Bun must support) for that, and a new dependency needs a full restart of `bun run dev`.

## The in-use rule

Each page sends `{ type: "presence", deviceId, level, url, idleMs }` over its socket (`NotificationDevice.reportPresence`): at once when its device, level or route changed, again at each connection, and every `PRESENCE_TICK_MS` (10 s) unchanged. `url` is its route as a notification's `url` (`routedUrl`: `/#/settings/nodes`, or `/`). `idleMs` is the time since the last input: on the desktop app, in any app of the computer (`systemIdleMs`), else on the page; it rides along with each report but is not a change. The server keeps `{ deviceId, level, url, lastInputAt, reportedAt }` (`reportedAt` = its time at arrival, `lastInputAt` = that less `idleMs`: the page's clock is not used) on the browser's `WsClient` (`ServerProcess.browsers`), so it outlives a reload with the socket; a closed socket takes it away. `level` is:

- **`using`**: Reins is in use on that page: `document.visibilityState === "visible"`, `document.hasFocus()`, and input (pointer, key, wheel, touch) within `IDLE_MS` (5 min; the 10 s resend notices it went idle).
- **`here`**: not `using`, but the user is at that computer in another app: the system had input within `IDLE_MS` (`platform.systemIdleMs()`). Only the desktop app can tell: its `system_idle_seconds` command (`CGEventSourceSecondsSinceLastEventType` on macOS; [tauri.md](tauri.md) *Notifications*). The resend polls it, so the app notices the Mac went idle within 10 s.
- **`away`**: neither. A browser is `using` or `away`.

**Reports expire.** A report older than `PRESENCE_TTL_MS` (30 s, three missed resends) counts as `away` (`currentPresences`), whatever it said: a page that cannot report any more keeps its socket, and its last `using` or `here` would otherwise stop or hold notifications for as long as the socket stays open. A locked iPhone keeps its sockets open and iOS can freeze the page before its `away` goes out; App Nap can pause the Mac app's timers. A stale report keeps its `lastInputAt`: that input happened, and only notifications queued before it are dropped (rule 3), which were queued before the report arrived. The app (`createApp`, `App.presenceChanged`) keeps one timer for the next expiry (`presenceExpiry`: the first fresh `using` or `here` report to go stale), set again at each presence change, and flushes when it fires: what a page that went quiet held goes out 30 s after its last report, with no message.

Pure functions in `audience.ts` decide from those:

1. **`inUse`: a page is `using` anywhere, so a new notification goes to no device.** The user is at a screen where Reins shows the unread dot.
2. **`audience(presences, deviceId)`: `now` or `later` for a pending row.** While any page is `using` or `here`, only the devices of those pages may have it now; the others wait (`later`). The phone stays quiet while the user works at the Mac in another app. Nobody there: every device may.
3. **`lastInput`: the latest `lastInputAt` of the open pages.** A pending row queued before it was seen: the user gave input at a computer after it arrived (the Mac shows it; a page shows the unread dot). `flush` drops it.

Whenever a presence changes (`App.presenceChanged`, from `ws.ts` and from the process's socket close in `server-process.ts`), the outbox is flushed: first each page used (`using`) on a route other than `/` clears the notifications whose `url` it is (`urlTags`, *Clearing*), then the rows queued before `lastInput` are dropped, then the rest are given where `audience` lets them. So when the user leaves the Mac (its report turns `away`, with the time of the last input), the phone gets only what arrived after it. Reading its session or clearing its tag drops a pending row first. A Mac app that quits while `here` closes its socket; one that sleeps or is paused stops reporting, and its report expires 30 s later: either way, what waited goes to the phone. The outbox is in the database, so a reload or restart keeps it; a row flushed by nothing (the server stopped meanwhile) waits for the next presence change or send.

**Checking a missed notification.** The server logs one info line for each notification skipped (`Notifications: skipped "<title>" (<tag>), Reins in use: <pages>`), held (`holding "<title>" (<tag>) for <devices>: <pages>`), dropped from the outbox (`dropped … for <devices>: seen, input at a computer since it came` or `older than 24 h`) and given (`"<title>" (<tag>) given to <devices>; not given to <devices>`). `<pages>` is each open page's report: `beepboop here 4s, browser using /#/tasks 2s, iPhone away (stale using, 41s ago)` (the device's name, else `browser`; the level as it counts; the report's age). `GET /api/health` lists the same live, as `pages`: `{ device, level, reported, url, reportedAgoMs, idleMs }`.

## Default events

The default events are one of Reins' own `onSettled` hooks (`coreSessionHooks` in `sessions/hooks/core.ts`, on the seam the extensions' `reins.sessions.onSettled` use). A runtime applies a run's end (`runSettled`, `sessions/session-runs.ts`), then tells the current app (`App.sessionSettled`, none during a reload's gap: that end notifies nothing) with `{ sessionId, status, result, error, unread }`, `result` the final reply on the run's branch, `unread` whether the run left the session unread (`runSettled` decides it and stores it as `activity_state = 'finished'`; the hook takes it from the settlement, as the row would read `running` while the runtime is still busy applying the end); the app runs the core hooks for every session, then those of the extension that started it, if one did. `Notifications.sessionSettled` reads the row and returns for a child (`parent_session_id`) or a hidden session (`background`). Then:

- **failed** and `notify_session_failed` not `false`: "Failed: <name>", the error as body;
- **completed** that left the session unread (`unread`) and `notify_session_finished` not `false`: "<name>", the start of `result` as plain text;
- otherwise (cancelled, a run whose task closed meanwhile): nothing.

The name is the session's name, else its first message, else "A session". The url is the session's (`sessionUrl`, `app-urls.ts`), and so is the tag (by default a notification's tag is its url), so a session's later notification replaces its earlier one.

## Clearing

Clearing is by tag, on one path: `Notifications.clear(tag)` (`reins.notifications.clear`, and `POST /api/notifications/clear` for a click on a notification) and `clearSession(id)` both end in `clearTags` (`notification-store.ts`), which drops the `pending` rows with those tags, marks the `delivered` ones `cleared`, and gives the tags that had either; those are broadcast as `{ type: "notifications_cleared", tags }`. A notification is about one page, its `url` (a session's is `/#/session/<id>`: `sessionUrl` in `app-urls.ts`, the `url` of `reins.sessions`' sessions). Using Reins on a route clears `urlTags(route)` (at the flush after that presence report): the notifications whose url is that route or a route above it at a `/` (`/#/session/x` for `/#/session/x/changes`; not `/`, as every visit to Reins would clear it). Reading a session (`Sessions.setUnread(id, false)`, the browser's mark-read, `PATCH /api/sessions/:id/activity`, also from the sidebar) clears its page's the same way (`clearSession`). Then each device closes them as it can:

- **a page that is open** (any device, the reader's too) closes its shown notifications with those tags (`platform.close`: the service worker registration's `getNotifications()`);
- **a device with Reins closed** gets the tags in the `clear` field of its next push (the service worker closes them before it shows the new one), or asks at its next connection (`POST /api/notifications/devices/:id/cleared`, `closeCleared`).

No push is sent only to clear: Safari revokes, and Chrome replaces, a push whose handler shows no notification. The Tauri plugin cannot remove a shown notification on macOS (`remove_active` does nothing there), so the desktop app's stay.

## The service worker

`sw.js` has no `fetch` handler (network-only, as before). `push` parses the JSON (a body that is not JSON still shows "Reins" with its text, as every push must show something), closes `clear`, and shows the notification with its tag, `/icon-192.png` and `data: { url }`. `notificationclick` closes it, posts its tag to `/api/notifications/clear` (seen: cleared on the other devices, a pending copy dropped), and focuses a window of the origin and posts it `{ type: "reins:open", url }` (the page navigates with the History API, `followPage`), or opens a window at the URL. Tests: `frontend/src/__tests__/sw.test.ts` runs the script against a fake worker global.

## Tauri

The page detects the app by `window.__TAURI_INTERNALS__` (`detectPlatform`) and registers a `tauri` device. It shows each `notification` frame with `plugin:notification|notify` (`extra` carries the URL and tag). The plugin is allowed only for the backend's origin ([tauri.md](tauri.md) *Notifications*). A click (`tap`) reaches the Rust `on_action` handler, which shows and focuses the window and dispatches `reins:notification-click` with `{ url, tag }` (the notification's `extra`) on the page, which opens the URL and clears the tag (`NotificationDevice.clicked`).

## Tests

- `backend/src/__tests__/notifications/web-push.test.ts`: RFC 8291's example message, fresh keys decrypting, the VAPID header, the request sent.
- `backend/src/__tests__/notifications/audience.test.ts`: the in-use rule, from presences alone; their expiry.
- `backend/src/__tests__/notifications/notifications.test.ts`: on a fake push service (`helpers/fake-push-service.ts`, which decrypts what it gets): registration, listing, removal; 410 and 500; the in-use rule; reports expiring (a fake clock: a stale `using` no longer skips, a stale `here` releases what it held at its expiry); the log lines; Tauri sockets; Send test; clearing (broadcast, `clear`, sync); each default event, their switches, children, hidden and aborted runs.
- `backend/src/__tests__/sdk-host/notifications.test.ts`: the API from a script, an extension and `search`; `ws.test.ts`: presence.
- `backend/src/__tests__/routes/health.test.ts`: the pages' reports.
- Frontend: `models/notifications.test.ts` (presence and its 10 s resend, turning on, showing, clearing), `components/settings/notifications-section.test.ts`, `sw.test.ts`.
