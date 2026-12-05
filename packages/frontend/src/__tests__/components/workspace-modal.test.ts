import { describe, expect, test } from "bun:test";
import type { PaneContext } from "@reins/sdk";
import { WorkspaceModal } from "../../components/workspace-modal.js";
import { registerSessionViews } from "../../components/session-views.js";
import { AppStore } from "../../models/stores/app-store.js";
import { RoutedModal, type ModalHistory } from "../../routing/modal.js";
import { clickButton, collectTemplateEventListeners, collectTemplateProperties, templateToString } from "../helpers/lit-template.js";
import { StubClient } from "../helpers/stub-client.js";
import { registerInboxPage } from "../helpers/inbox-page.js";

/** The modal over the app's views, at `#/view/test-inbox?repository=desk`, drawn by a `<workspace-modal>`. */
function modalApp() {
  const app = new AppStore(new StubClient());
  registerSessionViews(app.views, app);
  registerInboxPage({ views: { register: (name, renderer) => app.views.register(name, renderer) } });
  const entries = ["#/view/test-inbox?repository=desk"];
  const history: ModalHistory = {
    get hash() { return entries.at(-1) ?? ""; },
    openedModal: true,
    go(hash, { replace }) {
      if (replace) entries[entries.length - 1] = hash;
      else entries.push(hash);
    },
    back() { entries.pop(); },
  };
  const element = new WorkspaceModal();
  const modal = new RoutedModal(app.views, () => element, history);
  element.app = app;
  element.modal = modal;
  app.sessionCache.set("s1", {
    name: "Fix the release", projectId: 7, views: { pinned: ["diff-file-tree"], main: ["session", "session-changes"] },
  });
  /** The dialog's body as drawn now. */
  const body = () => collectTemplateProperties(element.render(), "body")[0];
  return { app, modal, element, entries, body };
}

function isPaneContext(value: unknown): value is PaneContext {
  return typeof value === "object" && value !== null && "container" in value;
}

describe("the modal's dialog", () => {
  test("is closed while the modal shows nothing", () => {
    const { element } = modalApp();

    expect(collectTemplateProperties(element.render(), "open")).toEqual([false]);
  });

  test("shows the view's pane in the modal, with what it is about as its heading, and not the other tabs of its subject", () => {
    const { modal, body, element } = modalApp();

    modal.open({ view: "session", sessionId: "s1" });

    expect(collectTemplateProperties(element.render(), "open")).toEqual([true]);
    expect(collectTemplateProperties(element.render(), "heading")).toEqual(["Fix the release"]);
    const contexts = collectTemplateProperties(body(), "context").filter(isPaneContext);
    expect(contexts.length).toBeGreaterThan(0);
    expect(contexts.every((context) => context.container === "modal")).toBe(true);
    expect(collectTemplateProperties(body(), "view")).toContainEqual({ view: "session", sessionId: "s1" });
    expect(collectTemplateProperties(body(), "view")).not.toContainEqual({ view: "session-changes", sessionId: "s1" });
    expect(templateToString(body())).toContain("Fix the release");
  });

  test("has one bar: the session's own tools (files, branch) are in its header, not in a toolbar under it", () => {
    const { app, modal, body } = modalApp();

    modal.open({ view: "session", sessionId: "s1" });

    expect(templateToString(body())).not.toContain("<app-main-toolbar");
    expect(collectTemplateProperties(body(), "presentation")).toContain(app.views.rendererFor({ view: "session", sessionId: "s1" })?.pane?.toolbar);
    expect(templateToString(body()).match(/<header/g)).toHaveLength(1);
  });

  test("shows a view alone with its title and icon", () => {
    const { modal, body } = modalApp();

    modal.open({ view: "test-inbox", repository: "spoke" });

    expect(templateToString(body())).toContain("Inbox · spoke");
    expect(collectTemplateProperties(body(), "tabs")).toEqual([]);
    expect(collectTemplateProperties(body(), "presentation").length).toBeGreaterThanOrEqual(2);
  });

  test("opens its view in the main area from Open in main, and closes from its close button, Back, Escape or its backdrop", () => {
    const { modal, body, element, entries } = modalApp();
    modal.open({ view: "session", sessionId: "s1" });

    clickButton(body(), "Open in main");
    expect(entries).toEqual(["#/view/test-inbox?repository=desk", "#/session/s1"]);
    expect(modal.view).toBeNull();

    entries.pop();
    for (const close of [() => clickButton(body(), "Close"), () => clickButton(body(), "Back"), () => {
      for (const listener of collectTemplateEventListeners(element.render(), "dialog-cancel")) listener(new Event("dialog-cancel"));
    }]) {
      modal.open({ view: "session", sessionId: "s1" });
      close();
      expect(modal.view).toBeNull();
      expect(entries).toEqual(["#/view/test-inbox?repository=desk"]);
    }
  });

  test("searches the files of the session it shows on ⌘P, as the main area does", () => {
    const { app, modal, body, element } = modalApp();
    app.sessionCache.set("s1", {
      projectId: 7, taskId: null, createdAt: "", updatedAt: "", messageCount: 0, state: { model: null, thinkingLevel: "off" }, kind: "agent",
      placement: { available: true, removed: false, nodeId: "node", nodeName: "Node", path: "/work" },
    });
    modal.open({ view: "session", sessionId: "s1" });
    Reflect.set(element, "querySelector", () => ({ subject: () => [{ type: "session", id: "s1" }] }));
    const scopes: unknown[] = [];
    element.addEventListener("open-file-search", (event) => scopes.push(event.detail));
    const shortcut = Object.assign(new Event("keydown", { cancelable: true }), { key: "p", metaKey: true, ctrlKey: false });

    for (const listener of collectTemplateEventListeners(body(), "keydown")) listener(shortcut);

    expect(scopes).toEqual([{ source: { nodeId: "node", path: "/work" } }]);
    expect(shortcut.defaultPrevented).toBe(true);
  });

  test("is about what its mounted view says", () => {
    const { modal, element } = modalApp();
    modal.open({ view: "session", sessionId: "s1" });

    expect(element.subject()).toEqual([]);
  });
});
