import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import "../../helpers/local-storage.js";
import { Loadable } from "../../../helpers/loadable.js";
import { ReviewDiffPanel } from "../../../components/changes/review-diff-panel.js";
import { InlineReviewController } from "../../../controllers/inline-review-controller.js";
import { CodeReviewStore } from "../../../models/stores/code-review-store.js";
import { DiffStore, type DiffPatchData } from "../../../models/stores/diff-store.js";
import { diffStyleSetting } from "../../helpers/server-settings.js";
import {
  collectTemplateValues,
  templateToString,
} from "../../helpers/lit-template.js";

const PATCH = `diff --git a/src/example.ts b/src/example.ts
index 1111111..2222222 100644
--- a/src/example.ts
+++ b/src/example.ts
@@ -1 +1 @@
-old
+new
`;

function loadedPatch(patch = PATCH): DiffPatchData {
  return {
    patch,
    cacheKeyPrefix: "project-7-v1",
    version: 1,
    branch: "task/example",
    baseBranch: "master",
  };
}

interface RepeatDirectiveResult {
  _$litDirective$: unknown;
  values: [
    Array<{ id: string }>,
    (item: { id: string }, index: number) => unknown,
    (item: { id: string }, index: number) => unknown,
  ];
}

function isRepeatDirectiveResult(value: unknown): value is RepeatDirectiveResult {
  return typeof value === "object"
    && value !== null
    && "_$litDirective$" in value
    && "values" in value
    && Array.isArray(value.values)
    && value.values.length === 3;
}

function manyFilePatch(count: number): string {
  return Array.from({ length: count }, (_, index) => `diff --git a/src/file-${index}.ts b/src/file-${index}.ts
index 1111111..2222222 100644
--- a/src/file-${index}.ts
+++ b/src/file-${index}.ts
@@ -1 +1 @@
-old-${index}
+new-${index}
`).join("");
}

const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");

/** A window whose layout is the phone's (`max-width: 767px`) or not, for the panel built after it. */
function useViewport(mobile: boolean) {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { matchMedia: () => ({ matches: mobile, addEventListener() {}, removeEventListener() {} }) },
  });
}

beforeEach(() => useViewport(false));

afterEach(() => {
  if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
  else Reflect.deleteProperty(globalThis, "window");
});

/** The diff style each mounted file is given. */
function fileStyles(panel: ReviewDiffPanel): string[] {
  const directive = collectTemplateValues(panel.render()).find(isRepeatDirectiveResult);
  if (!directive) throw new Error("Expected virtual review items");
  const [mountedItems, , renderItem] = directive.values;
  return [...templateToString(mountedItems.map(renderItem)).matchAll(/\.diffStyle=(\w+)/g)].map((match) => match[1]!);
}

describe("ReviewDiffPanel", () => {
  test("keeps virtual layout subscribed when the code review store is replaced", () => {
    const store = new DiffStore();
    store.patchData = Loadable.idle<DiffPatchData>().asLoaded(loadedPatch());
    const panel = new ReviewDiffPanel();
    panel.store = store;
    panel.reviewStore = new CodeReviewStore();
    let updates = 0;
    panel.requestUpdate = () => { updates += 1; };
    const comments = Reflect.get(panel, "_inlineReview");
    if (!(comments instanceof InlineReviewController)) throw new Error("Expected inline review controller");
    const fileId = panel.itemIdForPath("src/example.ts");
    if (!fileId) throw new Error("Expected file ID");

    comments.file(fileId).openComposer({ side: "new", startLine: 1, endLine: 1 });

    expect(updates).toBeGreaterThan(0);
    store.dispose();
  });

  test("offers floating review submission only when comments exist and the session is idle", () => {
    const store = new DiffStore();
    store.patchData = Loadable.idle<DiffPatchData>().asLoaded(loadedPatch());
    const reviewStore = new CodeReviewStore();
    const panel = new ReviewDiffPanel();
    panel.store = store;
    panel.reviewStore = reviewStore;
    panel.sessionId = "session-1";

    expect(templateToString(panel.render())).not.toContain("Submit review");

    reviewStore.review = {
      id: "review-1",
      projectId: 7,
      taskId: 11,
      revision: 1,
      annotations: [],
      createdAt: "2026-08-30T10:00:00.000Z",
      updatedAt: "2026-08-30T10:00:00.000Z",
    };
    expect(templateToString(panel.render())).not.toContain("Submit review");

    reviewStore.review = {
      ...reviewStore.review,
      annotations: [{
        id: "annotation-1",
        anchor: {
          path: "src/example.ts", oldPath: null, side: "new", startLine: 1,
          lines: [{ kind: "addition", text: "new" }], fileFingerprint: null,
          filePatch: "diff --git a/src/example.ts b/src/example.ts\n",
          baseRevision: null, headRevision: null,
        },
        entries: [{ id: "entry-1", author: "You", body: "Fix this", createdAt: "now" }],
      }],
      createdAt: "2026-08-30T10:00:00.000Z",
      updatedAt: "2026-08-30T10:00:00.000Z",
    };
    expect(templateToString(panel.render())).toContain("Submit review");
    expect(templateToString(panel.render())).toContain("aria-disabled=false");
    store.dispose();
  });

  test("refreshes a loaded patch when returning to the Changes tab", () => {
    const store = new DiffStore();
    store.patchData = Loadable.idle<DiffPatchData>().asLoaded(loadedPatch());
    let fetchCount = 0;
    store.fetchPatchDiff = async () => { fetchCount += 1; };
    const panel = new ReviewDiffPanel();
    panel.store = store;
    panel.visible = true;

    panel.willUpdate(new Map([["visible", false]]));

    expect(fetchCount).toBe(1);
    store.dispose();
  });

  test("restores reviewed collapse state after switching projects", () => {
    localStorage.clear();
    const store = new DiffStore();
    store.refresh = async () => {};
    try {
      store.setScope("s7", null, 7);
      store.patchData = Loadable.idle<DiffPatchData>().asLoaded(loadedPatch());
      const panel = new ReviewDiffPanel();
      panel.store = store;
      const itemId = panel.itemIdForPath("src/example.ts")!;
      panel.setItemCollapsed(itemId, true);

      store.setScope("s8", null, 8);
      store.patchData = Loadable.idle<DiffPatchData>().asLoaded({
        ...loadedPatch(),
        cacheKeyPrefix: "project-8-v1",
      });
      panel.willUpdate(new Map());
      expect(panel.isItemCollapsed(itemId)).toBe(false);

      store.setScope("s7", null, 7);
      store.patchData = Loadable.idle<DiffPatchData>().asLoaded(loadedPatch());
      panel.willUpdate(new Map());
      expect(panel.isItemCollapsed(itemId)).toBe(true);
    } finally {
      localStorage.clear();
      store.dispose();
    }
  });

  test("mounts only the initial viewport and overscan file wrappers for a many-file review", () => {
    const store = new DiffStore();
    store.patchData = Loadable.idle<DiffPatchData>().asLoaded(loadedPatch(manyFilePatch(100)));
    const panel = new ReviewDiffPanel();
    panel.store = store;

    const renderedPanel = panel.render();
    const directive = collectTemplateValues(renderedPanel).find(isRepeatDirectiveResult);
    if (!directive) throw new Error("Expected virtual review items");
    const [mountedItems, , renderItem] = directive.values;
    const output = templateToString(mountedItems.map(renderItem));

    expect(mountedItems.length).toBeGreaterThan(0);
    expect(mountedItems.length).toBeLessThan(20);
    expect(templateToString(renderedPanel)).toContain("position:relative;height:");
    expect(output).toContain("position:absolute;top:");
    expect(output).toContain("src/file-0.ts");
    expect(output).not.toContain("data-file-path=src/file-99.ts");
    store.dispose();
  });

  test("shows every file in the chosen diff style beside its toggle, switching them all when the choice changes", async () => {
    const store = new DiffStore();
    store.patchData = Loadable.idle<DiffPatchData>().asLoaded(loadedPatch(manyFilePatch(3)));
    const setting = diffStyleSetting();
    const panel = new ReviewDiffPanel();
    panel.store = store;
    panel.diffStyle = setting;

    expect(templateToString(panel.render())).toContain("<diff-style-toggle");
    expect(fileStyles(panel)).toEqual(["unified", "unified", "unified"]);

    await setting.set("split");

    expect(fileStyles(panel)).toEqual(["split", "split", "split"]);
    store.dispose();
  });

  test("shows unified in the phone layout, without the toggle or changing the choice", async () => {
    const store = new DiffStore();
    store.patchData = Loadable.idle<DiffPatchData>().asLoaded(loadedPatch(manyFilePatch(2)));
    const setting = diffStyleSetting();
    await setting.set("split");
    useViewport(true);
    const panel = new ReviewDiffPanel();
    panel.store = store;
    panel.diffStyle = setting;

    expect(fileStyles(panel)).toEqual(["unified", "unified"]);
    expect(templateToString(panel.render())).not.toContain("<diff-style-toggle");
    expect(setting.value).toBe("split");
    store.dispose();
  });

  test("renders loading, empty, parse-error, and request-error outcomes", () => {
    const store = new DiffStore();
    const panel = new ReviewDiffPanel();

    store.patchData = Loadable.idle<DiffPatchData>().asLoading();
    panel.store = store;
    expect(templateToString(panel.render())).toContain("Loading Reins diff");

    store.patchData = store.patchData.asLoaded(loadedPatch(""));
    panel.store = null;
    panel.store = store;
    expect(templateToString(panel.render())).toContain("No changes yet");

    store.patchData = store.patchData.asLoaded(loadedPatch("diff --git a/a.ts b/a.ts\n@@ invalid\n+x"));
    panel.store = null;
    panel.store = store;
    expect(templateToString(panel.render())).toContain("Unable to parse patch");

    store.patchData = store.patchData.asError("network failed");
    expect(templateToString(panel.render())).toContain("Error: network failed");
    store.dispose();
  });

  test("waits for an in-flight patch refresh before file-tree navigation scrolls", () => {
    const frameDescriptor = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
    const frames: FrameRequestCallback[] = [];
    Object.defineProperty(globalThis, "requestAnimationFrame", {
      configurable: true,
      value: (callback: FrameRequestCallback) => {
        frames.push(callback);
        return frames.length;
      },
    });

    const store = new DiffStore();
    try {
      store.patchData = Loadable.idle<DiffPatchData>().asLoaded(loadedPatch()).asLoading();
      const panel = new ReviewDiffPanel();
      panel.store = store;
      let scrollCount = 0;
      panel.scrollTo = () => { scrollCount += 1; };
      const querySelector: typeof panel.querySelector = (selector: string) => (
        selector === "[data-review-scroll]" ? panel : null
      );
      panel.querySelector = querySelector;

      panel.scrollToFile("src/example.ts");
      expect(scrollCount).toBe(0);

      store.patchData = store.patchData.asLoaded(loadedPatch());
      panel.willUpdate(new Map());
      panel.updated();
      frames.shift()?.(0);

      expect(scrollCount).toBe(1);
    } finally {
      store.dispose();
      if (frameDescriptor) Object.defineProperty(globalThis, "requestAnimationFrame", frameDescriptor);
      else Reflect.deleteProperty(globalThis, "requestAnimationFrame");
    }
  });

  test("navigates to an initially unmounted file from virtual layout geometry", () => {
    const store = new DiffStore();
    store.patchData = Loadable.idle<DiffPatchData>().asLoaded(loadedPatch(manyFilePatch(100)));
    const panel = new ReviewDiffPanel();
    panel.store = store;
    let targetTop: number | undefined;
    panel.scrollTo = (options?: ScrollToOptions | number) => {
      if (typeof options !== "number") targetTop = options?.top;
    };
    const querySelector: typeof panel.querySelector = (selector: string) => (
      selector === "[data-review-scroll]" ? panel : null
    );
    panel.querySelector = querySelector;

    panel.scrollToFile("src/file-99.ts");

    expect(targetTop).toBeGreaterThan(0);
    store.dispose();
  });

  test("scrolls to the file it is told to reveal, each time it is told", () => {
    const store = new DiffStore();
    store.patchData = Loadable.idle<DiffPatchData>().asLoaded(loadedPatch(manyFilePatch(100)));
    const panel = new ReviewDiffPanel();
    panel.store = store;
    const tops: Array<number | undefined> = [];
    panel.scrollTo = (options?: ScrollToOptions | number) => {
      if (typeof options !== "number") tops.push(options?.top);
    };
    const querySelector: typeof panel.querySelector = (selector: string) => (
      selector === "[data-review-scroll]" ? panel : null
    );
    panel.querySelector = querySelector;
    const reveal = (path: string) => {
      panel.reveal = { path };
      Reflect.get(panel, "willUpdate").call(panel, new Map([["reveal", null]]));
    };

    reveal("src/file-99.ts");
    panel.scrollTop = tops.at(-1) ?? 0;
    panel.scrollTop = 0;
    reveal("src/file-99.ts");

    expect(tops).toHaveLength(2);
    expect(tops[0]).toBeGreaterThan(0);
    store.dispose();
  });

  test("expands a collapsed target before file-tree navigation scrolls to it", () => {
    localStorage.clear();
    const store = new DiffStore();
    store.setScope("s7", null, 7);
    store.patchData = Loadable.idle<DiffPatchData>().asLoaded(loadedPatch());
    const panel = new ReviewDiffPanel();
    panel.store = store;
    const itemId = panel.itemIdForPath("src/example.ts")!;
    panel.setItemCollapsed(itemId, true);
    let scrollCount = 0;
    panel.scrollTo = () => { scrollCount += 1; };
    const querySelector: typeof panel.querySelector = (selector: string) => (
      selector === "[data-review-scroll]" ? panel : null
    );
    panel.querySelector = querySelector;

    panel.scrollToFile("src/example.ts");

    expect(panel.isItemCollapsed(itemId)).toBe(false);
    expect(scrollCount).toBe(1);
    localStorage.clear();
    store.dispose();
  });

  test("returns to the file header when collapsing from inside its body", () => {
    localStorage.clear();
    const store = new DiffStore();
    store.setScope("s7", null, 7);
    store.patchData = Loadable.idle<DiffPatchData>().asLoaded(loadedPatch(manyFilePatch(5)));
    const panel = new ReviewDiffPanel();
    panel.store = store;
    Object.defineProperty(panel, "clientHeight", { configurable: true, value: 100 });
    panel.scrollTo = (options?: ScrollToOptions | number) => {
      if (typeof options === "object" && options.top != null) panel.scrollTop = Number(options.top);
    };
    const querySelector: typeof panel.querySelector = (selector: string) => (
      selector === "[data-review-scroll]" ? panel : null
    );
    panel.querySelector = querySelector;
    const itemId = panel.itemIdForPath("src/file-2.ts")!;

    panel.scrollToFile("src/file-2.ts");
    const headerTop = panel.scrollTop;
    panel.scrollTop += 20;

    panel.setItemCollapsed(itemId, true);

    expect(panel.scrollTop).toBe(headerTop);
    localStorage.clear();
    store.dispose();
  });

  test("reports active review identity and file path as the virtual viewport changes", () => {
    const store = new DiffStore();
    store.patchData = Loadable.idle<DiffPatchData>().asLoaded(loadedPatch(manyFilePatch(3)));
    const panel = new ReviewDiffPanel();
    panel.store = store;
    Object.defineProperty(panel, "clientHeight", { configurable: true, value: 100 });
    const querySelector: typeof panel.querySelector = (selector: string) => (
      selector === "[data-review-scroll]" ? panel : null
    );
    panel.querySelector = querySelector;
    const activeItems: unknown[] = [];
    const activeFiles: unknown[] = [];
    panel.addEventListener("active-item-change", (event) => {
      if (event instanceof CustomEvent) activeItems.push(event.detail);
    });
    panel.addEventListener("active-file-change", (event) => {
      if (event instanceof CustomEvent) activeFiles.push(event.detail);
    });

    panel.updated();
    panel.scrollTop = 150;
    panel.dispatchEvent(new Event("scroll"));

    expect(activeItems).toEqual([
      panel.itemIdForPath("src/file-0.ts"),
      panel.itemIdForPath("src/file-1.ts"),
    ]);
    expect(activeFiles).toEqual(["src/file-0.ts", "src/file-1.ts"]);
    store.dispose();
  });
});
