import { describe, expect, test } from "bun:test";
import { byteRange } from "../byte-range.js";

describe("byteRange", () => {
  test("a closed range, an open-ended one and a suffix name the bytes they ask for", () => {
    expect(byteRange("bytes=0-1", 100)).toEqual({ start: 0, end: 1 });
    expect(byteRange("bytes=10-", 100)).toEqual({ start: 10, end: 99 });
    expect(byteRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
  });

  test("an end beyond the file, or a suffix longer than it, stops at its last byte", () => {
    expect(byteRange("bytes=50-1000", 100)).toEqual({ start: 50, end: 99 });
    expect(byteRange("bytes=-1000", 100)).toEqual({ start: 0, end: 99 });
  });

  test("a range starting at or after the end of the file, or an empty suffix, cannot be satisfied", () => {
    expect(byteRange("bytes=100-", 100)).toBe("unsatisfiable");
    expect(byteRange("bytes=100-200", 100)).toBe("unsatisfiable");
    expect(byteRange("bytes=-0", 100)).toBe("unsatisfiable");
    expect(byteRange("bytes=-5", 0)).toBe("unsatisfiable");
  });

  test("no header, a malformed one, another unit or several ranges ask for the whole file", () => {
    for (const header of [null, "", "bytes=", "bytes=-", "bytes=abc-", "bytes=5-2", "bytes=1.5-2", "items=0-1", "bytes=0-1,4-5", " bytes=0-1x"]) {
      expect(byteRange(header, 100)).toBeNull();
    }
  });
});
