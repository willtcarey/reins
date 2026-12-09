import { describe, test, expect } from "bun:test";
import { getDb } from "../app-globals.js";
import { useTestDb } from "./helpers/test-db.js";
import {
  getSetting,
  setSetting,
  deleteSetting,
  listSettings,
  isValidSettingsKey,
  validateSettingValue,
} from "../settings-store.js";

describe("settings-store", () => {
  useTestDb();

  describe("keys", () => {
    test("accepts current static settings keys and rejects the retired renderer preference", () => {
      expect(isValidSettingsKey("default_model")).toBe(true);
      expect(isValidSettingsKey("utility_model")).toBe(true);
      expect(isValidSettingsKey("diff_renderer")).toBe(false);
    });

    test("rejects legacy auth keys", () => {
      expect(isValidSettingsKey("api_key_anthropic")).toBe(false);
      expect(isValidSettingsKey("oauth_anthropic")).toBe(false);
    });
  });

  describe("getSetting", () => {
    test("returns null for missing key", () => {
      expect(getSetting("default_model")).toBeNull();
    });

    test("throws when a stored setting no longer matches its schema", () => {
      getDb()
        .query("INSERT INTO settings (key, value) VALUES (?, ?)")
        .run("default_model", JSON.stringify({ provider: "anthropic" }));

      expect(() => getSetting("default_model")).toThrow(/Stored value for setting "default_model" is invalid/);
    });
  });

  describe("setSetting", () => {
    test("round-trips a model setting with getSetting", () => {
      const model = { provider: "openai", modelId: "gpt-5", runtimeType: "pi", thinkingLevel: "minimal" } as const;
      setSetting("default_model", model);
      expect(getSetting("default_model")).toEqual(model);
    });

    test("round-trips the sidebar's section order and hidden sections, and refuses another shape", () => {
      setSetting("sidebar_sections", { order: ["projects", "attention"], hidden: ["recent"] });
      expect(getSetting("sidebar_sections")).toEqual({ order: ["projects", "attention"], hidden: ["recent"] });
      expect(() => validateSettingValue("sidebar_sections", { order: "projects" })).toThrow();
    });

    test("round-trips the Changes diff style, and refuses another style", () => {
      setSetting("diff_style", "split");
      expect(getSetting("diff_style")).toBe("split");
      expect(() => validateSettingValue("diff_style", "side-by-side")).toThrow();
    });

    test("upserts on second call", () => {
      setSetting("default_model", { provider: "a", modelId: "b", runtimeType: "pi", thinkingLevel: "minimal" });
      setSetting("default_model", { provider: "x", modelId: "y", runtimeType: "pi", thinkingLevel: "high" });
      expect(getSetting("default_model")).toEqual({
        provider: "x",
        modelId: "y",
        runtimeType: "pi",
        thinkingLevel: "high",
      });
    });

    test("rejects invalid data", () => {
      expect(() => validateSettingValue("default_model", "not-an-object")).toThrow(/Invalid value/);
      expect(() => validateSettingValue("default_model", { provider: "a" })).toThrow(/Invalid value/);
      expect(() => validateSettingValue("default_model", { provider: 123, modelId: "b", runtimeType: "pi", thinkingLevel: "medium" })).toThrow(/Invalid value/);
      expect(() => validateSettingValue("default_model", { provider: "a", modelId: "b", thinkingLevel: "off" })).toThrow(/Invalid value/);
    });
  });

  describe("deleteSetting", () => {
    test("get returns null after delete", () => {
      setSetting("default_model", { provider: "a", modelId: "b", runtimeType: "pi", thinkingLevel: "minimal" });
      deleteSetting("default_model");
      expect(getSetting("default_model")).toBeNull();
    });
  });

  describe("listSettings", () => {
    test("ignores persisted data for retired settings", () => {
      getDb().query("INSERT INTO settings (key, value) VALUES (?, ?)")
        .run("diff_renderer", JSON.stringify("classic"));

      expect(listSettings()).toEqual([]);
    });

    test("returns stored settings", () => {
      const defaultModel = { provider: "anthropic", modelId: "claude-4", runtimeType: "pi", thinkingLevel: "high" } as const;
      const utilityModel = { provider: "anthropic", modelId: "claude-haiku-4-5", runtimeType: "pi", thinkingLevel: "minimal" } as const;
      setSetting("default_model", defaultModel);
      setSetting("utility_model", utilityModel);

      expect(listSettings()).toEqual([
        {
          key: "default_model",
          value: defaultModel,
        },
        {
          key: "utility_model",
          value: utilityModel,
        },
      ]);
    });

    test("returns a filtered subset for the requested keys", () => {
      const defaultModel = { provider: "anthropic", modelId: "claude-4", runtimeType: "pi", thinkingLevel: "high" } as const;
      const utilityModel = { provider: "anthropic", modelId: "claude-haiku-4-5", runtimeType: "pi", thinkingLevel: "minimal" } as const;
      setSetting("default_model", defaultModel);
      setSetting("utility_model", utilityModel);

      expect(listSettings(["utility_model", "default_model"])).toEqual([
        {
          key: "default_model",
          value: defaultModel,
        },
        {
          key: "utility_model",
          value: utilityModel,
        },
      ]);
    });

    test("returns an empty array when filtering by no valid keys", () => {
      setSetting("default_model", { provider: "anthropic", modelId: "claude-4", runtimeType: "pi", thinkingLevel: "high" });

      expect(listSettings([])).toEqual([]);
    });
  });
});
