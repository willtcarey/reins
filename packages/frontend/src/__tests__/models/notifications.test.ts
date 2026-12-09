import { describe, expect, jest, test } from "bun:test";
import type { DeviceNotification } from "@backend/notifications/notifications.js";
import type { PushSubscriptionInfo } from "@backend/notifications/web-push.js";
import { IDLE_MS, NotificationDevice, PRESENCE_TICK_MS, routedUrl, tauriPlatform, type DeviceIdStorage, type NotificationPlatform, type NotificationsApi, type PageState } from "../../models/notifications.js";
import { StubClient } from "../helpers/stub-client.js";
import type { NotificationDevice as NotificationDeviceView } from "@backend/notifications/notification-store.js";

const SUBSCRIPTION: PushSubscriptionInfo = { endpoint: "https://web.push.apple.com/abc", keys: { p256dh: "p".repeat(87), auth: "a".repeat(22) } };

function memoryStorage(id: string | null = null): DeviceIdStorage {
  let stored = id;
  return { get: () => stored, set: (value) => { stored = value; } };
}

function fakePlatform(overrides: Partial<NotificationPlatform> = {}) {
  const calls: { shown: DeviceNotification[]; closed: string[][]; subscribedWith: string[]; unsubscribed: number } = { shown: [], closed: [], subscribedWith: [], unsubscribed: 0 };
  const platform: NotificationPlatform = {
    kind: "webpush",
    unavailable: null,
    defaultName: () => "iPhone",
    requestPermission: async () => "granted",
    subscribe: async (key) => { calls.subscribedWith.push(key); return SUBSCRIPTION; },
    hasSubscription: async () => true,
    unsubscribe: async () => { calls.unsubscribed += 1; },
    show: async (notification) => { calls.shown.push(notification); },
    close: async (tags) => { calls.closed.push([...tags]); },
    systemIdleMs: async () => null,
    ...overrides,
  };
  return { platform, calls };
}

const serverDevice = (id: string, name: string): NotificationDeviceView => ({ id, name, kind: "webpush", enabled: true, subscribed: true, createdAt: "2026-01-01T00:00:00Z" });

function fakeApi() {
  const calls: string[] = [];
  const api: NotificationsApi = {
    vapidKey: async () => ({ publicKey: "server-key" }),
    register: async (input) => { calls.push(`register ${JSON.stringify(input)}`); return serverDevice("dev-1", input.name); },
    update: async (id, input) => { calls.push(`update ${id} ${JSON.stringify(input)}`); return serverDevice(id, "Phone"); },
    remove: async (id) => { calls.push(`remove ${id}`); },
    cleared: async (id) => { calls.push(`cleared ${id}`); return { tags: ["/#/session/old"] }; },
    clear: async (tag) => { calls.push(`clear ${tag}`); return { cleared: true }; },
  };
  return { api, calls };
}

function fakePage(): PageState & { set(state: Partial<{ visible: boolean; focused: boolean; now: number; url: string }>): void } {
  let state: { visible: boolean; focused: boolean; now: number; url: string } = { visible: true, focused: true, now: 1_000_000, url: "/" };
  return {
    visible: () => state.visible,
    focused: () => state.focused,
    now: () => state.now,
    url: () => state.url,
    set: (changes) => { state = { ...state, ...changes }; },
  };
}

function setup({ id = null, platform = fakePlatform() }: { id?: string | null; platform?: ReturnType<typeof fakePlatform> } = {}) {
  const client = new StubClient();
  const { api, calls } = fakeApi();
  const page = fakePage();
  const device = new NotificationDevice(client, api, () => platform.platform, page, memoryStorage(id));
  return { client, api, calls, page, device, platform };
}

/** Lets a report under fake timers finish: it awaits the platform's idle time. */
async function settle() {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
}

describe("presence", () => {
  test("in use while visible, in focus and used lately; each change is sent once, and again after a reconnect", async () => {
    const { client, page, device } = setup({ id: "dev-1" });
    device.start();
    page.set({ url: "/#/session/s1" });
    await device.reportPresence();
    await device.reportPresence();
    expect(client.sent).toEqual([{ type: "presence", deviceId: "dev-1", level: "using", url: "/#/session/s1", idleMs: 0 }]);

    page.set({ focused: false });
    await device.reportPresence();
    page.set({ focused: true, visible: false });
    await device.reportPresence();
    expect(client.sent.slice(1)).toEqual([
      { type: "presence", deviceId: "dev-1", level: "away", url: "/#/session/s1", idleMs: 0 },
    ]);

    client.fireConnection(true);
    await Bun.sleep(0);
    expect(client.sent).toHaveLength(3);
    device.dispose();
  });

  test("resent every 10 s while unchanged, as the server counts a report 30 s old as away", async () => {
    jest.useFakeTimers();
    try {
      const { client, device } = setup({ id: "dev-1" });
      device.start();
      await device.reportPresence();
      expect(PRESENCE_TICK_MS).toBe(10_000);
      jest.advanceTimersByTime(PRESENCE_TICK_MS - 1);
      await settle();
      expect(client.sent).toHaveLength(1);
      jest.advanceTimersByTime(1);
      await settle();
      jest.advanceTimersByTime(PRESENCE_TICK_MS);
      await settle();
      expect(client.sent).toEqual(Array(3).fill({ type: "presence", deviceId: "dev-1", level: "using", url: "/", idleMs: 0 }));

      device.dispose();
      jest.advanceTimersByTime(PRESENCE_TICK_MS);
      await settle();
      expect(client.sent).toHaveLength(3);
    } finally {
      jest.useRealTimers();
    }
  });

  test("idle after IDLE_MS without input, in use again at the next input", async () => {
    const { client, page, device } = setup();
    await device.reportPresence();
    page.set({ now: 1_000_000 + IDLE_MS });
    await device.reportPresence();
    await device.noteInput();
    expect(client.sent.map((message) => "level" in message && message.level)).toEqual(["using", "away", "using"]);
  });

  test("the desktop app reports the user here while the computer had input lately in any app, with Reins behind", async () => {
    let systemIdle: number | null = 1_000;
    const { client, page, device } = setup({ id: "mac", platform: fakePlatform({ kind: "tauri", systemIdleMs: async () => systemIdle }) });
    page.set({ focused: false });
    await device.reportPresence();
    systemIdle = IDLE_MS;
    await device.reportPresence();
    expect(client.sent).toEqual([
      { type: "presence", deviceId: "mac", level: "here", url: "/", idleMs: 1_000 },
      { type: "presence", deviceId: "mac", level: "away", url: "/", idleMs: IDLE_MS },
    ]);
  });

  test("where the system's idle time is unknown (a browser, an older app), Reins behind is away", async () => {
    const { client, page, device } = setup({ id: "dev-1", platform: fakePlatform({ systemIdleMs: () => Promise.reject(new Error("unknown command")) }) });
    page.set({ focused: false });
    await device.reportPresence();
    expect(client.sent).toEqual([{ type: "presence", deviceId: "dev-1", level: "away", url: "/", idleMs: 0 }]);
  });

  test("the idle time is sent with each change but is not one: the computer's, else the page's own", async () => {
    let systemIdle: number | null = null;
    const { client, page, device } = setup({ id: "mac", platform: fakePlatform({ kind: "tauri", systemIdleMs: async () => systemIdle }) });
    page.set({ now: 1_000_000 + 2_000 });
    await device.reportPresence();
    systemIdle = 4_000;
    await device.reportPresence();
    page.set({ focused: false });
    await device.reportPresence();
    expect(client.sent).toEqual([
      { type: "presence", deviceId: "mac", level: "using", url: "/", idleMs: 2_000 },
      { type: "presence", deviceId: "mac", level: "here", url: "/", idleMs: 4_000 },
    ]);
  });
});

describe("turning notifications on", () => {
  test("Web Push: asks permission, subscribes with the server's key and registers the device", async () => {
    const { device, calls, platform } = setup();
    await device.turnOn();
    expect(platform.calls.subscribedWith).toEqual(["server-key"]);
    expect(calls).toEqual([`register ${JSON.stringify({ name: "iPhone", kind: "webpush", subscription: SUBSCRIPTION })}`]);
    expect(device.deviceId).toBe("dev-1");
  });

  test("again on a registered device: its subscription is updated", async () => {
    const { device, calls } = setup({ id: "dev-1" });
    await device.turnOn();
    expect(calls).toEqual([`update dev-1 ${JSON.stringify({ subscription: SUBSCRIPTION })}`]);
  });

  test("the desktop app registers a tauri device with no subscription", async () => {
    const { device, calls, platform } = setup({ platform: fakePlatform({ kind: "tauri", defaultName: () => "Desktop app" }) });
    await device.turnOn();
    expect(platform.calls.subscribedWith).toEqual([]);
    expect(calls).toEqual([`register ${JSON.stringify({ name: "Desktop app", kind: "tauri" })}`]);
  });

  test("refused where it cannot work, and when the user does not allow it", async () => {
    const unavailable = setup({ platform: fakePlatform({ unavailable: "Add Reins to the Home Screen first." }) });
    expect(unavailable.device.turnOn()).rejects.toThrow("Add Reins to the Home Screen first.");
    const denied = setup({ platform: fakePlatform({ requestPermission: async () => "denied" }) });
    expect(denied.device.turnOn()).rejects.toThrow("Notifications are not allowed");
    expect(denied.device.deviceId).toBeNull();
  });

  test("forgetting the device unsubscribes", async () => {
    const { device, platform } = setup({ id: "dev-1" });
    await device.forget();
    expect(device.deviceId).toBeNull();
    expect(platform.calls.unsubscribed).toBe(1);
  });
});

describe("showing and clearing", () => {
  test("shows a notification the server sends this page (the Tauri app), and closes cleared ones", () => {
    const { client, device, platform } = setup({ id: "dev-1" });
    device.start();
    const notification: DeviceNotification = { title: "Done", body: null, tag: "/#/session/s1", url: "/#/session/s1", clear: [] };
    client.fireMessage({ type: "notification", notification });
    client.fireMessage({ type: "notifications_cleared", tags: ["/#/session/s1"] });
    expect(platform.calls.shown).toEqual([notification]);
    expect(platform.calls.closed).toEqual([["/#/session/s1"]]);
    device.dispose();
  });

  test("the desktop app shows the tag with the URL, and a click on it clears the tag on the other devices", async () => {
    const invoked: Array<[string, unknown]> = [];
    const platform = tauriPlatform({ invoke: async (command, args) => { invoked.push([command, args]); } });
    await platform.show({ title: "Node beepboop is offline", body: null, tag: "node:beepboop", url: "/#/settings/nodes", clear: [] });
    expect(invoked).toEqual([["plugin:notification|notify", { options: { title: "Node beepboop is offline", extra: { url: "/#/settings/nodes", tag: "node:beepboop" } } }]]);

    const { device, calls } = setup({ id: "mac" });
    await device.clicked("node:beepboop");
    expect(calls).toEqual(["clear node:beepboop"]);
  });

  test("on connecting, closes what was read elsewhere meanwhile", async () => {
    const { client, device, calls, platform } = setup({ id: "dev-1" });
    device.start();
    client.fireConnection(true);
    await Bun.sleep(0);
    expect(calls).toEqual(["cleared dev-1"]);
    expect(platform.calls.closed).toEqual([["/#/session/old"]]);
    device.dispose();
  });
});

test("routedUrl is the route as a notification's url", () => {
  expect(routedUrl("#/settings/nodes")).toBe("/#/settings/nodes");
  expect(routedUrl("#/session/abc/changes")).toBe("/#/session/abc/changes");
  expect(routedUrl("#/")).toBe("/");
  expect(routedUrl("")).toBe("/");
});

test("routedUrl is the page under a modal, whose own notifications are cleared once it is read", () => {
  expect(routedUrl("#/view/desk?modal=/session/abc")).toBe("/#/view/desk");
  expect(routedUrl("#/?modal=/session/abc")).toBe("/");
});
