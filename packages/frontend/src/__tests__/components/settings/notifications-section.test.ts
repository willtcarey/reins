import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { NotificationDevice as DeviceView } from "@backend/notifications/notification-store.js";
import { SettingsNotificationsSection } from "../../../components/settings/notifications-section.js";
import { NotificationsStore, type NotificationsStoreApi } from "../../../models/stores/notifications-store.js";
import { NotificationDevice, type NotificationPlatform } from "../../../models/notifications.js";
import { clickButton, templateToString } from "../../helpers/lit-template.js";
import { StubClient } from "../../helpers/stub-client.js";
import type { SettingsEndpoint } from "../../../models/server-setting.js";

const toasts: string[] = [];
mock.module("../../../ui/toast.js", () => ({ showToast: (message: string) => toasts.push(message) }));
beforeEach(() => { toasts.length = 0; });

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const text = (element: SettingsNotificationsSection) => templateToString(element.render()).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

const device = (id: string, name: string, overrides: Partial<DeviceView> = {}): DeviceView => ({ id, name, kind: "webpush", enabled: true, subscribed: true, createdAt: "2026-01-01T00:00:00Z", ...overrides });

function setup({ devices = [], thisDevice = null, unavailable = null }: { devices?: DeviceView[]; thisDevice?: string | null; unavailable?: string | null } = {}) {
  const calls: string[] = [];
  let stored = thisDevice;
  const platform: NotificationPlatform = {
    kind: "webpush", unavailable, defaultName: () => "iPhone",
    requestPermission: async () => { calls.push("permission"); return "granted"; },
    subscribe: async () => ({ endpoint: "https://push.test/1", keys: { p256dh: "p", auth: "a" } }),
    hasSubscription: async () => true, unsubscribe: async () => {}, show: async () => {}, close: async () => {},
    systemIdleMs: async () => null,
  };
  const server: NotificationsStoreApi = {
    devices: async () => devices,
    update: async (id, input) => { calls.push(`update ${id} ${JSON.stringify(input)}`); const found = devices.find((each) => each.id === id)!; Object.assign(found, input); return { ...found }; },
    remove: async (id) => { calls.push(`remove ${id}`); },
    test: async (id) => { calls.push(`test ${id}`); return { delivered: true }; },
  };
  const settings: SettingsEndpoint = {
    list: async (keys) => keys.includes("notify_session_failed") ? [{ key: "notify_session_failed", value: false }] : [],
    put: async (key, on) => { calls.push(`event ${key} ${String(on)}`); },
    delete: async () => {},
  };
  const page = new NotificationDevice(new StubClient(), {
    vapidKey: async () => ({ publicKey: "k" }),
    register: async (input) => { calls.push(`register ${input.name}`); const added = device("new", input.name); devices.push(added); return added; },
    update: async (id) => devices.find((each) => each.id === id)!, remove: async () => {}, cleared: async () => ({ tags: [] }), clear: async () => ({ cleared: false }),
  }, () => platform, { visible: () => true, focused: () => true, now: () => 0, url: () => "/" }, { get: () => stored, set: (id) => { stored = id; } });
  const store = new NotificationsStore(page, server, settings);
  const element = new SettingsNotificationsSection();
  element.store = store;
  return { element, store, calls };
}

describe("Settings → Notifications", () => {
  test("lists the devices, marks this one, and shows the event switches as stored (on by default)", async () => {
    const { element, store } = setup({ devices: [device("a", "iPhone"), device("b", "beepboop", { kind: "tauri" })], thisDevice: "b" });
    await store.load();
    const shown = text(element);
    expect(shown).toMatch(/iPhone .*Web Push.*beepboop \(this device\) Desktop app/);
    expect(shown).toContain("Notifications are on for this device (beepboop)");
    expect(store.events).toEqual({ notify_session_finished: true, notify_session_failed: false });
  });

  test("Turn on asks permission from the tap and registers this device", async () => {
    const { element, store, calls } = setup();
    await store.load();
    expect(text(element)).toContain("No device has turned notifications on");
    clickButton(element.render(), "Turn on notifications");
    await settle();
    await settle();
    expect(calls).toEqual(["permission", "register iPhone"]);
    expect(store.current?.name).toBe("iPhone");
    expect(toasts).toEqual(["Notifications are on for this device"]);
  });

  test("where it cannot work, says why instead of offering the button", async () => {
    const { element, store } = setup({ unavailable: "On iPhone and iPad, add Reins to the Home Screen first." });
    await store.load();
    expect(text(element)).toContain("add Reins to the Home Screen first");
    expect(() => clickButton(element.render(), "Turn on notifications")).toThrow();
  });

  test("Send test, the device switch and an event switch reach the server", async () => {
    const { element, store, calls } = setup({ devices: [device("a", "iPhone")] });
    await store.load();
    clickButton(element.render(), "Send test");
    clickButton(element.render(), "Notify iPhone");
    clickButton(element.render(), "A run fails");
    await settle();
    expect(calls).toEqual(["test a", `update a ${JSON.stringify({ enabled: false })}`, "event notify_session_failed true"]);
    expect(store.devices[0]!.enabled).toBe(false);
    expect(toasts).toEqual(["Sent a test to iPhone"]);
  });

  test("a device removed elsewhere is no longer this page's", async () => {
    const { store } = setup({ devices: [device("a", "iPhone")], thisDevice: "gone" });
    await store.load();
    expect(store.device.deviceId).toBeNull();
    expect(store.canTurnOn).toBe(true);
  });
});
