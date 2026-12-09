import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { logger } from "../../logger.js";
import { useTestDb } from "../helpers/test-db.js";
import { makeRequest } from "../helpers/request.js";
import { createAppState, stubRuntime, type TestAppState } from "../helpers/app-state.js";
import { decryptPushPayload, startFakePushService, subscriberKeys, type FakePushService, type PushRequest, type Subscriber } from "../helpers/fake-push-service.js";
import { buildRouter } from "../../routes/index.js";
import { createProject } from "../project-fixture.js";
import { createSession, updateActivityState } from "../session-fixture.js";
import { runSettled, type SessionSettled } from "../../sessions/session-runs.js";
import { setSetting } from "../../settings-store.js";
import { notificationsIdle } from "../../notifications/notifications.js";
import type { BrowserPresence, WsClient } from "../../state.js";
import { PRESENCE_TTL_MS } from "../../notifications/audience.js";
import { Models } from "../../models/models.js";
import { persistCanonicalMessages } from "../helpers/canonical-messages.js";
import { getDb } from "../../app-globals.js";


useTestDb();

let state: TestAppState;
let router: ReturnType<typeof buildRouter>;
let service: FakePushService;
let projectId: number;

beforeEach(() => {
  state = createAppState();
  router = buildRouter();
  service = startFakePushService();
  projectId = createProject("Notify", "/tmp/notify").id;
});
afterEach(() => service.stop());

const notifications = () => new Models(state).notifications;

async function call(method: string, path: string, body?: unknown) {
  const response = (await router.handle(makeRequest(method, path, body), state))!;
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

/** An iPhone's PWA turning notifications on: a push subscription on the fake service. */
async function registerPhone(name = "iPhone", status?: number): Promise<{ id: string; subscriber: Subscriber }> {
  const subscriber = await subscriberKeys();
  const { status: created, body } = await call("POST", "/api/notifications/devices", { name, kind: "webpush", subscription: { endpoint: service.endpoint(name, status), keys: subscriber.keys } });
  expect(created).toBe(201);
  return { id: body.id, subscriber };
}

async function opened(request: PushRequest, subscriber: Subscriber) {
  return JSON.parse(new TextDecoder().decode(await decryptPushPayload(request.body, subscriber)));
}

/** A browser connection of the process, with what its page says of itself, and what it was sent. */
function connectBrowser(presence: WsClient["presence"]) {
  const frames: unknown[] = [];
  const client: WsClient = { ws: { send(data: string) { frames.push(JSON.parse(data)); return data.length; } }, presence };
  state.process.clients.add(client);
  return { client, frames };
}

const settled = (sessionId: string, status: SessionSettled["status"] = "completed", error?: string): SessionSettled => ({
  sessionId, runId: `run-${Math.random()}`, source: "pi", status, metadata: { model: null, thinkingLevel: null }, tipId: null, ...(error ? { error: { message: error } } : {}),
});

describe("devices", () => {
  test("registered, listed without their subscription, renamed, turned off and removed", async () => {
    const { id } = await registerPhone("Will's iPhone");
    await call("POST", "/api/notifications/devices", { name: "beepboop", kind: "tauri" });
    const { body: devices } = await call("GET", "/api/notifications/devices");
    expect(devices).toEqual([
      { id, name: "Will's iPhone", kind: "webpush", enabled: true, subscribed: true, createdAt: expect.any(String) },
      { id: expect.any(String), name: "beepboop", kind: "tauri", enabled: true, subscribed: true, createdAt: expect.any(String) },
    ]);

    expect((await call("PATCH", `/api/notifications/devices/${id}`, { name: "Phone", enabled: false })).body).toMatchObject({ name: "Phone", enabled: false });
    expect((await call("DELETE", `/api/notifications/devices/${id}`)).status).toBe(204);
    expect((await call("DELETE", `/api/notifications/devices/${id}`)).status).toBe(404);
    expect((await call("GET", "/api/notifications/devices")).body).toHaveLength(1);
  });

  test("a webpush device needs a subscription, and a tauri one has none", async () => {
    expect((await call("POST", "/api/notifications/devices", { name: "x", kind: "webpush" })).status).toBe(400);
    const subscriber = await subscriberKeys();
    expect((await call("POST", "/api/notifications/devices", { name: "x", kind: "tauri", subscription: { endpoint: service.endpoint("x"), keys: subscriber.keys } })).status).toBe(400);
    expect((await call("POST", "/api/notifications/devices", { name: " ", kind: "tauri" })).status).toBe(400);
  });

  test("the VAPID public key is made once and kept", async () => {
    const first = (await call("GET", "/api/notifications/vapid-key")).body.publicKey;
    expect(Buffer.from(first, "base64url")).toHaveLength(65);
    expect((await call("GET", "/api/notifications/vapid-key")).body.publicKey).toBe(first);
  });

  test("a 410 from the push service drops the device's subscription; it is kept, unsubscribed, until it subscribes again", async () => {
    const { id } = await registerPhone("Gone", 410);
    expect(await notifications().send({ title: "Hello" })).toEqual({ delivered: 0, skipped: null, held: false });
    expect((await call("GET", "/api/notifications/devices")).body[0]).toMatchObject({ id, subscribed: false });

    await notifications().send({ title: "Again" });
    expect(service.requests).toHaveLength(1);

    const subscriber = await subscriberKeys();
    await call("PATCH", `/api/notifications/devices/${id}`, { subscription: { endpoint: service.endpoint("Back"), keys: subscriber.keys } });
    expect(await notifications().send({ title: "Back" })).toEqual({ delivered: 1, skipped: null, held: false });
  });

  test("another error is logged and not retried", async () => {
    await registerPhone("Busy", 500);
    expect(await notifications().send({ title: "Hello" })).toEqual({ delivered: 0, skipped: null, held: false });
    expect(service.requests).toHaveLength(1);
    expect((await call("GET", "/api/notifications/devices")).body[0]).toMatchObject({ subscribed: true });
  });
});

describe("send", () => {
  test("pushes to each enabled device, with the session's tag and URL", async () => {
    const phone = await registerPhone("Phone");
    const off = await registerPhone("Off");
    await call("PATCH", `/api/notifications/devices/${off.id}`, { enabled: false });
    createSession("s1", projectId, { agentRuntimeType: "pi" });

    expect(await notifications().send({ title: "Deployed", body: "api is live", url: "/#/session/s1" })).toEqual({ delivered: 1, skipped: null, held: false });
    expect(service.requests.map(request => request.path)).toEqual(["/push/Phone"]);
    expect(await opened(service.requests[0]!, phone.subscriber)).toEqual({ title: "Deployed", body: "api is live", tag: "/#/session/s1", url: "/#/session/s1", clear: [] });
  });

  test("a click opens its url, a Reins route; by default a later notification of the same url replaces it", async () => {
    const phone = await registerPhone("Phone");
    await notifications().send({ title: "Node beepboop is offline", url: "/#/settings/nodes" });
    await notifications().send({ title: "Hello" });
    await notifications().send({ title: "Hello", url: "/" });
    const [nodes, hello, root] = await Promise.all(service.requests.map(request => opened(request, phone.subscriber)));
    expect(nodes).toMatchObject({ url: "/#/settings/nodes", tag: "/#/settings/nodes" });
    expect(hello).toMatchObject({ url: "/", tag: expect.stringMatching(/^notification:/) });
    expect(root.tag).not.toBe(hello.tag);

    for (const url of ["https://elsewhere.test/", "//elsewhere.test", "/api/sessions", "#/tasks"]) {
      expect(notifications().send({ title: "x", url })).rejects.toThrow("A notification's url must be a Reins route");
    }
  });

  test("markdown: true sends the title and body as plain text; without it they are sent as given", async () => {
    const phone = await registerPhone("Phone");
    await notifications().send({ title: "Approve **the patch**?", body: "Adds `bnb.dev/cert-touch` to [23 Ingresses](https://x.test)", markdown: true });
    await notifications().send({ title: "snake_case *literal*", body: "`kept`" });
    const [rendered, given] = await Promise.all(service.requests.map(request => opened(request, phone.subscriber)));
    expect(rendered).toMatchObject({ title: "Approve the patch?", body: "Adds bnb.dev/cert-touch to 23 Ingresses" });
    expect(given).toMatchObject({ title: "snake_case *literal*", body: "`kept`" });
  });

  test("refuses a blank title", async () => {
    expect(notifications().send({ title: " " })).rejects.toThrow("A notification needs a title");
  });

  test("sends to no device while Reins is in use on any of them, and to all once it is not", async () => {
    await registerPhone("Phone");
    const desk = connectBrowser({ deviceId: null, level: "using", url: "/", lastInputAt: 0, reportedAt: Date.now() });
    connectBrowser({ deviceId: null, level: "away", url: "/", lastInputAt: 0, reportedAt: Date.now() });

    expect(await notifications().send({ title: "Hello" })).toEqual({ delivered: 0, skipped: "in-use", held: false });
    expect(service.requests).toHaveLength(0);

    desk.client.presence = { deviceId: null, level: "away", url: "/", lastInputAt: 0, reportedAt: Date.now() };
    expect(await notifications().send({ title: "Hello" })).toEqual({ delivered: 1, skipped: null, held: false });
  });

  test("a Tauri device gets it over its own sockets, and only while one is open", async () => {
    const { body: mac } = await call("POST", "/api/notifications/devices", { name: "beepboop", kind: "tauri" });
    expect(await notifications().send({ title: "Nobody" })).toEqual({ delivered: 0, skipped: null, held: false });

    const app = connectBrowser({ deviceId: mac.id, level: "away", url: "/", lastInputAt: 0, reportedAt: Date.now() });
    const other = connectBrowser({ deviceId: null, level: "away", url: "/", lastInputAt: 0, reportedAt: Date.now() });
    expect(await notifications().send({ title: "Hello", tag: "t" })).toEqual({ delivered: 1, skipped: null, held: false });
    expect(app.frames).toEqual([{ type: "notification", notification: { title: "Hello", body: null, tag: "t", url: "/", clear: [] } }]);
    expect(other.frames).toEqual([]);
  });

  test("Send test reaches the one device, even while Reins is in use or the device is off", async () => {
    const phone = await registerPhone("Phone");
    await registerPhone("Other");
    await call("PATCH", `/api/notifications/devices/${phone.id}`, { enabled: false });
    connectBrowser({ deviceId: phone.id, level: "using", url: "/", lastInputAt: 0, reportedAt: Date.now() });

    expect((await call("POST", `/api/notifications/devices/${phone.id}/test`)).body).toEqual({ delivered: true });
    expect(service.requests.map(request => request.path)).toEqual(["/push/Phone"]);
    expect(await opened(service.requests[0]!, phone.subscriber)).toMatchObject({ title: "Reins", body: "Notifications work on Phone." });
    expect((await call("POST", "/api/notifications/devices/nope/test")).status).toBe(404);
  });
});

describe("at a computer with Reins behind", () => {
  /** The desktop app on the Mac: the user in another app there (`here`). */
  async function connectMac() {
    const { body: mac } = await call("POST", "/api/notifications/devices", { name: "beepboop", kind: "tauri" });
    const id: string = mac.id;
    return { id, ...connectBrowser({ deviceId: id, level: "here", url: "/", lastInputAt: 0, reportedAt: Date.now() }) };
  }

  test("only that computer is notified; the other devices get it once the user leaves it", async () => {
    const phone = await registerPhone("Phone");
    const mac = await connectMac();
    createSession("s1", projectId, { agentRuntimeType: "pi" });

    expect(await notifications().send({ title: "Done", url: "/#/session/s1" })).toEqual({ delivered: 1, skipped: null, held: true });
    expect(mac.frames).toMatchObject([{ type: "notification", notification: { title: "Done" } }]);
    expect(service.requests).toHaveLength(0);

    expect(await notifications().flush()).toBe(0);
    mac.client.presence = { deviceId: mac.id, level: "away", url: "/", lastInputAt: 0, reportedAt: Date.now() };
    expect(await notifications().flush()).toBe(1);
    expect(await opened(service.requests[0]!, phone.subscriber)).toMatchObject({ title: "Done", tag: "/#/session/s1" });
    expect(mac.frames).toHaveLength(1);
    expect(await notifications().flush()).toBe(0);
  });

  test("the computer's app closing gives them too, and a later notification of the session replaces the held one", async () => {
    const phone = await registerPhone("Phone");
    const mac = await connectMac();
    createSession("s1", projectId, { agentRuntimeType: "pi" });
    await notifications().send({ title: "One", url: "/#/session/s1" });
    await notifications().send({ title: "Two", url: "/#/session/s1" });

    state.process.clients.delete(mac.client);
    expect(await notifications().flush()).toBe(1);
    expect(service.requests).toHaveLength(1);
    expect(await opened(service.requests[0]!, phone.subscriber)).toMatchObject({ title: "Two" });
  });

  test("reading the session drops it, as does waiting longer than a push service would keep it", async () => {
    await registerPhone("Phone");
    const mac = await connectMac();
    createSession("s1", projectId, { agentRuntimeType: "pi" });
    await notifications().send({ title: "Read", url: "/#/session/s1" });
    updateActivityState("s1", "finished");
    await call("PATCH", "/api/sessions/s1/activity", { unread: false });
    await notifications().send({ title: "Old", tag: "old" });
    getDb().query("UPDATE notification_outbox SET queued_at = '2000-01-01T00:00:00.000Z' WHERE tag = 'old'").run();

    mac.client.presence = { deviceId: mac.id, level: "away", url: "/", lastInputAt: 0, reportedAt: Date.now() };
    expect(await notifications().flush()).toBe(0);
    expect(service.requests).toHaveLength(0);
  });

  test("Reins in front anywhere still notifies nobody", async () => {
    await registerPhone("Phone");
    const mac = await connectMac();
    const desk = connectBrowser({ deviceId: null, level: "using", url: "/", lastInputAt: 0, reportedAt: Date.now() });
    expect(await notifications().send({ title: "Hello" })).toEqual({ delivered: 0, skipped: "in-use", held: false });
    expect(mac.frames).toEqual([]);
    state.process.clients.delete(desk.client);
    expect(await notifications().flush()).toBe(0);
  });
});

describe("reports expire", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  /** A page's report arriving over its socket, as `ws.ts` takes it. */
  function report(client: WsClient, presence: Omit<BrowserPresence, "reportedAt">) {
    client.presence = { ...presence, reportedAt: Date.now() };
    state.process.app!.presenceChanged!();
  }

  test("a stale `using` no longer stops a notification", async () => {
    await registerPhone("Phone");
    const desk = connectBrowser(undefined);
    report(desk.client, { deviceId: null, level: "using", url: "/", lastInputAt: 0 });
    jest.advanceTimersByTime(PRESENCE_TTL_MS - 1);
    expect(await notifications().send({ title: "Fresh" })).toEqual({ delivered: 0, skipped: "in-use", held: false });

    jest.advanceTimersByTime(1);
    expect(await notifications().send({ title: "Stale" })).toEqual({ delivered: 1, skipped: null, held: false });
  });

  test("a `here` resent keeps holding; once stale, what it held goes to the other devices with no new message", async () => {
    const phone = await registerPhone("Phone");
    const { body: mac } = await call("POST", "/api/notifications/devices", { name: "beepboop", kind: "tauri" });
    const app = connectBrowser(undefined);
    const here = { deviceId: mac.id, level: "here", url: "/", lastInputAt: 0 } as const;
    report(app.client, here);
    expect(await notifications().send({ title: "Done", tag: "done" })).toEqual({ delivered: 1, skipped: null, held: true });

    jest.advanceTimersByTime(20_000);
    report(app.client, here);
    jest.advanceTimersByTime(PRESENCE_TTL_MS - 1);
    await notificationsIdle();
    expect(service.requests).toHaveLength(0);
    expect(await notifications().send({ title: "Still here", tag: "here" })).toMatchObject({ held: true });

    jest.advanceTimersByTime(1);
    await notificationsIdle();
    const given = await Promise.all(service.requests.map(request => opened(request, phone.subscriber)));
    expect(given.map(each => each.tag).toSorted()).toEqual(["done", "here"]);
    expect(app.frames).toHaveLength(2);
  });
});

test("logs each skip, hold, drop and delivery on one line, with the pages' reports", async () => {
  const info = spyOn(logger, "info").mockImplementation(() => {});
  try {
    await registerPhone("Phone");
    const { body: mac } = await call("POST", "/api/notifications/devices", { name: "beepboop", kind: "tauri" });
    const desk = connectBrowser({ deviceId: null, level: "using", url: "/#/tasks", lastInputAt: 0, reportedAt: Date.now() - PRESENCE_TTL_MS });
    const app = connectBrowser({ deviceId: mac.id, level: "using", url: "/", lastInputAt: 0, reportedAt: Date.now() });
    await notifications().send({ title: "Skipped", tag: "a" });
    app.client.presence = { deviceId: mac.id, level: "here", url: "/", lastInputAt: 0, reportedAt: Date.now() };
    await notifications().send({ title: "Held", tag: "b" });
    app.client.presence = { deviceId: mac.id, level: "away", url: "/", lastInputAt: Date.now() + 1_000, reportedAt: Date.now() };
    await notifications().flush();
    state.process.clients.delete(desk.client);

    expect(info.mock.calls.map(([line]) => String(line).replace(/\d+s/g, "Ns"))).toEqual([
      `Notifications: skipped "Skipped" (a), Reins in use: browser away (stale using, Ns ago), beepboop using / Ns`,
      `Notifications: "Held" (b) given to beepboop`,
      `Notifications: holding "Held" (b) for Phone: browser away (stale using, Ns ago), beepboop here Ns`,
      `Notifications: dropped "Held" (b) for Phone: seen, input at a computer since it came`,
    ]);
  } finally {
    info.mockRestore();
  }
});

describe("clearing on read", () => {
  test("reading a session clears its notifications: every page is told, and each device's next push and sync carry the tags", async () => {
    const phone = await registerPhone("Phone");
    createSession("s1", projectId, { agentRuntimeType: "pi" });
    await notifications().send({ title: "Done", url: "/#/session/s1" });
    const page = connectBrowser({ deviceId: null, level: "away", url: "/", lastInputAt: 0, reportedAt: Date.now() });

    updateActivityState("s1", "finished");
    expect((await call("PATCH", "/api/sessions/s1/activity", { unread: false })).status).toBe(200);
    expect(page.frames).toContainEqual({ type: "notifications_cleared", tags: ["/#/session/s1"] });

    state.process.clients.delete(page.client);
    await notifications().send({ title: "Other", tag: "other" });
    expect(await opened(service.requests[1]!, phone.subscriber)).toMatchObject({ tag: "other", clear: ["/#/session/s1"] });
    // Told once.
    expect((await call("POST", `/api/notifications/devices/${phone.id}/cleared`)).body).toEqual({ tags: [] });
  });

  test("a device that was sent nothing since is told when it syncs", async () => {
    const phone = await registerPhone("Phone");
    createSession("s1", projectId, { agentRuntimeType: "pi" });
    await notifications().send({ title: "Done", url: "/#/session/s1" });
    updateActivityState("s1", "finished");
    await call("PATCH", "/api/sessions/s1/activity", { unread: false });

    expect((await call("POST", `/api/notifications/devices/${phone.id}/cleared`)).body).toEqual({ tags: ["/#/session/s1"] });
    expect((await call("POST", `/api/notifications/devices/${phone.id}/cleared`)).body).toEqual({ tags: [] });
  });

  test("a session notified again after it was read is not cleared by the earlier read", async () => {
    const phone = await registerPhone("Phone");
    createSession("s1", projectId, { agentRuntimeType: "pi" });
    await notifications().send({ title: "One", url: "/#/session/s1" });
    updateActivityState("s1", "finished");
    await call("PATCH", "/api/sessions/s1/activity", { unread: false });
    await notifications().send({ title: "Two", url: "/#/session/s1" });

    expect(await opened(service.requests[1]!, phone.subscriber)).toMatchObject({ title: "Two", clear: [] });
    expect((await call("POST", `/api/notifications/devices/${phone.id}/cleared`)).body).toEqual({ tags: [] });
  });
});

describe("seen elsewhere", () => {
  test("visiting a notification's url, or a route under it, clears it; a route above it does not", async () => {
    await registerPhone("Phone");
    createSession("s1", projectId, { agentRuntimeType: "pi" });
    await notifications().send({ title: "Done", url: "/#/session/s1" });
    await notifications().send({ title: "Nodes", tag: "nodes", url: "/#/settings/nodes" });
    const page = connectBrowser({ deviceId: null, level: "using", url: "/#/session/s1/changes", lastInputAt: 0, reportedAt: Date.now() });
    await notifications().flush();
    expect(page.frames).toEqual([{ type: "notifications_cleared", tags: ["/#/session/s1"] }]);

    page.client.presence = { deviceId: null, level: "using", url: "/#/settings", lastInputAt: 0, reportedAt: Date.now() };
    await notifications().flush();
    expect(page.frames).toHaveLength(1);
  });

  test("visiting a notification's url clears it", async () => {
    await registerPhone("Phone");
    await notifications().send({ title: "Node beepboop is offline", tag: "node:beepboop", url: "/#/settings/nodes" });
    await notifications().send({ title: "Hello", tag: "hello" });
    const page = connectBrowser({ deviceId: null, level: "using", url: "/#/settings", lastInputAt: 0, reportedAt: Date.now() });
    await notifications().flush();
    expect(page.frames).toEqual([]);

    // On the url's page; a notification of `/` is not cleared by visiting Reins.
    page.client.presence = { deviceId: null, level: "using", url: "/#/settings/nodes", lastInputAt: 0, reportedAt: Date.now() };
    await notifications().flush();
    expect(page.frames).toEqual([{ type: "notifications_cleared", tags: ["node:beepboop"] }]);
    page.client.presence = { deviceId: null, level: "using", url: "/", lastInputAt: 0, reportedAt: Date.now() };
    await notifications().flush();
    expect(page.frames).toHaveLength(1);
  });

  test("input at the computer after a notification arrived drops the other devices' copy", async () => {
    await registerPhone("Phone");
    const { body: mac } = await call("POST", "/api/notifications/devices", { name: "beepboop", kind: "tauri" });
    const app = connectBrowser({ deviceId: mac.id, level: "here", url: "/", lastInputAt: Date.now() - 60_000, reportedAt: Date.now() });
    await notifications().send({ title: "Done", tag: "done" });

    // The user typed in another app after it came, then left.
    app.client.presence = { deviceId: mac.id, level: "away", url: "/", lastInputAt: Date.now() + 1_000, reportedAt: Date.now() };
    expect(await notifications().flush()).toBe(0);
    expect(service.requests).toHaveLength(0);
    expect(notifications().clear("done")).toBe(true);
  });
});

describe("clearing a tag", () => {
  test("clears it as reading its session would: every page is told, and each device's next push and sync carry it", async () => {
    const phone = await registerPhone("Phone");
    await notifications().send({ title: "Deploying", tag: "deploy:api" });
    const page = connectBrowser({ deviceId: null, level: "away", url: "/", lastInputAt: 0, reportedAt: Date.now() });

    expect(notifications().clear("deploy:api")).toBe(true);
    expect(page.frames).toEqual([{ type: "notifications_cleared", tags: ["deploy:api"] }]);
    expect(notifications().clear("deploy:api")).toBe(false);
    expect(notifications().clear("never-sent")).toBe(false);

    state.process.clients.delete(page.client);
    await notifications().send({ title: "Other", tag: "other" });
    expect(await opened(service.requests[1]!, phone.subscriber)).toMatchObject({ tag: "other", clear: ["deploy:api"] });
  });

  test("a click on a notification clears its tag (POST /api/notifications/clear), its held copy too", async () => {
    await registerPhone("Phone");
    const { body: mac } = await call("POST", "/api/notifications/devices", { name: "beepboop", kind: "tauri" });
    const app = connectBrowser({ deviceId: mac.id, level: "here", url: "/", lastInputAt: 0, reportedAt: Date.now() });
    await notifications().send({ title: "Node beepboop is offline", tag: "node:beepboop", url: "/#/settings/nodes" });

    expect(await call("POST", "/api/notifications/clear", { tag: "node:beepboop" })).toEqual({ status: 200, body: { cleared: true } });
    expect(app.frames).toContainEqual({ type: "notifications_cleared", tags: ["node:beepboop"] });
    app.client.presence = { deviceId: mac.id, level: "away", url: "/", lastInputAt: 0, reportedAt: Date.now() };
    expect(await notifications().flush()).toBe(0);
    expect((await call("POST", "/api/notifications/clear", { tag: "node:beepboop" })).body).toEqual({ cleared: false });
    expect((await call("POST", "/api/notifications/clear", { tag: "" })).status).toBe(400);
  });

  test("a held copy is dropped, so the other devices never get it", async () => {
    await registerPhone("Phone");
    const { body: mac } = await call("POST", "/api/notifications/devices", { name: "beepboop", kind: "tauri" });
    const app = connectBrowser({ deviceId: mac.id, level: "here", url: "/", lastInputAt: 0, reportedAt: Date.now() });
    await notifications().send({ title: "Deploying", tag: "deploy:api" });

    expect(notifications().clear("deploy:api")).toBe(true);
    app.client.presence = { deviceId: mac.id, level: "away", url: "/", lastInputAt: 0, reportedAt: Date.now() };
    expect(await notifications().flush()).toBe(0);
    expect(service.requests).toHaveLength(0);
  });

  test("reading a session clears every tag its notifications had", async () => {
    await registerPhone("Phone");
    createSession("s1", projectId, { agentRuntimeType: "pi" });
    await notifications().send({ title: "Done", url: "/#/session/s1" });
    await notifications().send({ title: "Deployed", url: "/#/session/s1", tag: "deploy:api" });
    const page = connectBrowser({ deviceId: null, level: "away", url: "/", lastInputAt: 0, reportedAt: Date.now() });

    updateActivityState("s1", "finished");
    await call("PATCH", "/api/sessions/s1/activity", { unread: false });
    expect(page.frames).toContainEqual({ type: "notifications_cleared", tags: ["/#/session/s1", "deploy:api"] });
  });
});

describe("default events", () => {
  test("a top-level session left unread by a completed run notifies once", async () => {
    const phone = await registerPhone("Phone");
    createSession("s1", projectId, { agentRuntimeType: "pi" });
    // As in a live session: the runtime is busy until the run's end is applied, the hooks included.
    stubRuntime(state.process, "s1");
    await runSettled(state.process, settled("s1"));
    await notificationsIdle();
    expect(service.requests).toHaveLength(1);
    expect(await opened(service.requests[0]!, phone.subscriber)).toMatchObject({ title: "A session", body: "Finished.", url: "/#/session/s1", tag: "/#/session/s1" });
  });

  test("the session's first message and reply are shown as plain text, without Markdown", async () => {
    const phone = await registerPhone("Phone");
    createSession("s1", projectId, { agentRuntimeType: "pi" });
    const tip = persistCanonicalMessages("s1", [
      { role: "user", content: [{ type: "text", text: "Add **notifications** to `Reins`:\n\n# Steps\n- [the doc](https://x.test/doc)" }], timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "## Done\n\n**Yes**, see `sw.js` and _the_ [PR](https://x.test/pr)." }], timestamp: 2 },
    ]);
    await runSettled(state.process, { ...settled("s1"), tipId: tip });
    await notificationsIdle();
    expect(await opened(service.requests[0]!, phone.subscriber)).toMatchObject({ title: "Add notifications to Reins: Steps the doc", body: "Done Yes, see sw.js and the PR." });
  });

  test("a failed run notifies that it failed, with the error", async () => {
    const phone = await registerPhone("Phone");
    createSession("s1", projectId, { agentRuntimeType: "pi" });
    await runSettled(state.process, settled("s1", "failed", "Rate limited"));
    await notificationsIdle();
    expect(await opened(service.requests[0]!, phone.subscriber)).toMatchObject({ title: "Failed: A session", body: "Rate limited" });
  });

  test("each event has its own switch", async () => {
    await registerPhone("Phone");
    createSession("s1", projectId, { agentRuntimeType: "pi" });
    setSetting("notify_session_finished", false);
    await runSettled(state.process, settled("s1"));
    await notificationsIdle();
    expect(service.requests).toHaveLength(0);
    await runSettled(state.process, settled("s1", "failed", "boom"));
    await notificationsIdle();
    expect(service.requests).toHaveLength(1);

    setSetting("notify_session_failed", false);
    await runSettled(state.process, settled("s1", "failed", "boom"));
    await notificationsIdle();
    expect(service.requests).toHaveLength(1);
  });

  test("child and hidden sessions, aborted runs and runs that leave the session read do not notify", async () => {
    await registerPhone("Phone");
    createSession("parent", projectId, { agentRuntimeType: "pi" });
    createSession("child", projectId, { agentRuntimeType: "pi", parentSessionId: "parent" });
    createSession("hidden", projectId, { agentRuntimeType: "pi", background: true });
    createSession("aborted", projectId, { agentRuntimeType: "pi" });
    for (const status of ["completed", "failed"] as const) {
      await runSettled(state.process, settled("child", status, "x"));
      await runSettled(state.process, settled("hidden", status, "x"));
    }
    await runSettled(state.process, settled("aborted", "aborted"));
    await notificationsIdle();
    expect(service.requests).toHaveLength(0);
  });

  test("not while the user is using Reins", async () => {
    await registerPhone("Phone");
    connectBrowser({ deviceId: null, level: "using", url: "/#/session/s1", lastInputAt: 0, reportedAt: Date.now() });
    createSession("s1", projectId, { agentRuntimeType: "pi" });
    await runSettled(state.process, settled("s1"));
    await notificationsIdle();
    expect(service.requests).toHaveLength(0);
  });
});
