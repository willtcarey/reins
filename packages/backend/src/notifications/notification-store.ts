/**
 * Notification devices, the outbox (what each device is to get, got, or must close) and the server's VAPID
 * keys (migration 068; docs/dev/notifications.md *The outbox*).
 */

import { randomUUID } from "crypto";
import { getDb } from "../app-globals.js";
import { decrypt, encrypt } from "../crypto.js";
import { generateVapidKeys, type PushSubscriptionInfo, type VapidKeys } from "./web-push.js";

export type DeviceKind = "webpush" | "tauri";

/** A device as Settings lists it. `subscribed`: it can be sent to (a Web Push device whose push service
 * dropped its subscription is not, until it turns notifications on again; a Tauri device always is). */
export interface NotificationDevice {
  id: string;
  name: string;
  kind: DeviceKind;
  enabled: boolean;
  subscribed: boolean;
  createdAt: string;
}

/** A device with what sending to it needs. */
export interface DeviceTarget extends NotificationDevice {
  subscription: PushSubscriptionInfo | null;
  /** The page origin it registered from, for the VAPID subject. */
  origin: string | null;
}

interface DeviceRow {
  id: string;
  name: string;
  kind: DeviceKind;
  enabled: 0 | 1;
  endpoint: string | null;
  p256dh: string | null;
  auth: string | null;
  origin: string | null;
  created_at: string;
}

function toTarget(row: DeviceRow): DeviceTarget {
  const subscription = row.endpoint && row.p256dh && row.auth ? { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } } : null;
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    enabled: row.enabled === 1,
    subscribed: row.kind === "tauri" || subscription !== null,
    createdAt: row.created_at,
    subscription,
    origin: row.origin,
  };
}

export function deviceView({ subscription: _subscription, origin: _origin, ...device }: DeviceTarget): NotificationDevice {
  return device;
}

export function listDevices(): DeviceTarget[] {
  return getDb().query<DeviceRow, []>("SELECT * FROM notification_devices ORDER BY rowid").all().map(toTarget);
}

export function getDevice(id: string): DeviceTarget | null {
  const row = getDb().query<DeviceRow, [string]>("SELECT * FROM notification_devices WHERE id = ?").get(id);
  return row ? toTarget(row) : null;
}

export function createDevice(input: { name: string; kind: DeviceKind; subscription: PushSubscriptionInfo | null; origin: string | null }): DeviceTarget {
  const id = randomUUID();
  const { subscription } = input;
  getDb().query("INSERT INTO notification_devices (id, name, kind, endpoint, p256dh, auth, origin) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, input.name, input.kind, subscription?.endpoint ?? null, subscription?.keys.p256dh ?? null, subscription?.keys.auth ?? null, input.origin);
  return getDevice(id)!;
}

/** Returns the device after, or null for an unknown one. */
export function updateDevice(id: string, changes: { name?: string; enabled?: boolean; subscription?: PushSubscriptionInfo | null; origin?: string | null }): DeviceTarget | null {
  const db = getDb();
  db.transaction(() => {
    if (changes.name !== undefined) db.query("UPDATE notification_devices SET name = ? WHERE id = ?").run(changes.name, id);
    if (changes.enabled !== undefined) db.query("UPDATE notification_devices SET enabled = ? WHERE id = ?").run(changes.enabled ? 1 : 0, id);
    if (changes.subscription !== undefined) {
      const { subscription } = changes;
      db.query("UPDATE notification_devices SET endpoint = ?, p256dh = ?, auth = ? WHERE id = ?")
        .run(subscription?.endpoint ?? null, subscription?.keys.p256dh ?? null, subscription?.keys.auth ?? null, id);
    }
    if (changes.origin !== undefined) db.query("UPDATE notification_devices SET origin = ? WHERE id = ?").run(changes.origin, id);
  })();
  return getDevice(id);
}

/** False for an unknown device. */
export function deleteDevice(id: string): boolean {
  return getDb().query("DELETE FROM notification_devices WHERE id = ?").run(id).changes > 0;
}

/** What a device is given for one notification (its `clear` is added at delivery). */
export interface OutboxMessage {
  title: string;
  body: string | null;
  tag: string;
  url: string;
}

export interface PendingNotification {
  deviceId: string;
  message: OutboxMessage;
  queuedAt: string;
}

/** Queues the message for each device: `pending`, replacing what the device had with its tag. */
export function queueNotification(deviceIds: readonly string[], message: OutboxMessage): void {
  const db = getDb();
  const upsert = db.query(
    `INSERT INTO notification_outbox (device_id, tag, url, message, state) VALUES (?, ?, ?, ?, 'pending')
     ON CONFLICT(device_id, tag) DO UPDATE SET url = excluded.url, message = excluded.message,
       state = 'pending', queued_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
  );
  db.transaction(() => {
    for (const deviceId of deviceIds) upsert.run(deviceId, message.tag, message.url, JSON.stringify(message));
  })();
}

/** The pending notifications, oldest first; those queued before `dropBefore` (an ISO time) are dropped,
 * and given as `dropped`. */
export function pendingNotifications(dropBefore: string): { pending: PendingNotification[]; dropped: PendingNotification[] } {
  const db = getDb();
  const dropped = db.query<OutboxRow, [string]>("DELETE FROM notification_outbox WHERE state = 'pending' AND queued_at < ? RETURNING device_id, message, queued_at")
    .all(dropBefore).map(toPending);
  const pending = db.query<OutboxRow, []>(
    "SELECT device_id, message, queued_at FROM notification_outbox WHERE state = 'pending' ORDER BY queued_at, rowid",
  ).all().map(toPending);
  return { pending, dropped };
}

interface OutboxRow { device_id: string; message: string; queued_at: string }

const toPending = (row: OutboxRow): PendingNotification => ({ deviceId: row.device_id, message: JSON.parse(row.message), queuedAt: row.queued_at });

/** The device was given its pending notification with this tag (`delivered`), or could not be (dropped: it is
 * not retried). A notification cleared meanwhile stays cleared. */
export function settleNotification(deviceId: string, tag: string, delivered: boolean): void {
  getDb().query(delivered
    ? "UPDATE notification_outbox SET state = 'delivered' WHERE device_id = ? AND tag = ? AND state = 'pending'"
    : "DELETE FROM notification_outbox WHERE device_id = ? AND tag = ? AND state = 'pending'").run(deviceId, tag);
}

/** The tags of the notifications, pending or delivered, that open `visited` or a route above it (one of
 * `/#/session/x` for `/#/session/x/changes`), but `/`: those visiting it clears. */
export function urlTags(visited: string): string[] {
  return getDb().query<{ tag: string }, [string, string]>(
    `SELECT DISTINCT tag FROM notification_outbox
     WHERE state != 'cleared' AND url != '/' AND (url = ?1 OR substr(?2, 1, length(url) + 1) = url || '/')
     ORDER BY tag`,
  ).all(visited, visited).map(row => row.tag);
}

/** Drops the pending notifications with these tags and marks the delivered ones cleared. Gives those of the
 * tags that had either, in order. */
export function clearTags(tags: readonly string[]): string[] {
  if (tags.length === 0) return [];
  const db = getDb();
  const list = `(${tags.map(() => "?").join(", ")})`;
  return db.transaction(() => {
    const cleared = db.query<{ tag: string }, string[]>(
      `SELECT DISTINCT tag FROM notification_outbox WHERE state != 'cleared' AND tag IN ${list} ORDER BY tag`,
    ).all(...tags).map(row => row.tag);
    db.query(`DELETE FROM notification_outbox WHERE state = 'pending' AND tag IN ${list}`).run(...tags);
    db.query(`UPDATE notification_outbox SET state = 'cleared' WHERE state = 'delivered' AND tag IN ${list}`).run(...tags);
    return cleared;
  })();
}

/** The device's cleared notifications' tags, forgotten as it is told now. */
export function takeClearedTags(deviceId: string): string[] {
  return getDb().query<{ tag: string }, [string]>(
    "DELETE FROM notification_outbox WHERE device_id = ? AND state = 'cleared' RETURNING tag",
  ).all(deviceId).map(row => row.tag);
}

let creatingKeys: Promise<VapidKeys> | null = null;

/** The server's VAPID keys, made at the first use and kept, the private key encrypted. */
export async function vapidKeys(): Promise<VapidKeys> {
  const stored = readVapidKeys();
  if (stored) return stored;
  creatingKeys ??= generateVapidKeys().then(keys => {
    getDb().query("INSERT OR IGNORE INTO notification_vapid_keys (id, public_key, private_key) VALUES (1, ?, ?)")
      .run(keys.publicKey, encrypt(JSON.stringify(keys.privateKey)));
    return readVapidKeys()!;
  }).finally(() => { creatingKeys = null; });
  return creatingKeys;
}

function readVapidKeys(): VapidKeys | null {
  const row = getDb().query<{ public_key: string; private_key: string }, []>("SELECT public_key, private_key FROM notification_vapid_keys WHERE id = 1").get();
  return row ? { publicKey: row.public_key, privateKey: JSON.parse(decrypt(row.private_key)) } : null;
}
