import { describe, expect, test } from "bun:test";
import { audience, currentPresences, inUse, lastInput, PRESENCE_TTL_MS, presenceExpiry } from "../../notifications/audience.js";
import type { BrowserPresence, PresenceLevel } from "../../state.js";

const page = (level: PresenceLevel, deviceId: string | null = null, lastInputAt = 0, reportedAt = 0): BrowserPresence => ({ deviceId, level, url: "/", lastInputAt, reportedAt });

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

describe("reports expire", () => {
  test("a report PRESENCE_TTL_MS old counts as away, with its last input kept", () => {
    const now = 100_000;
    const fresh = page("using", null, 50_000, now - PRESENCE_TTL_MS + 1);
    const stale = page("here", "mac", 60_000, now - PRESENCE_TTL_MS);
    expect(currentPresences([fresh, stale], now)).toEqual([fresh, { ...stale, level: "away" }]);
    expect(lastInput(currentPresences([stale], now))).toBe(60_000);
  });

  test("the next expiry is when the first fresh report of a user there goes stale", () => {
    const now = 100_000;
    expect(presenceExpiry([page("away", null, 0, now), page("here", "mac", 0, now - 5_000), page("using", null, 0, now - 2_000)], now)).toBe(now - 5_000 + PRESENCE_TTL_MS);
    expect(presenceExpiry([page("away", null, 0, now), page("using", null, 0, now - PRESENCE_TTL_MS)], now)).toBeNull();
    expect(presenceExpiry([], now)).toBeNull();
  });
});
