import { afterEach, describe, expect, test } from "bun:test";
import { AppShell } from "../../components/app.js";
import { collectTemplateValues, templateToString } from "../helpers/lit-template.js";

const originalLocation = globalThis.location;

function fullOutput(value: unknown): string {
  return `${templateToString(value)}\n${templateToString(collectTemplateValues(value))}`;
}

function installLocation() {
  Reflect.set(globalThis, "location", { protocol: "http:", host: "localhost:3000", hash: "" });
}

function installStore(shell: AppShell, route: { name: string; params: Record<string, string> }) {
  Reflect.set(shell, "currentRoute", route);
  Reflect.set(shell, "appStore", {
    connected: true,
    projects: [{ id: 42, name: "Reins" }],
    projectsStore: {},
    settingsStore: {},
  });
}

afterEach(() => {
  Reflect.set(globalThis, "location", originalLocation);
});

describe("AppShell route outlet", () => {
  test("owns route selection", () => {
    installLocation();
    const shell = new AppShell();
    const routes = Reflect.get(shell, "routes");

    routes.applyRoute({ name: "session", params: { sessionId: "s1" } });

    expect(Reflect.get(shell, "currentRoute")).toEqual({
      name: "session",
      params: { sessionId: "s1" },
    });
  });

  test("renders the registered workspace page for session routes", () => {
    installLocation();
    const shell = new AppShell();
    installStore(shell, { name: "session", params: { sessionId: "s1" } });

    const output = fullOutput(shell.render());

    expect(output).toContain("<app-workspace");
    expect(output).not.toContain("<project-history");
  });

  test("renders the registered full-screen History page without workspace-specific branching", () => {
    installLocation();
    const shell = new AppShell();
    installStore(shell, { name: "project-history", params: { projectId: "42" } });

    const output = fullOutput(shell.render());

    expect(output).toContain("<project-history");
    expect(output).toContain("Reins");
    expect(output).not.toContain("<app-workspace");
  });

  test("keeps global overlays outside the routed page", () => {
    installLocation();
    const shell = new AppShell();
    installStore(shell, { name: "empty", params: {} });

    const output = fullOutput(shell.render());

    expect(output).toContain("<app-launcher");
    expect(output).toContain("<file-search");
    expect(output).toContain("<file-browser");
    expect(output).toContain("<image-lightbox");
    expect(output).toContain("<workspace-modal");
  });
});

describe("AppShell's containers", () => {
  const originalHistory = globalThis.history;
  afterEach(() => Reflect.set(globalThis, "history", originalHistory));

  test("close the modal for a view opened in the Inspector, which is under it, so the view shows beside the page", () => {
    Reflect.set(globalThis, "location", { protocol: "http:", host: "localhost:3000", hash: "#/new?modal=/session/s1" });
    let backs = 0;
    Reflect.set(globalThis, "history", { state: { "reins:opened-modal": true }, back: () => { backs += 1; } });
    const shell = new AppShell();
    const modal = Reflect.get(shell, "modal");
    modal.follow();
    const { containers } = Reflect.get(shell, "sdkHost");
    const view = { view: "file", source: { nodeId: "node", path: "/work" }, path: "README.md" };

    containers.inspector.open(view);

    expect(backs).toBe(1);
    expect(Reflect.get(shell, "appStore").inspector.tabs.map((tab: { view: unknown }) => tab.view)).toEqual([view]);
  });
});
