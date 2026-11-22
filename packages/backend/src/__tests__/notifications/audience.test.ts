import { describe, expect, test } from "bun:test";
import { audience, inUse, lastInput } from "../../notifications/audience.js";
import type { BrowserPresence, PresenceLevel } from "../../state.js";

const page = (level: PresenceLevel, deviceId: string | null = null, lastInputAt = 0): BrowserPresence => ({ deviceId, level, url: "/", lastInputAt });

describe("the in-use rule", () => {
  test("Reins is in use only while a page is used", () => {
    expect(inUse([page("here", "mac"), page("away")])).toBe(false);
    expect(inUse([page("away"), page("using")])).toBe(true);
    expect(inUse([])).toBe(false);
  });

  test("with nobody there, every device may have it now", () => {
    expect(audience([], "phone")).toBe("now");
    expect(audience([page("away", "mac"), page("away")], "phone")).toBe("now");
  });

  test("the user's last input is the latest any page reports", () => {
    expect(lastInput([page("away", "mac", 2_000), page("using", null, 5_000), page("here", "pc", 3_000)])).toBe(5_000);
    expect(lastInput([])).toBeNull();
  });

  test("while the user is at a computer, only its device may; the others wait", () => {
    const atMac = [page("here", "mac"), page("away", "phone")];
    expect(audience(atMac, "mac")).toBe("now");
    expect(audience(atMac, "phone")).toBe("later");
    // A browser with no device of its own in use: everyone waits.
    expect(audience([page("using")], "phone")).toBe("later");
  });
});
