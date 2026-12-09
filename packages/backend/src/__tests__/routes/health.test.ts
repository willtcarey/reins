import { describe, test, expect } from "bun:test";
import { buildRouter } from "../../routes/index.js";
import { makeRequest } from "../helpers/request.js";
import { createAppState, stubRuntime } from "../helpers/app-state.js";
import { useTestDb } from "../helpers/test-db.js";
import { createProject } from "../project-fixture.js";
import { createSession } from "../session-fixture.js";
import { connectScriptedNode } from "../helpers/loopback-node.js";
import { getDb } from "../../app-globals.js";

describe("GET /api/health", () => {
  useTestDb();

  test("returns 200 with status ok", async () => {
    const router = buildRouter();
    const state = createAppState();
    const res = await router.handle(makeRequest("GET", "/api/health"), state);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(200);
    const body = await res!.json();
    expect(body.status).toBe("ok");
    expect(body.activeSessions).toBe(0);
    expect(body.streaming).toBe(false);
  });

  test("reports running sessions", async () => {
    const router = buildRouter();
    const project = createProject("Health", "/tmp/health-active");
    createSession("running", project.id, { agentRuntimeType: "pi" });
    createSession("idle", project.id, { agentRuntimeType: "pi" });
    const state = createAppState();
    stubRuntime(state.process, "running");
    stubRuntime(state.process, "idle", { busy: () => false });

    const res = await router.handle(makeRequest("GET", "/api/health"), state);
    const body = await res!.json();
    expect(body.activeSessions).toBe(1);
    expect(body.streaming).toBe(true);
  });

  test("lists every node with whether it is connected", async () => {
    getDb().exec("INSERT INTO nodes (id, name) VALUES ('remote', 'Remote')");
    const state = createAppState();
    const health = async () => (await (await buildRouter().handle(makeRequest("GET", "/api/health"), state))!.json()).nodes;
    expect(await health()).toEqual([{ id: "internal", name: "Internal", connected: false }, { id: "remote", name: "Remote", connected: false }]);
    await connectScriptedNode(state, "remote", {}).ready();
    expect(await health()).toEqual([{ id: "internal", name: "Internal", connected: false }, { id: "remote", name: "Remote", connected: true }]);
  });

  test("lists each open page's last presence report, a stale one as away", async () => {
    const state = createAppState();
    getDb().exec("INSERT INTO notification_devices (id, name, kind) VALUES ('mac', 'beepboop', 'tauri')");
    const now = Date.now();
    const ws = { send: () => 0 };
    state.process.clients.add({ ws, presence: { deviceId: "mac", level: "here", url: "/", lastInputAt: now - 5_000, reportedAt: now - 1_000 } });
    state.process.clients.add({ ws, presence: { deviceId: null, level: "using", url: "/#/tasks", lastInputAt: now - 60_000, reportedAt: now - 40_000 } });
    state.process.clients.add({ ws });
    const { pages } = await (await buildRouter().handle(makeRequest("GET", "/api/health"), state))!.json();
    expect(pages).toEqual([
      { device: "beepboop", level: "here", reported: "here", url: "/", reportedAgoMs: expect.any(Number), idleMs: expect.any(Number) },
      { device: null, level: "away", reported: "using", url: "/#/tasks", reportedAgoMs: expect.any(Number), idleMs: expect.any(Number) },
    ]);
    expect(pages[1].reportedAgoMs).toBeGreaterThanOrEqual(40_000);
  });
});
