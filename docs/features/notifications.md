# Notifications

Reins can tell you on your phone or your desktop when a session finishes or fails while you are away. It sends to every device on which you turned notifications on:

- **an iPhone or iPad**, with Reins installed as a Home Screen app (Web Push);
- **the desktop app** (Tauri, on a Mac), as native macOS notifications;
- **a desktop browser** that supports Web Push (Chrome, Edge, Firefox, Safari), as a bonus.

## Turn them on

### On an iPhone

iOS shows web notifications only for an app installed from the Home Screen, and asks permission only after a tap.

1. Open the Reins address in **Safari** (for example `https://bigbox.otter-byzantine.ts.net:8443`).
2. Tap **Share**, then **Add to Home Screen**, then **Add**.
3. Open **Reins from the Home Screen** (not from Safari).
4. Go to **Settings → Notifications** and tap **Turn on notifications**. Tap **Allow** in the prompt.

In Safari itself, Settings → Notifications says that you must add Reins to the Home Screen first. If you removed the app, or iOS dropped its subscription, the device shows **not subscribed**: open the app and tap **Turn on notifications again**.

### In the desktop app

Open **Settings → Notifications** in the Reins app and click **Turn on notifications**. The first notification can make macOS ask whether REINS may show notifications: click **Allow**. To change it later, use **System Settings → Notifications → REINS**.

The desktop app shows notifications **only while it runs** (also when its window is hidden, minimized or behind other windows), not after you quit it. It gets them over its connection to the server, not from a push service. macOS does not let it remove a notification it showed, so a notification in the desktop app stays in Notification Centre after you read its session.

## When you get one

- **A session finishes:** a top-level session's run completes and leaves it unread (the moment the amber dot appears). The notification has the session's name (else its first message) and the start of its last reply, as plain text (Markdown removed).
- **A run fails:** a top-level session's run fails. The notification has the error.

Each event has its own switch under **Settings → Notifications → Events**. Both are on by default. Sub-sessions (started by another session) and hidden sessions (started by extensions in the background) never notify. A run that you stopped does not notify.

**Not while you use Reins.** While Reins is open, visible and in focus on any device, and you used it in the last 5 minutes, no device gets a notification: you see the unread dot where you are.

**Only the Mac while you are at the Mac.** While you use your Mac in another app (the desktop app is running and the Mac had keyboard, mouse or trackpad input in the last 5 minutes), only the Mac shows the notification. Your phone and other devices get it when you leave the Mac (5 minutes without input, the Mac asleep, or the desktop app quit), and only if you did not see it:

- **you used the Mac after it arrived** (any input, in any app): you were there to see it, so the phone does not get it;
- **you read its session, clicked it, or visited its page**: it is cleared everywhere;
- **it waited more than 24 hours**: it is dropped.

So the phone gets what arrived after you last touched the Mac.

Each open Reins page tells the server every 10 seconds whether you are using it. A page that stops telling (a locked iPhone, a Mac asleep, the desktop app paused by macOS) counts as away 30 seconds after it last did: it no longer stops notifications, and what was kept for your phone goes to it then.

So when you work at the Mac, your phone stays quiet; when you walk away, the notifications that came meanwhile follow you to the phone.

**"from REINS".** iOS writes "from" and the Home Screen app's name under the title of every web app's notification, and a web app cannot remove it. The name is the one you gave the icon when you added it to the Home Screen: to change it, remove the icon and add it again with another name.

**Click to open.** Clicking a notification opens Reins at its page (the session, or the page its sender chose): on the iPhone it opens the Home Screen app, in the desktop app it brings the window forward. The click also counts as seen: the notification is removed from your other devices, and a copy kept for the phone while you were at the Mac is dropped.

**Cleared on read.** When you click a notification, read its session, or use Reins on its page (its `url`, for one that is not about a session) on any device, its notifications are removed from your other devices: at once on a device where Reins is open, else the next time the device opens Reins or gets a notification. (The desktop app cannot remove them, above.) A later notification about the same session replaces the earlier one.

## Devices

**Settings → Notifications → Devices** lists every device that turned notifications on: its name (you can rename it), its kind (**Web Push** or **Desktop app**), a switch to stop and start its notifications, **Send test**, and **Remove**. The device you are on is marked **(this device)**.

**Send test** sends a notification to that device at once, even while you use Reins and even when its switch is off. For the desktop app, it says so when the app is not running.

## From scripts and extensions

Agents and extensions send their own notifications with `reins.notifications.send`:

```js
return await reins.notifications.send({
  title: "Deploy finished",
  body: "api is live",
  url: (await reins.sessions.current()).url, // a click opens the session; reading it clears the notification
  tag: "deploy:api",                              // replaces an earlier notification with this tag
});
// → { delivered: 1, skipped: null, held: false }; { delivered: 0, skipped: "in-use", held: false } while you use Reins;
//   held: true while you are at the Mac with Reins behind (the other devices get it when you leave)
```

`title` is required (at most 200 characters); `body` (at most 1000), `url` and `tag` are optional. The title and body are sent as given. For text that is Markdown, such as an agent's reply or an ask, add `markdown: true`: they are then sent as plain text (no `**`, backticks or link URLs), as Reins sends a session's reply. It is not the default, so plain text with `*` or `_` in it is kept. A notification is about a page of Reins, its `url` (`/` by default); a session's page is its `url` (`/#/session/<id>`, from `reins.sessions.get` or `current()`). By default its tag is its url, so a page's later notification replaces its earlier one; one about `/` is new each time unless you give a tag. The rules for when Reins is in use, and for when you are at the Mac, apply here too.

**Not about a session.** A notification can be about anything: a node, an Inbox item, a deploy. Give it a `tag` to name it, and a `url` for what a click opens, a Reins route (`/`, or one that starts with `/#/`):

```js
await reins.notifications.send({ title: "Node beepboop is offline", tag: "node:beepboop", url: "/#/settings/nodes" });
// later, when it is back:
await reins.notifications.clear("node:beepboop"); // → { cleared: true }
```

`reins.notifications.clear(tag)` removes the notifications with that tag from every device (at once where Reins is open, else when the device next opens Reins or gets a notification). A copy kept for the phone while you were at the Mac is dropped, so the phone never gets it. Visiting a notification's page in Reins, or a page under it (a session's Changes for its session), clears it the same way; reading a session elsewhere (marking it read) clears its page's notifications too.

## Not yet

Quiet hours, other channels (Slack, ntfy) and notifications from the Inbox.
