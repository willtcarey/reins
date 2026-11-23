import { afterEach, describe, expect, test } from "bun:test";
import { FileViewerMarkdown } from "../../../components/file-viewer/file-viewer-markdown.js";

async function preview(content: string): Promise<FileViewerMarkdown> {
  const viewer = new FileViewerMarkdown();
  viewer.content = content;
  document.body.append(viewer);
  await new Promise((resolve) => setTimeout(resolve, 0));
  return viewer;
}

/** Copies what is selected, as the browser does, and gives what the clipboard got (nothing: the browser's own copy). */
function copy(target: Element): { html: string; text: string } | null {
  const clipboardData = new DataTransfer();
  const event = new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData });
  target.dispatchEvent(event);
  if (!event.defaultPrevented) return null;
  return { html: clipboardData.getData("text/html"), text: clipboardData.getData("text/plain") };
}

function select(start: Node, startOffset: number, end: Node, endOffset: number) {
  const range = document.createRange();
  range.setStart(start, startOffset);
  range.setEnd(end, endOffset);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
}

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
});

test("previews a file's Markdown as text from outside: its raw HTML and unsafe links are left out", async () => {
  const viewer = await preview("# README\n\n<img src=x onerror=\"alert(1)\"> [run](javascript:alert(1))");

  expect(viewer.querySelector(".prose h1")?.textContent).toBe("README");
  expect(viewer.querySelectorAll("img, a")).toHaveLength(0);
  expect(viewer.textContent).toContain("run");
});

describe("copy", () => {
  const DRAFT = "Hi **Sam**,\n\n- one [link](https://example.com)\n- two\n\nThanks";

  test("copies a part of a paragraph with its formatting and without the app's theme", async () => {
    const viewer = await preview(DRAFT);
    const bold = viewer.querySelector("strong")!;
    select(viewer.querySelector("p")!.firstChild!, 0, bold.firstChild!, 2);

    expect(copy(bold)).toEqual({ html: "<p>Hi <strong>Sa</strong></p>", text: "Hi Sa" });
  });

  test("copies list items inside their list, with links kept", async () => {
    const viewer = await preview(DRAFT);
    const items = viewer.querySelectorAll("li");
    select(items[0].firstChild!, 0, items[1].firstChild!, 3);

    expect(copy(items[0])?.html).toBe("<ul><li>one <a href=\"https://example.com\">link</a></li>\n<li>two</li></ul>");
  });

  test("leaves a selection that is not all in the preview to the browser", async () => {
    const viewer = await preview(DRAFT);
    const outside = document.createElement("p");
    outside.textContent = "outside";
    document.body.prepend(outside);
    select(outside.firstChild!, 0, viewer.querySelector("p")!.firstChild!, 2);

    expect(copy(viewer.querySelector("p")!)).toBeNull();
  });
});
