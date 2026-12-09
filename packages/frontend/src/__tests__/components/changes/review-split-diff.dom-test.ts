import { describe, expect, test } from "bun:test";
import { processFile } from "@pierre/diffs";
import { preloadFileDiff } from "@pierre/diffs/ssr";
import { reviewDiffOptions } from "../../../components/changes/review-file-diff-renderer.js";

/** One side of a split row: a line as `<type> <number> <text>`, a filler, a hunk separator or a no-newline marker. */
type Cell = string;

async function renderSplit(patch: string): Promise<HTMLElement> {
  const fileDiff = processFile(patch);
  if (!fileDiff) throw new Error("Expected a parsed diff");
  const { prerenderedHTML } = await preloadFileDiff({ fileDiff, options: reviewDiffOptions("split") });
  const host = document.createElement("div");
  host.innerHTML = prerenderedHTML;
  return host;
}

async function splitRows(patch: string): Promise<Array<[Cell, Cell]>> {
  const host = await renderSplit(patch);
  expect(host.querySelector("pre[data-diff]")?.getAttribute("data-diff-type")).toBe("split");
  const old = sideCells(host.querySelector("code[data-deletions]"));
  const next = sideCells(host.querySelector("code[data-additions]"));
  // The sides are rows of one grid: they stay aligned only while they have the same number of rows.
  expect(old.length).toBe(next.length);
  return old.map((cell, index) => [cell, next[index] ?? ""]);
}

function sideCells(code: Element | null): Cell[] {
  const content = code?.querySelector("[data-content]");
  if (!content) return [];
  return [...content.children].flatMap((row): Cell[] => {
    if (row.hasAttribute("data-content-buffer")) {
      return Array.from({ length: Number(row.getAttribute("data-buffer-size")) }, () => "");
    }
    if (row.hasAttribute("data-separator")) return ["@@"];
    if (row.hasAttribute("data-no-newline")) return ["\\ no newline"];
    const type = row.getAttribute("data-line-type")?.replace("change-", "");
    return [`${type} ${row.getAttribute("data-line")} ${row.textContent}`];
  });
}

describe("split review diff rows", () => {
  test("puts context lines side by side, with each side's own line numbers", async () => {
    expect(await splitRows(`diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -3,3 +5,3 @@
 one
 two
 three
`)).toEqual([
      ["@@", "@@"],
      ["context 3 one", "context 5 one"],
      ["context 4 two", "context 6 two"],
      ["context 5 three", "context 7 three"],
    ]);
  });

  test("shows a block of removals beside filler rows", async () => {
    expect(await splitRows(`diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -1,4 +1,2 @@
 keep
-gone one
-gone two
 end
`)).toEqual([
      ["context 1 keep", "context 1 keep"],
      ["deletion 2 gone one", ""],
      ["deletion 3 gone two", ""],
      ["context 4 end", "context 2 end"],
    ]);
  });

  test("shows an added or deleted file as its lines alone, in one column", async () => {
    const added = await renderSplit(`diff --git a/new.txt b/new.txt
new file mode 100644
--- /dev/null
+++ b/new.txt
@@ -0,0 +1,2 @@
+first
+second
`);
    expect(added.querySelector("pre[data-diff]")?.getAttribute("data-diff-type")).toBe("single");
    expect(sideCells(added.querySelector("code"))).toEqual(["addition 1 first", "addition 2 second"]);

    const deleted = await renderSplit(`diff --git a/old.txt b/old.txt
deleted file mode 100644
--- a/old.txt
+++ /dev/null
@@ -1,2 +0,0 @@
-first
-second
`);
    expect(deleted.querySelector("pre[data-diff]")?.getAttribute("data-diff-type")).toBe("single");
    expect(sideCells(deleted.querySelector("code"))).toEqual(["deletion 1 first", "deletion 2 second"]);
  });

  test("shows a block of additions beside filler rows", async () => {
    expect(await splitRows(`diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -1,2 +1,3 @@
 keep
+added
 end
`)).toEqual([
      ["context 1 keep", "context 1 keep"],
      ["", "addition 2 added"],
      ["context 2 end", "context 3 end"],
    ]);
  });

  test("pairs an uneven change block row by row and fills the shorter side", async () => {
    expect(await splitRows(`diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -1,4 +1,5 @@
 keep
-old one
-old two
+new one
+new two
+new three
 end
`)).toEqual([
      ["context 1 keep", "context 1 keep"],
      ["deletion 2 old one", "addition 2 new one"],
      ["deletion 3 old two", "addition 3 new two"],
      ["", "addition 4 new three"],
      ["context 4 end", "context 5 end"],
    ]);
  });

  test("keeps the rows of several hunks aligned, each after its separator", async () => {
    expect(await splitRows(`diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -2,2 +2,2 @@
 two
-three
+THREE
@@ -20,3 +20,2 @@
 twenty
-twenty-one
-twenty-two
+21
`)).toEqual([
      ["@@", "@@"],
      ["context 2 two", "context 2 two"],
      ["deletion 3 three", "addition 3 THREE"],
      ["@@", "@@"],
      ["context 20 twenty", "context 20 twenty"],
      ["deletion 21 twenty-one", "addition 21 21"],
      ["deletion 22 twenty-two", ""],
    ]);
  });

  test("marks a missing final newline on the side that lacks it, beside a filler row", async () => {
    expect(await splitRows(`diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -1,2 +1,2 @@
 keep
-old
\\ No newline at end of file
+new
`)).toEqual([
      ["context 1 keep", "context 1 keep"],
      ["deletion 2 old", "addition 2 new"],
      ["\\ no newline", ""],
    ]);
    expect(await splitRows(`diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -1,2 +1,2 @@
 keep
-old
+new
\\ No newline at end of file
`)).toEqual([
      ["context 1 keep", "context 1 keep"],
      ["deletion 2 old", "addition 2 new"],
      ["", "\\ no newline"],
    ]);
    expect(await splitRows(`diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -1,2 +1,2 @@
 keep
-old
\\ No newline at end of file
+new
\\ No newline at end of file
`)).toEqual([
      ["context 1 keep", "context 1 keep"],
      ["deletion 2 old", "addition 2 new"],
      ["\\ no newline", "\\ no newline"],
    ]);
  });
});
