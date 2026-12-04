import { describe, expect, test } from "bun:test";
import type { Subject, View } from "@reins/sdk";
import { appRouter, mainViewOf, modalViewOf, splitModalHash, withModalHash } from "../../routing/app-router.js";
import { RoutedModal, type ModalHistory } from "../../routing/modal.js";
import { registerSessionViews } from "../../components/session-views.js";
import { AppStore } from "../../models/stores/app-store.js";
import { StubClient } from "../helpers/stub-client.js";
import { registerInboxPage } from "../helpers/inbox-page.js";

interface Entry {
  hash: string;
  openedModal: boolean;
}

/**
 * A browser's history, as the modal reaches it: entries and the one shown, with Back and Forward, each telling the
 * modal the URL changed as the browser's `hashchange` would (after `follow` is set).
 */
function nothingToFollow() {}

function testHistory(hash: string, openedModal = false) {
  const entries: Entry[] = [{ hash, openedModal }];
  let index = 0;
  let follow: () => void = nothingToFollow;
  const history: ModalHistory & { forward(): void } = {
    get hash() { return entries[index]?.hash ?? ""; },
    get openedModal() { return entries[index]?.openedModal ?? false; },
    go(next, { replace, openedModal: mark }) {
      if (replace) entries[index] = { hash: next, openedModal: mark };
      else {
        entries.splice(index + 1, entries.length, { hash: next, openedModal: mark });
        index += 1;
      }
      follow();
    },
    back() {
      index = Math.max(0, index - 1);
      follow();
    },
    forward() {
      index = Math.min(entries.length - 1, index + 1);
      follow();
    },
  };
  return {
    history,
    hashes: () => entries.map((entry) => entry.hash),
    get index() { return index; },
    listen(listener: () => void) { follow = listener; },
  };
}

/** A modal over the app's session views and an inbox page, at `hash`; `subject` is what its page says the view is about. */
function testModal(hash = "#/view/test-inbox?repository=desk", { openedModal = false, subject = [] }: { openedModal?: boolean; subject?: Subject[] } = {}) {
  const app = new AppStore(new StubClient());
  registerSessionViews(app.views, app);
  registerInboxPage({ views: { register: (name, renderer) => app.views.register(name, renderer) } });
  const browser = testHistory(hash, openedModal);
  const modal = new RoutedModal(app.views, () => ({ subject: () => subject }), browser.history);
  browser.listen(() => modal.follow());
  modal.follow();
  return { modal, browser, views: app.views };
}

const session = (sessionId: string): View => ({ view: "session", sessionId });

describe("the modal's URL", () => {
  test("is a part of the main area's route, which the main area's view does not see", () => {
    expect(splitModalHash("#/view/test-inbox?repository=desk&modal=/session/s1")).toEqual({ main: "#/view/test-inbox?repository=desk", modal: "/session/s1" });
    expect(splitModalHash("#/session/s2?modal=/session/s1")).toEqual({ main: "#/session/s2", modal: "/session/s1" });
    expect(splitModalHash("#/session/s2")).toEqual({ main: "#/session/s2", modal: null });
    expect(mainViewOf(appRouter.resolve(splitModalHash("#/view/test-inbox?repository=desk&modal=/session/s1").main))).toEqual({ view: "test-inbox", repository: "desk" });
  });

  test("gives back the view that went in, whatever its route", () => {
    const changes = withModalHash("#/view/test-inbox?repository=desk", "/session/s1/changes?file=src/a.ts");
    const file = withModalHash("#/", "/view/file?path=README.md&source={\"nodeId\":\"n\",\"path\":\"/w\"}");

    expect(changes).toBe("#/view/test-inbox?repository=desk&modal=/session/s1/changes%3Ffile%3Dsrc/a.ts");
    expect(modalViewOf(splitModalHash(changes).modal)).toEqual({ view: "session-changes", sessionId: "s1", file: "src/a.ts" });
    expect(modalViewOf(splitModalHash(file).modal)).toEqual({ view: "file", path: "README.md", source: { nodeId: "n", path: "/w" } });
    expect(modalViewOf(null)).toBeNull();
    expect(modalViewOf("/settings")).toBeNull();
  });
});

describe("the modal", () => {
  test("opens a view as a new history entry over the page shown, which stays", () => {
    const { modal, browser } = testModal();

    modal.open(session("s1"));

    expect(browser.hashes()).toEqual(["#/view/test-inbox?repository=desk", "#/view/test-inbox?repository=desk&modal=/session/s1"]);
    expect(modal.view).toEqual(session("s1"));
  });

  test("replaces its view, and its history entry, when another view opens in it, so Back does not step through each", () => {
    const { modal, browser } = testModal();

    modal.open(session("s1"));
    modal.open(session("s2"));
    modal.open({ view: "session-changes", sessionId: "s2" });

    expect(browser.hashes()).toEqual(["#/view/test-inbox?repository=desk", "#/view/test-inbox?repository=desk&modal=/session/s2/changes"]);
    expect(modal.view).toEqual({ view: "session-changes", sessionId: "s2" });
    browser.history.back();
    expect(modal.view).toBeNull();
  });

  test("closes with Back, and opens again with Forward", () => {
    const { modal, browser } = testModal();
    modal.open(session("s1"));

    modal.close();
    expect(modal.view).toBeNull();
    expect(browser.index).toBe(0);

    browser.history.forward();
    expect(modal.view).toEqual(session("s1"));
  });

  test("goes back once for closes asked for before the browser went back, as a second Escape would", () => {
    const { modal, browser } = testModal();
    modal.open(session("s1"));
    // The browser goes back a task later.
    let backs = 0;
    const goBack = browser.history.back.bind(browser.history);
    browser.history.back = () => { backs += 1; };

    modal.close();
    modal.close();
    expect(backs).toBe(1);

    goBack();
    expect(modal.view).toBeNull();
    modal.open(session("s2"));
    expect(modal.view).toEqual(session("s2"));
  });

  test("shows the view in the URL at once, so a reload or a link shows it, and closes in place when its entry was not one it added", () => {
    const { modal, browser } = testModal("#/session/s2?modal=/session/s1");

    expect(modal.view).toEqual(session("s1"));
    modal.close();

    expect(browser.hashes()).toEqual(["#/session/s2"]);
    expect(modal.view).toBeNull();
  });

  test("gives a new view object for each open of the view shown, and keeps it while the URL keeps the view", () => {
    const { modal, browser } = testModal();
    modal.open(session("s1"));
    const first = modal.view;

    modal.follow();
    expect(modal.view).toBe(first);

    modal.open(session("s1"));
    expect(modal.view).toEqual(session("s1"));
    expect(modal.view).not.toBe(first);
    expect(browser.hashes()).toHaveLength(2);
  });

  test("tells its listeners when what it shows changes, and is what its page says the view is about", () => {
    const subject: Subject[] = [{ type: "session", id: "s1" }];
    const { modal } = testModal(undefined, { subject });
    let told = 0;
    modal.subscribe(() => { told += 1; });

    expect(modal.current()).toBeNull();
    modal.open(session("s1"));
    modal.changed();
    modal.changed();

    expect(told).toBe(1);
    expect(modal.current()).toEqual({ view: session("s1"), subject });
    modal.close();
    modal.changed();
    expect(told).toBe(2);
  });

  test("refuses a view without a pane presentation, or one the URL cannot hold", () => {
    const { modal, browser, views } = testModal();
    views.register("file-reference", { inline: { mount: () => {} } });

    expect(() => modal.open({ view: "file-reference", path: "a.ts" })).toThrow('The "file-reference" view has no pane presentation, so the modal cannot show it');
    expect(() => modal.open({ view: "project-history", projectId: 1 })).toThrow('The "project-history" view has no pane presentation, so the modal cannot show it');
    expect(() => modal.open({ view: "session" })).toThrow('The modal cannot show this "session" view');
    expect(browser.hashes()).toHaveLength(1);
  });

  test("closes the view it shows when asked to close it, by its key, and no other", () => {
    const { modal } = testModal();
    modal.open({ view: "session-changes", sessionId: "s1", file: "a.ts" });

    modal.closeView(session("s1"));
    modal.closeView({ view: "session-changes", sessionId: "s2" });
    expect(modal.view).not.toBeNull();

    modal.closeView({ view: "session-changes", sessionId: "s1" });
    expect(modal.view).toBeNull();
  });

  test("opens its view in the main area in place of its own entry, so Back returns to the page it was over", () => {
    const { modal, browser } = testModal();
    modal.open({ view: "session-changes", sessionId: "s1" });

    modal.openInMain();

    expect(browser.hashes()).toEqual(["#/view/test-inbox?repository=desk", "#/session/s1/changes"]);
    expect(modal.view).toBeNull();
    browser.history.back();
    expect(browser.history.hash).toBe("#/view/test-inbox?repository=desk");
    expect(modal.view).toBeNull();
  });
});
