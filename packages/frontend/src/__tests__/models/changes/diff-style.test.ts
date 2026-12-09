import { describe, expect, test } from "bun:test";
import { shownDiffStyle } from "../../../models/changes/diff-style.js";

describe("shownDiffStyle", () => {
  test("shows the choice, but unified in the phone layout", () => {
    expect(shownDiffStyle("split", false)).toBe("split");
    expect(shownDiffStyle("unified", false)).toBe("unified");
    expect(shownDiffStyle("split", true)).toBe("unified");
  });
});
