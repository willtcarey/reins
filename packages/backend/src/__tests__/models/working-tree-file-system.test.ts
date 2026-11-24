import { describe, expect, test } from "bun:test";
import type { ReadFile } from "../../models/file-system.js";
import { WorkingTreeFileSystem } from "../../models/working-tree-file-system.js";

/** A checkout of one file, `bytes`, that records each read the node is asked for. */
function checkoutOf(bytes: Uint8Array) {
  const reads: { offset?: number; maxBytes?: number }[] = [];
  const read: ReadFile = async (_path, range = {}) => {
    reads.push(range);
    const start = range.offset ?? 0;
    const end = range.maxBytes === undefined ? bytes.length : start + range.maxBytes;
    return { size: bytes.length, body: new Response(bytes.slice(start, end)).body! };
  };
  return { fileSystem: new WorkingTreeFileSystem("/checkout", read), reads };
}

describe("WorkingTreeFileSystem", () => {
  test("reads only the bytes of a range from the node", async () => {
    const bytes = new Uint8Array(100_000).map((_, i) => i % 251);
    const { fileSystem, reads } = checkoutOf(bytes);

    const file = await fileSystem.openFile("clip.mp4");
    reads.length = 0;
    const body = new Uint8Array(await new Response(file.openRange!(50_000, 50_009)).arrayBuffer());

    expect(reads).toEqual([{ offset: 50_000, maxBytes: 10 }]);
    expect(body).toEqual(bytes.slice(50_000, 50_010));
  });
});
