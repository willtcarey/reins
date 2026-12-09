/**
 * This page as a notification device (docs/dev/notifications.md *The frontend*): it tells the server whether
 * Reins is in use here (`presence`), turns notifications on (Web Push in a browser or installed PWA, native
 * notifications in the Tauri app), shows a Tauri device's notifications as they arrive over the socket, and
 * closes the notifications of sessions read elsewhere.
 */

import type { DeviceNotification } from "@backend/notifications/notifications.js";
import type { PushSubscriptionInfo } from "@backend/notifications/web-push.js";
import type { PresenceLevel } from "@backend/state.js";
import type { DeviceKind } from "@backend/notifications/notification-store.js";
import type { ReinsClient } from "@reins/client";
import type { IAppClient } from "./ws-client.js";
import { splitModalHash } from "../routing/app-router.js";


/** What notifications need of the browser or app the page runs in. */
export interface NotificationPlatform {
  readonly kind: DeviceKind | null;
  /** Why notifications cannot be turned on here; null when they can. */
  readonly unavailable: string | null;
  defaultName(): string;
  /** Asks the user. On iOS it must run in a tap's handler. */
  requestPermission(): Promise<NotificationPermission>;
  /** Web Push only: subscribes with the server's VAPID key. */
  subscribe(vapidKey: string): Promise<PushSubscriptionInfo>;
  /** Web Push only: whether the browser still has this page's subscription (iOS can drop it). */
  hasSubscription(): Promise<boolean>;
  unsubscribe(): Promise<void>;
  /** Tauri only: shows a notification natively. */
  show(notification: DeviceNotification): Promise<void>;
  /** Closes the shown notifications with these tags, as far as the platform can. */
  close(tags: readonly string[]): Promise<void>;
  /** Time since the last input in any app, where the platform tells (the Tauri app on macOS); else null. */
  systemIdleMs(): Promise<number | null>;
}

/** What a device asks of the server: part of `api.notifications`. */
export type NotificationsApi = Pick<ReinsClient["notifications"], "vapidKey" | "register" | "update" | "remove" | "cleared" | "clear">;

/** Where this page keeps its device ID. */
export interface DeviceIdStorage {
  get(): string | null;
  set(id: string | null): void;
}

/** What the page looks like now, for the in-use rule. */
export interface PageState {
  visible(): boolean;
  focused(): boolean;
  now(): number;
  /** The session the main area shows, or null. */
  url(): string;
}

/** With no input for this long, a visible page in focus counts as not in use (the user walked away). */
export const IDLE_MS = 5 * 60_000;
/** How often the page sends its presence again, changed or not: the server counts a report 30 s old as away
 * (`PRESENCE_TTL_MS`), so a page that sleeps or is paused stops holding notifications. It notices idle too. */
export const PRESENCE_TICK_MS = 10_000;

const DEVICE_KEY = "reins:notification-device";

export const localDeviceIdStorage: DeviceIdStorage = {
  get: () => { try { return localStorage.getItem(DEVICE_KEY); } catch { return null; } },
  set: (id) => {
    try {
      if (id === null) localStorage.removeItem(DEVICE_KEY);
      else localStorage.setItem(DEVICE_KEY, id);
    } catch { /* storage unavailable: the device is registered again next time */ }
  },
};

export class NotificationDevice {
  private lastInput: number;
  private lastSent = "";
  private reports = 0;
  private listeners = new Set<() => void>();
  private unsubscribers: Array<() => void> = [];
  private detected: NotificationPlatform | null = null;

  /** `platform` is asked for on first use, so the device can be made where there is no browser (tests). */
  constructor(
    private readonly client: Pick<IAppClient, "send" | "subscribe" | "onConnection">,
    private readonly api: NotificationsApi,
    private readonly detect: () => NotificationPlatform,
    private readonly page: PageState,
    private readonly storage: DeviceIdStorage = localDeviceIdStorage,
  ) {
    this.lastInput = page.now();
  }

  get platform(): NotificationPlatform {
    return this.detected ??= this.detect();
  }

  /** This page's device, once notifications were turned on here. */
  get deviceId(): string | null {
    return this.storage.get();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(): void {
    const resend = setInterval(() => void this.reportPresence({ resend: true }), PRESENCE_TICK_MS);
    this.unsubscribers.push(
      () => clearInterval(resend),
      this.client.onConnection((connected) => {
        if (!connected) return;
        this.lastSent = "";
        void this.reportPresence();
        void this.closeCleared();
      }),
      this.client.subscribe({
        notification: ({ notification }) => { void this.platform.show(notification); },
        notifications_cleared: ({ tags }) => { void this.platform.close(tags); },
      }),
    );
  }

  dispose(): void {
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
    this.listeners.clear();
  }

  /** The user did something on the page. */
  async noteInput(): Promise<void> {
    const wasIdle = !this.active();
    this.lastInput = this.page.now();
    if (wasIdle) await this.reportPresence();
  }

  /** Reins is in use here: visible, in focus and used within `IDLE_MS`. */
  active(): boolean {
    return this.page.visible() && this.page.focused() && this.page.now() - this.lastInput < IDLE_MS;
  }

  /** Tells the server what changed (nothing when nothing did, unless `resend`): `using`, Reins is in use here;
   * `here`, the user is at this computer in another app (only the desktop app can tell); else `away`. */
  async reportPresence({ resend = false } = {}): Promise<void> {
    const report = ++this.reports;
    const systemIdle = await this.platform.systemIdleMs().catch(() => null);
    if (report !== this.reports) return;
    const level: PresenceLevel = this.active() ? "using" : systemIdle !== null && systemIdle < IDLE_MS ? "here" : "away";
    const presence = { deviceId: this.deviceId, level, url: this.page.url() };
    const key = JSON.stringify(presence);
    if (key === this.lastSent && !resend) return;
    this.lastSent = key;
    // The last input (here, or in any app of the computer) tells the server which waiting notifications were seen.
    this.client.send({ type: "presence", ...presence, idleMs: systemIdle ?? this.page.now() - this.lastInput });
  }

  /** The page became visible: close what was read elsewhere meanwhile. */
  async closeCleared(): Promise<void> {
    const id = this.deviceId;
    if (!id) return;
    try {
      const { tags } = await this.api.cleared(id);
      if (tags.length > 0) await this.platform.close(tags);
    } catch { /* the next visit asks again */ }
  }

  /** The user clicked this device's notification (the desktop app's): it is seen, so the other devices drop
   * it, and the phone does not get a held copy later. */
  async clicked(tag: string): Promise<void> {
    try {
      await this.api.clear(tag);
    } catch { /* it stays on the other devices */ }
  }

  /** Turns notifications on here: asks permission (call it from a tap), subscribes and registers, or updates
   * the subscription of this page's device. Throws with a message for the user. */
  async turnOn(name = this.platform.defaultName()): Promise<void> {
    const { kind, unavailable } = this.platform;
    if (!kind || unavailable) throw new Error(unavailable ?? "This browser cannot show notifications");
    const permission = await this.platform.requestPermission();
    if (permission !== "granted") throw new Error("Notifications are not allowed. Allow them in the system settings for Reins, then try again.");
    const subscription = kind === "webpush" ? await this.platform.subscribe((await this.api.vapidKey()).publicKey) : undefined;
    const existing = this.deviceId;
    if (existing && subscription) {
      try {
        await this.api.update(existing, { subscription });
        this.changed();
        return;
      } catch { /* removed meanwhile: register again */ }
    }
    if (existing && !subscription) return;
    const device = await this.api.register({ name, kind, ...(subscription ? { subscription } : {}) });
    this.storage.set(device.id);
    this.changed();
  }

  /** This page's device was removed (here or elsewhere): forget it, and its subscription. */
  async forget(): Promise<void> {
    this.storage.set(null);
    await this.platform.unsubscribe().catch(() => undefined);
    this.changed();
  }

  private changed(): void {
    void this.reportPresence();
    for (const listener of this.listeners) listener();
  }
}

// ---- Platforms --------------------------------------------------------------

interface TauriInternals {
  invoke(command: string, args?: Record<string, unknown>): Promise<unknown>;
}

declare global {
  interface Window { __TAURI_INTERNALS__?: TauriInternals }
  interface Navigator { standalone?: boolean }
}

function tauriInternals(): TauriInternals | null {
  const internals = window.__TAURI_INTERNALS__;
  return internals && typeof internals.invoke === "function" ? internals : null;
}

function isIos(): boolean {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function isStandalone(): boolean {
  return matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
}

function bytesOf(base64url: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64url.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** Native notifications through `tauri-plugin-notification`, which the Tauri app allows the backend's origin to call. */
export function tauriPlatform(tauri: TauriInternals): NotificationPlatform {
  return {
    kind: "tauri",
    unavailable: null,
    defaultName: () => "Desktop app",
    async requestPermission() {
      if (await tauri.invoke("plugin:notification|is_permission_granted") === true) return "granted";
      const state = await tauri.invoke("plugin:notification|request_permission");
      return state === "granted" ? "granted" : state === "denied" ? "denied" : "default";
    },
    subscribe: () => Promise.reject(new Error("The desktop app does not use Web Push")),
    hasSubscription: async () => true,
    unsubscribe: async () => {},
    async show(notification) {
      await tauri.invoke("plugin:notification|notify", {
        options: { title: notification.title, ...(notification.body ? { body: notification.body } : {}), extra: { url: notification.url, tag: notification.tag } },
      });
    },
    // The plugin cannot remove a shown notification on macOS.
    close: async () => {},
    async systemIdleMs() {
      const seconds = await tauri.invoke("system_idle_seconds");
      return typeof seconds === "number" ? seconds * 1000 : null;
    },
  };
}

export function webPushPlatform(): NotificationPlatform {
  const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const unavailable = supported ? null
    : isIos() && !isStandalone()
      ? "On iPhone and iPad, add Reins to the Home Screen first (Share → Add to Home Screen), open it from there, then turn notifications on."
      : "This browser cannot show notifications from Reins.";
  return {
    kind: "webpush",
    unavailable,
    defaultName: () => {
      if (/iPhone/.test(navigator.userAgent)) return "iPhone";
      if (isIos()) return "iPad";
      const browser = /Edg\//.test(navigator.userAgent) ? "Edge" : /Firefox\//.test(navigator.userAgent) ? "Firefox" : /Chrome\//.test(navigator.userAgent) ? "Chrome" : "Safari";
      const os = /Mac/.test(navigator.platform) ? "Mac" : /Win/.test(navigator.platform) ? "Windows" : /Android/.test(navigator.userAgent) ? "Android" : "Linux";
      return `${browser} on ${os}`;
    },
    requestPermission: () => Notification.requestPermission(),
    async subscribe(vapidKey) {
      const { pushManager } = await registration();
      const key = bytesOf(vapidKey);
      let subscription = await pushManager.getSubscription();
      // A subscription made with another server key cannot be used.
      const current = subscription?.options.applicationServerKey;
      if (subscription && current && !bytesEqual(new Uint8Array(current), key)) {
        await subscription.unsubscribe();
        subscription = null;
      }
      subscription ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      const json = subscription.toJSON();
      if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth) throw new Error("The browser gave an incomplete push subscription");
      return { endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } };
    },
    hasSubscription: async () => (await (await registration()).pushManager.getSubscription()) !== null,
    async unsubscribe() {
      await (await (await registration()).pushManager.getSubscription())?.unsubscribe();
    },
    show: async () => {},
    async close(tags) {
      const shown = await (await registration()).getNotifications();
      for (const notification of shown) if (tags.includes(notification.tag)) notification.close();
    },
    systemIdleMs: async () => null,
  };
}

const registration = () => navigator.serviceWorker.ready;

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/** The platform the page runs in: the Tauri app, else the browser. */
export function detectPlatform(): NotificationPlatform {
  const tauri = tauriInternals();
  return tauri ? tauriPlatform(tauri) : webPushPlatform();
}

// ---- The page -----------------------------------------------------------------

/** Opens a URL of this origin's app (`/#/session/<id>`) without reloading the page. */
export type OpenUrl = (url: string) => void;

/** The live page: the document's visibility and focus, and its route. */
export function documentPageState(): PageState {
  return {
    visible: () => document.visibilityState === "visible",
    focused: () => document.hasFocus(),
    now: () => Date.now(),
    url: () => routedUrl(),
  };
}

/** The route as a notification's `url` (`/#/settings/nodes`, or `/`): visiting it clears those notifications. */
export function routedUrl(hash = location.hash): string {
  const page = splitModalHash(hash).main;
  return page && page !== "#/" ? `/${page}` : "/";
}

const INPUT_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

/**
 * Follows the page for `device`: input, focus, visibility and route changes report presence (the device resends
 * it every `PRESENCE_TICK_MS`), becoming visible closes what was read elsewhere, and a click on a notification (the service
 * worker's message, or the Tauri app's `reins:notification-click`) opens its URL (a desktop app click clears its tag too: `clicked`). Returns the removal.
 */
export function followPage(device: NotificationDevice, open: OpenUrl): () => void {
  const report = () => void device.reportPresence();
  const input = () => void device.noteInput();
  const visibility = () => {
    void device.noteInput();
    if (document.visibilityState === "visible") void device.closeCleared();
  };
  const workerMessage = (event: MessageEvent) => {
    const data: unknown = event.data;
    if (data && typeof data === "object" && "type" in data && data.type === "reins:open" && "url" in data && typeof data.url === "string") open(data.url);
  };
  const tauriClick = (event: Event) => {
    const detail: unknown = event instanceof CustomEvent ? event.detail : undefined;
    if (!detail || typeof detail !== "object") return;
    if ("url" in detail && typeof detail.url === "string") open(detail.url);
    if ("tag" in detail && typeof detail.tag === "string") void device.clicked(detail.tag);
  };

  for (const type of INPUT_EVENTS) window.addEventListener(type, input, { passive: true, capture: true });
  window.addEventListener("focus", input);
  window.addEventListener("blur", report);
  window.addEventListener("hashchange", report);
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("reins:notification-click", tauriClick);
  navigator.serviceWorker?.addEventListener("message", workerMessage);
  device.start();
  report();
  return () => {
    for (const type of INPUT_EVENTS) window.removeEventListener(type, input, { capture: true });
    window.removeEventListener("focus", input);
    window.removeEventListener("blur", report);
    window.removeEventListener("hashchange", report);
    document.removeEventListener("visibilitychange", visibility);
    window.removeEventListener("reins:notification-click", tauriClick);
    navigator.serviceWorker?.removeEventListener("message", workerMessage);
    device.dispose();
  };
}
