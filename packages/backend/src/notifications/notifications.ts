/**
 * Notifications (docs/dev/notifications.md): queued in the outbox for every device that turned them on, and
 * given to each by Web Push or over its Tauri app's socket when the in-use rule lets it (`audience.ts`);
 * cleared on every device by tag, when one is clicked or its session read.
 */

import { randomUUID } from "crypto";
import { firstMessage, getSession } from "../session-store.js";
import { getSetting } from "../settings-store.js";
import { logger } from "../logger.js";
import type { BrowserPresence, PresenceLevel, ServerProcess } from "../state.js";
import { createBroadcast } from "../models/broadcast.js";
import { clearTags, getDevice, listDevices, pendingNotifications, queueNotification, settleNotification, takeClearedTags, urlTags, updateDevice, vapidKeys, type DeviceTarget, type OutboxMessage, type PendingNotification } from "./notification-store.js";
import { audience, currentPresences, inUse, lastInput, presenceExpiry, stale } from "./audience.js";
import { sendWebPush } from "./web-push.js";
import { DeviceNotFoundError, NotificationDevices } from "./devices.js";
import { sessionUrl } from "../app-urls.js";
import type { NotificationOptions, NotificationResult, SessionSettlement } from "@reins/sdk/server";

/** What a device is given: by Web Push (its service worker shows it) or over the socket (the Tauri app shows it).
 * `clear`: tags of its earlier notifications cleared since it was last told. */
export interface DeviceNotification extends OutboxMessage {
  clear: string[];
}


/** An open page's last report, as `/api/health` shows it: `level` is how it counts now (a stale report is
 * `away`), `reported` what the page said. */
export interface PageReport {
  device: string | null;
  level: PresenceLevel;
  reported: PresenceLevel;
  url: string;
  reportedAgoMs: number;
  idleMs: number;
}

export const MAX_TITLE = 200;
export const MAX_BODY = 1000;
const PUSH_TIMEOUT_MS = 15_000;
/** A push service keeps a notification this long while the device is away (offline, off). */
const PUSH_TTL_SECONDS = 24 * 3600;

/** Sends in progress, so a test (and nothing else) can wait for them. */
const pending = new Set<Promise<unknown>>();

export async function notificationsIdle(): Promise<void> {
  while (pending.size > 0) await Promise.allSettled(pending);
}

function track<T>(work: Promise<T>): Promise<T> {
  pending.add(work);
  void work.finally(() => pending.delete(work)).catch(() => undefined);
  return work;
}

let outboxTurn: Promise<unknown> = Promise.resolve();

/** Work on the outbox runs one at a time, so no pending notification is given twice. */
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const run = outboxTurn.then(work);
  outboxTurn = run.catch(() => undefined);
  return track(run);
}


/** A notification in the log: its title, short, and tag. */
function described({ title, tag }: OutboxMessage): string {
  return `${JSON.stringify(excerpt(title, 60))} (${tag})`;
}

function byTag(rows: readonly PendingNotification[]): PendingNotification[][] {
  const tags = new Map<string, PendingNotification[]>();
  for (const each of rows) tags.set(each.message.tag, [...tags.get(each.message.tag) ?? [], each]);
  return [...tags.values()];
}

function excerpt(text: string | null | undefined, max: number): string | null {
  const flat = text?.replace(/\s+/g, " ").trim();
  if (!flat) return null;
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** A session's Markdown (its first message, a reply) as a notification shows it: plain text. A caller's own
 * title and body are sent as given, unless it says they are Markdown (`markdown: true`). */
export function plainText(markdown: string | null | undefined): string | null {
  if (!markdown) return null;
  return markdown
    .replace(/```[^\n]*\n?/g, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, "")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[^\w*])[*_]([^*_\s][^*_]*?)[*_](?=[^\w*]|$)/g, "$1$2")
    .replace(/`([^`]*)`/g, "$1");
}

export class Notifications {
  constructor(private readonly process: ServerProcess) {}

  /** The devices that turned notifications on. */
  readonly devices = new NotificationDevices();

  /** The server's VAPID public key, for a browser's `pushManager.subscribe`. */
  async vapidKey(): Promise<string> {
    return (await vapidKeys()).publicKey;
  }

  /** To every enabled device, unless Reins is in use on one (`skipped: "in-use"`): queued for each, then given
   * to those that may have it now (`audience`). Resolves once each of those was tried. */
  async send(input: NotificationOptions): Promise<NotificationResult> {
    return this.sendMessage(this.message(input));
  }

  private sendMessage(message: OutboxMessage): Promise<NotificationResult> {
    if (inUse(this.presences())) {
      logger.info(`Notifications: skipped ${described(message)}, Reins in use: ${this.describePages()}`);
      return Promise.resolve({ delivered: 0, skipped: "in-use", held: false });
    }
    return inTurn(async () => {
      queueNotification(listDevices().filter(device => device.enabled && device.subscribed).map(device => device.id), message);
      const { delivered, waiting } = await this.flushOutbox();
      const held = waiting.filter(each => each.message.tag === message.tag);
      if (held.length > 0) logger.info(`Notifications: holding ${described(message)} for ${this.deviceNames(held)}: ${this.describePages()}`);
      return {
        delivered: delivered.filter(each => each.message.tag === message.tag).length,
        skipped: null,
        held: held.length > 0,
      };
    });
  }

  /** After a presence change: clears the notifications of the url a page is used on, drops the pending ones
   * that arrived before the user's last input (seen at that computer), and gives each other pending one to its
   * device if it may have it now. Resolves to how many were given (docs/dev/notifications.md *The outbox*). */
  flush(): Promise<number> {
    return inTurn(async () => (await this.flushOutbox()).delivered.length);
  }

  private async flushOutbox(): Promise<{ delivered: PendingNotification[]; waiting: PendingNotification[] }> {
    const presences = this.presences();
    for (const { level, url } of presences) if (level === "using") this.clearAll(urlTags(url));
    const expired = Date.now() - PUSH_TTL_SECONDS * 1000;
    const dropBefore = new Date(Math.max(expired, lastInput(presences) ?? expired)).toISOString();
    const devices = new Map(listDevices().map(device => [device.id, device]));
    const outbox = pendingNotifications(dropBefore);
    for (const rows of byTag(outbox.dropped)) {
      const reason = rows[0]!.queuedAt < new Date(expired).toISOString() ? "older than 24 h" : "seen, input at a computer since it came";
      logger.info(`Notifications: dropped ${described(rows[0]!.message)} for ${this.deviceNames(rows, devices)}: ${reason}`);
    }
    const delivered: PendingNotification[] = [];
    const missed: PendingNotification[] = [];
    const waiting: PendingNotification[] = [];
    const tries: Promise<void>[] = [];
    for (const each of outbox.pending) {
      const device = devices.get(each.deviceId);
      if (!device?.enabled || !device.subscribed) settleNotification(each.deviceId, each.message.tag, false);
      else if (audience(presences, device.id) === "later") waiting.push(each);
      else {
        tries.push(this.deliver(device, each.message).then(given => {
          settleNotification(device.id, each.message.tag, given);
          (given ? delivered : missed).push(each);
        }));
      }
    }
    await Promise.all(tries);
    for (const rows of byTag([...delivered, ...missed])) {
      const given = rows.filter(each => delivered.includes(each));
      const notGiven = rows.filter(each => missed.includes(each));
      const to = [given.length > 0 ? `given to ${this.deviceNames(given, devices)}` : "", notGiven.length > 0 ? `not given to ${this.deviceNames(notGiven, devices)}` : ""];
      logger.info(`Notifications: ${described(rows[0]!.message)} ${to.filter(Boolean).join("; ")}`);
    }
    return { delivered, waiting };
  }

  /** To one device, whether or not Reins is in use or the device is turned off: Settings' "Send test".
   * Resolves to whether it was given to the device (a Tauri app that is not running is not). */
  test(deviceId: string): Promise<boolean> {
    const device = getDevice(deviceId);
    if (!device) throw new DeviceNotFoundError();
    const message = this.message({ title: "Reins", body: `Notifications work on ${device.name}.`, tag: `test:${device.id}` });
    return inTurn(async () => {
      queueNotification([device.id], message);
      const given = await this.deliver(device, message);
      settleNotification(device.id, message.tag, given);
      return given;
    });
  }

  /** The notifications with this tag are cleared on every device, and a held copy is dropped
   * (docs/dev/notifications.md *Clearing*). False when there was none to clear. */
  clear(tag: string): boolean {
    return this.clearAll([tag]);
  }

  /** The session was read: the notifications of its url are cleared, as visiting it does. */
  clearSession(sessionId: string): void {
    this.clearAll(urlTags(sessionUrl(sessionId)));
  }

  private clearAll(tags: readonly string[]): boolean {
    const cleared = clearTags(tags);
    if (cleared.length > 0) createBroadcast(this.process)({ type: "notifications_cleared", tags: cleared });
    return cleared.length > 0;
  }

  /** The tags of the device's notifications cleared since it was last told, which it closes now. */
  takeCleared(deviceId: string): string[] {
    if (!getDevice(deviceId)) throw new DeviceNotFoundError();
    return takeClearedTags(deviceId);
  }

  /** The default events, a core `onSettled` hook (`sessions/hooks/core.ts`): a top-level session that is not
   * hidden left unread by a completed run, or whose run failed, each when its setting is on (the default). */
  sessionSettled(settlement: SessionSettlement): Promise<NotificationResult | null> {
    return track(this.settledNow(settlement).catch((error: unknown) => {
      logger.error(`Notifying the end of session ${settlement.sessionId}'s run failed:`, error);
      return null;
    }));
  }

  private async settledNow({ sessionId, status, result, error }: SessionSettlement): Promise<NotificationResult | null> {
    const row = getSession(sessionId);
    if (!row || row.parent_session_id || row.background) return null;
    const name = excerpt(row.name, 80) ?? excerpt(plainText(firstMessage(sessionId)), 80) ?? "A session";
    const url = sessionUrl(sessionId);
    if (status === "failed" && getSetting("notify_session_failed") !== false) {
      return this.send({ title: `Failed: ${name}`, body: excerpt(error, MAX_BODY) ?? "The run failed.", url });
    }
    // Unread: the run left something the user has not opened (`runSettled` set it before the hooks run).
    if (status === "completed" && row.activity_state === "finished" && getSetting("notify_session_finished") !== false) {
      return this.send({ title: name, body: excerpt(plainText(result), 300) ?? "Finished.", url });
    }
    return null;
  }

  private message({ title: given, body: givenBody, tag, url = "/", markdown = false }: NotificationOptions): OutboxMessage {
    const title = markdown ? plainText(given) ?? "" : given;
    const body = markdown ? plainText(givenBody) ?? undefined : givenBody;
    const trimmed = title.trim();
    if (!trimmed) throw new Error("A notification needs a title");
    // The page opens a hash route (`followPage`); anything else could leave Reins.
    if (url !== "/" && !url.startsWith("/#/")) throw new Error("A notification's url must be a Reins route: / or /#/…");
    return {
      title: trimmed.slice(0, MAX_TITLE),
      body: excerpt(body, MAX_BODY),
      // A page's later notification replaces its earlier one; `/` is no page in particular.
      tag: tag?.trim() || (url === "/" ? `notification:${randomUUID()}` : url),
      url,
    };
  }

  /** Gives the device the notification, with the tags it must close; false when it could not be given.
   * Never rejects. */
  private async deliver(device: DeviceTarget, message: OutboxMessage): Promise<boolean> {
    const notification: DeviceNotification = { ...message, clear: takeClearedTags(device.id) };
    return device.kind === "tauri" ? this.deliverToSockets(device, notification) : await this.push(device, notification);
  }

  /** The pages' reports as they count now: a stale one as `away`. */
  private presences(): BrowserPresence[] {
    return currentPresences(this.reports(), Date.now());
  }

  private reports(): BrowserPresence[] {
    return [...this.process.browsers].flatMap(browser => browser.presence ? [browser.presence] : []);
  }

  /** When a page's report goes stale next, which may let held notifications go (`App.presenceChanged`
   * flushes then); null when no fresh one says the user is there. */
  presenceExpiry(): number | null {
    return presenceExpiry(this.reports(), Date.now());
  }

  /** What each open page last said, for the log and `/api/health`. */
  pages(): PageReport[] {
    const now = Date.now();
    const names = new Map(listDevices().map(device => [device.id, device.name]));
    return this.reports().map(presence => ({
      device: presence.deviceId === null ? null : names.get(presence.deviceId) ?? presence.deviceId,
      level: stale(presence, now) ? "away" : presence.level,
      reported: presence.level,
      url: presence.url,
      reportedAgoMs: now - presence.reportedAt,
      idleMs: now - presence.lastInputAt,
    }));
  }

  /** One line of the pages' reports: `beepboop here 4s, browser using /#/session/x 2s, iPhone away (stale using, 41s ago)`. */
  private describePages(): string {
    const pages = this.pages().map(({ device, level, reported, url, reportedAgoMs }) => {
      const age = `${Math.round(reportedAgoMs / 1000)}s`;
      const where = level === "using" ? ` ${url}` : "";
      return `${device ?? "browser"} ${level}${where} ${level === reported ? age : `(stale ${reported}, ${age} ago)`}`;
    });
    return pages.length > 0 ? pages.join(", ") : "no pages open";
  }

  private deviceNames(rows: readonly PendingNotification[], devices = new Map(listDevices().map(device => [device.id, device]))): string {
    return rows.map(each => devices.get(each.deviceId)?.name ?? each.deviceId).join(", ");
  }

  /** A Tauri app gets it over its own socket: only while it runs. */
  private deliverToSockets(device: DeviceTarget, notification: DeviceNotification): boolean {
    const frame = JSON.stringify({ type: "notification", notification });
    let delivered = false;
    for (const browser of this.process.browsers) {
      if (browser.presence?.deviceId !== device.id) continue;
      try {
        browser.ws.send(frame);
        delivered = true;
      } catch { /* a closing socket */ }
    }
    return delivered;
  }

  private async push(device: DeviceTarget, notification: DeviceNotification): Promise<boolean> {
    if (!device.subscription) return false;
    try {
      const status = await sendWebPush(device.subscription, notification, {
        vapid: await vapidKeys(),
        subject: device.origin?.startsWith("https://") ? device.origin : "mailto:notifications@reins.invalid",
        topic: notification.tag,
        ttlSeconds: PUSH_TTL_SECONDS,
        signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      });
      if (status >= 200 && status < 300) return true;
      if (status === 404 || status === 410) {
        logger.info(`Notifications: the push service dropped device ${device.name}'s subscription (${status}); it is kept unsubscribed`);
        updateDevice(device.id, { subscription: null });
      } else {
        logger.warn(`Notifications: the push service refused a notification for device ${device.name} (HTTP ${status})`);
      }
    } catch (error) {
      logger.warn(`Notifications: could not reach the push service for device ${device.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return false;
  }
}

