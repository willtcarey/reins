import { afterEach, describe, expect, test } from "bun:test";
import type { HttpOutput } from "@reins/sdk";
import type { RecentSessionsApi } from "@backend/extensions/recent-sessions/api.js";
import { RecentSection, RecentSessions, registerRecentSessions, rowActions } from "../../../extensions/recent-sessions/recent-sessions.js";
import { makeSessionListItem } from "../../helpers/fixtures.js";
import { collectTemplateEventListeners } from "../../helpers/lit-template.js";
import { mockFetch, restoreFetch } from "../../helpers/mock-fetch.js";
import { shownSession, testSdk } from "../../helpers/reins-sdk.js";

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
type RecentSession = HttpOutput<RecentSessionsApi["list"]>[number];
const extension = { name: "recent-sessions", label: "Recent sessions" };

const row = (id: string, overrides: Partial<RecentSession> = {}): RecentSession => ({
  id, name: `Session ${id}`, firstMessage: null, project: "Api", task: null, updatedAt: "2026-01-01T00:00:00.000Z", activity: null, ...overrides,
});

afterEach(restoreFetch);

describe("Recent sessions", () => {
  test("shows what its backend part answers, and asks again once after sessions change", async () => {
    const sdk = testSdk<RecentSessionsApi>({ extension });
    const requests: string[] = [];
    let answer = [row("a"), row("b")];
    mockFetch((url, init) => {
      requests.push(`${init?.method} ${url} ${init?.body}`);
      return json(answer);
    });
    const recent = new RecentSessions(sdk.reins, 0);

    recent.start();
    await settle();
    const first = recent.rows.map(({ id }) => id);
    answer = [row("b", { activity: "unread" }), row("a")];
    sdk.sessions.setMany([makeSessionListItem("b", { activityState: "finished" })]);
    sdk.sessions.setMany([makeSessionListItem("c")]);
    await settle();
    await settle();
    recent.stop();

    expect(first).toEqual(["a", "b"]);
    expect(recent.rows.map(({ id, activity }) => ({ id, activity }))).toEqual([{ id: "b", activity: "unread" }, { id: "a", activity: null }]);
    expect(requests).toEqual(Array(2).fill('POST /api/extensions/recent-sessions/list {"limit":8}'));
  });

  test("a row's activity follows the app's session at once, before its backend part answers again", async () => {
    const sdk = testSdk<RecentSessionsApi>({ extension });
    sdk.sessions.setMany([makeSessionListItem("a", { activityState: "finished" }), makeSessionListItem("b")]);
    // The backend part has not seen the change yet: it still answers unread.
    mockFetch(() => json([row("a", { activity: "unread" }), row("b")]));
    const recent = new RecentSessions(sdk.reins, 60_000);
    let heard = 0;
    recent.subscribe(() => { heard += 1; });
    recent.start();
    await settle();
    const before = recent.rows.map(({ activity }) => activity);
    const heardBefore = heard;

    sdk.sessions.set("a", { activityState: null });
    await settle();
    recent.stop();

    expect(before).toEqual(["unread", null]);
    expect(recent.rows.map(({ id, activity }) => ({ id, activity }))).toEqual([{ id: "a", activity: null }, { id: "b", activity: null }]);
    expect(heard).toBeGreaterThan(heardBefore);
  });

  test("a row's menu opens its session in the modal, copies its ID, marks it read or unread unless it runs, renames it and archives it", () => {
    const { reins, modal } = testSdk<RecentSessionsApi>({ extension });
    reins.views.register("session", { pane: { title: () => "Chat", description: () => "", icon: { mount: () => {} }, mount: () => {} } });
    const renamed: string[] = [];
    const sdk = { ...reins, ui: { renameSession: async (sessionId: string) => { renamed.push(sessionId); return true; } } };
    const recent = new RecentSessions(sdk, 0);
    mockFetch(() => json([]));
    const actions = (activity: RecentSession["activity"]) => rowActions(sdk, recent, row("s1", { activity }));
    const labels = (activity: RecentSession["activity"]) => actions(activity).map(({ label }) => label);

    void actions(null).find(({ label }) => label === "Rename")?.run();
    void actions(null).find(({ label }) => label === "Open in a modal")?.run();

    expect(labels(null)).toEqual(["Open in a modal", "Copy session ID", "Mark as unread", "Rename", "Archive"]);
    expect(labels("unread")).toEqual(["Open in a modal", "Copy session ID", "Mark as read", "Rename", "Archive"]);
    expect(labels("running")).toEqual(["Open in a modal", "Copy session ID", "Rename", "Archive"]);
    expect(renamed).toEqual(["s1"]);
    expect(modal.view).toEqual({ view: "session", sessionId: "s1" });
  });

  test("a row opens its session in the main area, or with Option (Alt) held in the modal", () => {
    const { reins, modal } = testSdk<RecentSessionsApi>({ extension });
    reins.views.register("session", { pane: { title: () => "Chat", description: () => "", icon: { mount: () => {} }, mount: () => {} } });
    const section = new RecentSection();
    const template = Reflect.get(section, "row").call(section, reins, new RecentSessions(reins, 0), row("s1"), null);
    const [activate] = collectTemplateEventListeners(template, "info-card-activate");

    activate?.(new CustomEvent("info-card-activate", { detail: { altKey: true } }));
    expect(modal.view).toEqual({ view: "session", sessionId: "s1" });

    // Opened in the main area, it closes the modal over it.
    activate?.(new CustomEvent("info-card-activate", { detail: { altKey: false } }));
    expect(modal.view).toBeNull();
  });

  test("draws again when the main area's session changes, not when only what else it is about does", () => {
    const { reins, showMain, source } = testSdk<RecentSessionsApi>({ extension, current: shownSession("s") });
    const section = new RecentSection();
    section.reins = reins;
    section.recent = new RecentSessions(reins, 0);
    // Lit's DOM shim can neither draw nor query; the update it would do once connected is not what is tested.
    Reflect.set(section, "update", () => {});
    Reflect.defineProperty(section, "rows", { value: null });
    section.connectedCallback();
    Reflect.get(section, "willUpdate").call(section);
    let asked = 0;
    section.requestUpdate = () => { asked += 1; };
    const shown = shownSession("s");

    showMain({ ...shown, subject: [{ type: "file", id: { source, path: "a.ts" } }, ...shown.subject] });
    showMain({ ...shown, subject: [{ type: "file", id: { source, path: "b.ts" } }, ...shown.subject] });
    const forFiles = asked;
    showMain(shownSession("t"));

    expect([forFiles, asked]).toEqual([0, 1]);
  });

  test("is the sidebar's Recent section", () => {
    const { reins, sidebar } = testSdk<RecentSessionsApi>({ extension });

    registerRecentSessions(reins);

    expect(sidebar.shown().map(({ id, title }) => ({ id, title }))).toEqual([{ id: "recent", title: "Recent" }]);
  });
});
