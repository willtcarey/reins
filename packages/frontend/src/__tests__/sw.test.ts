import { describe, expect, test } from "bun:test";

/** The service worker's script, run against a fake worker global: its listeners, the notifications it shows
 * and the windows it focuses, opens and messages. */
async function loadWorker({ windows = [] }: { windows?: FakeWindow[] } = {}) {
  const listeners = new Map<string, (event: unknown) => void>();
  const shown: Array<{ title: string; options: NotificationOptions & { data?: unknown }; closed: boolean; tag: string; close(): void }> = [];
  const opened: string[] = [];
  const requests: Array<{ url: string; method?: string; body?: unknown }> = [];
  const self = {
    fetch: async (url: string, init: RequestInit = {}) => {
      requests.push({ url, method: init.method, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
      return new Response(JSON.stringify({ cleared: true }));
    },
    location: { origin: "https://reins.test" },
    addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
    skipWaiting: () => {},
    clients: {
      claim: async () => {},
      matchAll: async () => windows,
      openWindow: async (url: string) => { opened.push(url); },
    },
    registration: {
      async showNotification(title: string, options: NotificationOptions) {
        const notification = { title, options, closed: false, tag: options.tag ?? "", close() { notification.closed = true; } };
        shown.push(notification);
      },
      getNotifications: async () => shown.filter(notification => !notification.closed),
    },
  };
  const source = await Bun.file(new URL("../../sw.js", import.meta.url)).text();
  new Function("self", source)(self);
  /** Dispatches an event and waits for what it gave `waitUntil`. */
  const dispatch = async (type: string, event: Record<string, unknown>) => {
    let work: Promise<unknown> = Promise.resolve();
    listeners.get(type)!({ ...event, waitUntil: (promise: Promise<unknown>) => { work = promise; } });
    await work;
  };
  return { listeners, shown, opened, requests, dispatch };
}

interface FakeWindow { url: string; focused: boolean; messages: unknown[]; focus(): Promise<void>; postMessage(message: unknown): void }
function fakeWindow(url: string): FakeWindow {
  const window: FakeWindow = { url, focused: false, messages: [], focus: async () => { window.focused = true; }, postMessage: (message) => window.messages.push(message) };
  return window;
}

const push = (message: unknown) => ({ data: { json: () => message, text: () => JSON.stringify(message) } });

describe("the service worker", () => {
  test("has no fetch handler: requests go to the network", async () => {
    const { listeners } = await loadWorker();
    expect(listeners.has("fetch")).toBe(false);
  });

  test("a push shows its notification, with its tag and the URL to open", async () => {
    const { shown, dispatch } = await loadWorker();
    await dispatch("push", push({ title: "Deployed", body: "api is live", tag: "/#/session/s1", url: "/#/session/s1", clear: [] }));
    expect(shown).toHaveLength(1);
    expect(shown[0]!.title).toBe("Deployed");
    expect(shown[0]!.options).toMatchObject({ body: "api is live", tag: "/#/session/s1", data: { url: "/#/session/s1" } });
  });

  test("a push closes the notifications it says were cleared", async () => {
    const { shown, dispatch } = await loadWorker();
    await dispatch("push", push({ title: "One", tag: "/#/session/a", url: "/", clear: [] }));
    await dispatch("push", push({ title: "Two", tag: "/#/session/b", url: "/", clear: ["/#/session/a"] }));
    expect(shown.map(({ tag, closed }) => [tag, closed])).toEqual([["/#/session/a", true], ["/#/session/b", false]]);
  });

  test("a push that is not JSON still shows a notification", async () => {
    const { shown, dispatch } = await loadWorker();
    await dispatch("push", { data: { json: () => { throw new SyntaxError("not JSON"); }, text: () => "hello" } });
    expect(shown[0]).toMatchObject({ title: "Reins", options: { body: "hello" } });
  });

  test("a click focuses an open Reins window and has it open the session", async () => {
    const window = fakeWindow("https://reins.test/#/");
    const { dispatch, opened } = await loadWorker({ windows: [fakeWindow("https://other.test/"), window] });
    let closed = false;
    await dispatch("notificationclick", { notification: { data: { url: "/#/session/s1" }, close: () => { closed = true; } } });
    expect(closed).toBe(true);
    expect(window.focused).toBe(true);
    expect(window.messages).toEqual([{ type: "reins:open", url: "https://reins.test/#/session/s1" }]);
    expect(opened).toEqual([]);
  });

  test("a click tells the server, which clears the notification on the other devices", async () => {
    const { dispatch, requests } = await loadWorker();
    await dispatch("notificationclick", { notification: { tag: "node:beepboop", data: { url: "/#/settings/nodes" }, close: () => {} } });
    expect(requests).toEqual([{ url: "/api/notifications/clear", method: "POST", body: { tag: "node:beepboop" } }]);
  });

  test("a click with no Reins window open opens one at the session", async () => {
    const { dispatch, opened } = await loadWorker();
    await dispatch("notificationclick", { notification: { data: { url: "/#/session/s1" }, close: () => {} } });
    expect(opened).toEqual(["https://reins.test/#/session/s1"]);
  });
});
