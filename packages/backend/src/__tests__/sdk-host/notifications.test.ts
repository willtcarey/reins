import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ServerSdk } from "@reins/sdk/server";
import { runScript } from "../../tools/execute.js";
import { searchScriptApi } from "../../tools/search.js";
import { createAppState, type TestAppState } from "../helpers/app-state.js";
import { useTestDb } from "../helpers/test-db.js";
import { scriptContext } from "../helpers/script-context.js";
import { decryptPushPayload, startFakePushService, subscriberKeys, type FakePushService, type Subscriber } from "../helpers/fake-push-service.js";
import { createDevice } from "../../notifications/notification-store.js";

describe("reins.notifications", () => {
  useTestDb();
  let service: FakePushService;
  let subscriber: Subscriber;
  beforeEach(async () => {
    service = startFakePushService();
    subscriber = await subscriberKeys();
    createDevice({ name: "Phone", kind: "webpush", subscription: { endpoint: service.endpoint("phone"), keys: subscriber.keys }, origin: "https://reins.test" });
  });
  afterEach(() => service.stop());

  async function run(state: TestAppState, code: string) {
    const result = await runScript(scriptContext(state, { sessionId: "caller" }), code);
    if (!result.ok) throw new Error(result.error);
    return JSON.parse(result.text);
  }
  const received = async () => JSON.parse(new TextDecoder().decode(await decryptPushPayload((await service.next()).body, subscriber)));

  test("a script sends a notification that opens its session", async () => {
    const state = createAppState();
    expect(await run(state, "return await reins.notifications.send({ title: 'Deployed', body: 'api is live', url: (await reins.sessions.current()).url })"))
      .toEqual({ delivered: 1, skipped: null, held: false });
    expect(await received()).toEqual({ title: "Deployed", body: "api is live", tag: "/#/session/caller", url: "/#/session/caller", clear: [] });
  });

  test("an extension's notification of something else opens its route, and the extension clears it when it is done", async () => {
    let reins: ServerSdk | undefined;
    const state = createAppState(undefined, { extensions: [{ name: "nodes", register: sdk => { reins = sdk; return () => {}; } }] });
    const frames: unknown[] = [];
    state.process.clients.add({ ws: { send(data: string) { frames.push(JSON.parse(data)); return data.length; } }, presence: { deviceId: null, level: "away", url: "/", lastInputAt: 0, reportedAt: Date.now() } });

    await reins!.notifications.send({ title: "Node beepboop is offline", tag: "node:beepboop", url: "/#/settings/nodes" });
    expect(await received()).toMatchObject({ tag: "node:beepboop", url: "/#/settings/nodes" });
    expect(await reins!.notifications.clear("node:beepboop")).toEqual({ cleared: true });
    expect(frames).toEqual([{ type: "notifications_cleared", tags: ["node:beepboop"] }]);
    expect(await run(state, "return await reins.notifications.clear('node:beepboop')")).toEqual({ cleared: false });
  });

  test("a script's arguments are checked", async () => {
    const state = createAppState();
    expect(run(state, "return await reins.notifications.send({ body: 'no title' })")).rejects.toThrow("title");
    expect(run(state, "return await reins.notifications.send({ title: 'x', priority: 'high' })")).rejects.toThrow("has no field \"priority\"");
  });

  test("an extension sends through reins.notifications as scripts do", async () => {
    let reins: ServerSdk | undefined;
    createAppState(undefined, { extensions: [{ name: "inbox", register: sdk => { reins = sdk; return () => {}; } }] });
    expect(await reins!.notifications.send({ title: "From the inbox", tag: "inbox:1" })).toEqual({ delivered: 1, skipped: null, held: false });
    expect(await received()).toMatchObject({ title: "From the inbox", tag: "inbox:1", url: "/" });
  });

  test("search documents it", () => {
    const docs = searchScriptApi("notify phone").text;
    expect(docs).toContain("send(notification: {");
    expect(docs).toContain("reins.notifications.send({ title:");
    expect(searchScriptApi("clear notification").text).toContain("clear(tag: string)");
  });
});
