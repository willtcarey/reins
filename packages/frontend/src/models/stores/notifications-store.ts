/**
 * Settings → Notifications: the devices that turned notifications on, this page's own (`NotificationDevice`),
 * and the event switches (settings `notify_session_finished`, `notify_session_failed`, on unless set false).
 */

import type { NotificationDevice as DeviceView } from "@backend/notifications/notification-store.js";
import type { ReinsClient } from "@reins/client";
import { api } from "../api.js";
import type { NotificationDevice } from "../notifications.js";

export type NotificationEvent = "notify_session_finished" | "notify_session_failed";
export const NOTIFICATION_EVENTS: readonly { key: NotificationEvent; label: string; description: string }[] = [
  { key: "notify_session_finished", label: "A session finishes", description: "A top-level session's run ends while you are not using Reins." },
  { key: "notify_session_failed", label: "A run fails", description: "A top-level session's run fails." },
];

/** What the store asks of the server: part of `api.notifications`, and the event settings. */
export type NotificationsStoreApi = Pick<ReinsClient["notifications"], "devices" | "update" | "remove" | "test"> & {
  readEvents(): Promise<Partial<Record<NotificationEvent, boolean>>>;
  writeEvent(key: NotificationEvent, on: boolean): Promise<void>;
};

const serverApi: NotificationsStoreApi = {
  ...api.notifications,
  async readEvents() {
    const entries = await api.settings.list(NOTIFICATION_EVENTS.map(({ key }) => key));
    const events: Partial<Record<NotificationEvent, boolean>> = {};
    for (const entry of entries) if (entry.key === "notify_session_finished" || entry.key === "notify_session_failed") events[entry.key] = entry.value;
    return events;
  },
  writeEvent: (key, on) => api.settings.put(key, on),
};

export class NotificationsStore {
  devices: DeviceView[] = [];
  events: Record<NotificationEvent, boolean> = { notify_session_finished: true, notify_session_failed: true };
  loaded = false;
  /** Turning this page's notifications on. */
  turningOn = false;

  private listeners = new Set<() => void>();

  constructor(readonly device: NotificationDevice, private readonly server: NotificationsStoreApi = serverApi) {
    device.subscribe(() => { void this.load(); });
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
    const [devices, events] = await Promise.all([this.server.devices(), this.server.readEvents()]);
    this.devices = devices;
    this.events = { notify_session_finished: events.notify_session_finished ?? true, notify_session_failed: events.notify_session_failed ?? true };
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

  async setEvent(key: NotificationEvent, on: boolean): Promise<void> {
    const before = this.events[key];
    this.events = { ...this.events, [key]: on };
    this.notify();
    try {
      await this.server.writeEvent(key, on);
    } catch (error) {
      this.events = { ...this.events, [key]: before };
      this.notify();
      throw error;
    }
  }

  private replace(device: DeviceView): void {
    this.devices = this.devices.map((each) => each.id === device.id ? device : each);
    this.notify();
  }
}
