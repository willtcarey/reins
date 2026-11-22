/**
 * Who gets a notification, and when (docs/dev/notifications.md *The in-use rule*): from what the open pages
 * say of themselves (`BrowserPresence`), and nothing else.
 */

import type { BrowserPresence } from "../state.js";

/** Reins is in use on some page: a new notification goes to nobody, as the user sees the unread dot there. */
export function inUse(presences: Iterable<BrowserPresence>): boolean {
  for (const presence of presences) if (presence.level === "using") return true;
  return false;
}

/** The latest input the pages report (on the desktop app, in any app of its computer); null with none open.
 * A notification that waits for the user to leave a computer and arrived before it was seen there. */
export function lastInput(presences: Iterable<BrowserPresence>): number | null {
  let latest: number | null = null;
  for (const presence of presences) latest = Math.max(latest ?? presence.lastInputAt, presence.lastInputAt);
  return latest;
}

/**
 * Whether a device may be given a pending notification now. While the user is at a computer (Reins in use,
 * or another app in use on the desktop app's computer), only that computer's device may: the others wait
 * until the user leaves. Nobody there: every device may.
 */
export function audience(presences: Iterable<BrowserPresence>, deviceId: string): "now" | "later" {
  let someoneHere = false;
  for (const presence of presences) {
    if (presence.level === "away") continue;
    if (presence.deviceId === deviceId) return "now";
    someoneHere = true;
  }
  return someoneHere ? "later" : "now";
}
