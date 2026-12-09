/**
 * Settings → Notifications: the devices that turned notifications on, this page's own (`NotificationDevice`),
 * and the event switches (settings `notify_session_finished`, `notify_session_failed`, on unless set false).
 */

import type { NotificationDevice as DeviceView } from "@backend/notifications/notification-store.js";
import type { ReinsClient } from "@reins/client";
import { api } from "../api.js";
import type { NotificationDevice } from "../notifications.js";
import { ServerSetting, loadServerSettings, type SettingsEndpoint } from "../server-setting.js";

export type NotificationEvent = "notify_session_finished" | "notify_session_failed";
export const NOTIFICATION_EVENTS: readonly { key: NotificationEvent; label: string; description: string }[] = [
  { key: "notify_session_finished", label: "A session finishes", description: "A top-level session's run ends while you are not using Reins." },
  { key: "notify_session_failed", label: "A run fails", description: "A top-level session's run fails." },
];

/** What the store asks of the server about devices: part of `api.notifications`. */
export type NotificationsStoreApi = Pick<ReinsClient["notifications"], "devices" | "update" | "remove" | "test">;

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

export class NotificationsStore {
  devices: DeviceView[] = [];
  loaded = false;
  /** Turning this page's notifications on. */
  turningOn = false;

  private listeners = new Set<() => void>();
  private readonly eventSettings: Record<NotificationEvent, ServerSetting<NotificationEvent>>;

  /** `settings`: where the event switches are kept, the server's settings unless given. */
  constructor(readonly device: NotificationDevice, private readonly server: NotificationsStoreApi = api.notifications, settings?: SettingsEndpoint) {
    const eventSetting = (key: NotificationEvent) => new ServerSetting({ key, fallback: true, is: isBoolean, settings });
    this.eventSettings = { notify_session_finished: eventSetting("notify_session_finished"), notify_session_failed: eventSetting("notify_session_failed") };
    for (const setting of Object.values(this.eventSettings)) setting.subscribe(() => this.notify());
    device.subscribe(() => { void this.load(); });
  }

  /** Which events notify; each is on unless set false. */
  get events(): Record<NotificationEvent, boolean> {
    return { notify_session_finished: this.eventSettings.notify_session_finished.value, notify_session_failed: this.eventSettings.notify_session_failed.value };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  /** This page's device, when the server has it. */
  get current(): DeviceView | null {
    return this.devices.find(({ id }) => id === this.device.deviceId) ?? null;
  }

  /** Whether this page should offer "Turn on": it is no device yet, or one whose push subscription was dropped. */
  get canTurnOn(): boolean {
    return this.current === null || !this.current.subscribed;
  }

  async load(): Promise<void> {
    const [devices] = await Promise.all([this.server.devices(), loadServerSettings(Object.values(this.eventSettings))]);
    this.devices = devices;
    this.loaded = true;
    // Removed on another device: this page is none now.
    if (this.device.deviceId && !devices.some(({ id }) => id === this.device.deviceId)) await this.device.forget();
    this.notify();
  }

  async turnOn(): Promise<void> {
    this.turningOn = true;
    this.notify();
    try {
      await this.device.turnOn();
    } finally {
      this.turningOn = false;
      this.notify();
    }
  }

  async rename(id: string, name: string): Promise<void> {
    this.replace(await this.server.update(id, { name }));
  }

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    this.replace(await this.server.update(id, { enabled }));
  }

  async remove(id: string): Promise<void> {
    await this.server.remove(id);
    this.devices = this.devices.filter((device) => device.id !== id);
    if (id === this.device.deviceId) await this.device.forget();
    this.notify();
  }

  test(id: string): Promise<{ delivered: boolean }> {
    return this.server.test(id);
  }

  /** Shown at once; put back when it cannot be stored, and the caller is told why. */
  setEvent(key: NotificationEvent, on: boolean): Promise<void> {
    return this.eventSettings[key].set(on);
  }

  private replace(device: DeviceView): void {
    this.devices = this.devices.map((each) => each.id === device.id ? device : each);
    this.notify();
  }
}
