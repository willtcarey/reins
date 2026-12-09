import { describe, expect, test } from "bun:test";
import { diffStyleSetting as diffStyle, memorySettings as server } from "../helpers/server-settings.js";
import { ServerSetting, loadServerSettings } from "../../models/server-setting.js";

function decisionModel(settings = server().endpoint) {
  return new ServerSetting({ key: "decision_model", fallback: null, is: (value): value is string => typeof value === "string", settings });
}

describe("ServerSetting", () => {
  test("keeps a value it sets across a reload", async () => {
    const { endpoint, puts } = server();
    const page = diffStyle(endpoint);
    let notified = 0;
    page.subscribe(() => { notified += 1; });

    await page.set("split");

    expect(page.value).toBe("split");
    expect(notified).toBe(1);
    expect(puts).toEqual([["diff_style", "split"]]);

    const reloaded = diffStyle(endpoint);
    await reloaded.load();
    expect(reloaded.value).toBe("split");
  });

  test("shows a value at once, and puts the previous one back when it cannot be stored", async () => {
    const setting = diffStyle({ ...server().endpoint, put: async () => { throw new Error("offline"); } });
    const seen: string[] = [];
    setting.subscribe(() => seen.push(setting.value));

    await expect(setting.set("split")).rejects.toThrow("offline");

    expect(seen).toEqual(["split", "unified"]);
    expect(setting.value).toBe("unified");
  });

  test("neither stores nor notifies a value it already has", async () => {
    const { endpoint, puts } = server({ diff_style: "split" });
    const setting = diffStyle(endpoint);
    await setting.load();
    let notified = 0;
    setting.subscribe(() => { notified += 1; });

    await setting.set("split");

    expect(puts).toEqual([]);
    expect(notified).toBe(0);
  });

  test("is its fallback until it loads, and when the server has none, or one of another shape", async () => {
    const { endpoint } = server({ diff_style: "split" });
    const setting = diffStyle(endpoint);
    expect(setting.value).toBe("unified");
    await setting.load();
    expect(setting.value).toBe("split");

    await endpoint.delete("diff_style");
    await setting.load();
    expect(setting.value).toBe("unified");

    await setting.set("split");
    await endpoint.put("diff_style", "side-by-side");
    await setting.load();
    expect(setting.value).toBe("unified");
  });

  test("clears the stored value, back to a fallback of none, and puts the value back when it cannot be cleared", async () => {
    const { endpoint } = server({ decision_model: "fast" });
    const setting = decisionModel(endpoint);
    await setting.load();
    expect(setting.value).toBe("fast");

    await setting.clear();

    expect(setting.value).toBeNull();
    expect(await endpoint.list(["decision_model"])).toEqual([]);

    await setting.set("smart");
    const failing = { ...endpoint, delete: async () => { throw new Error("offline"); } };
    const offline = decisionModel(failing);
    await offline.load();
    await expect(offline.clear()).rejects.toThrow("offline");
    expect(offline.value).toBe("smart");
  });

  test("loads several settings with one request", async () => {
    const { endpoint } = server({ diff_style: "split", decision_model: "fast" });
    const lists: string[][] = [];
    const counted = { ...endpoint, list: (keys: readonly string[]) => { lists.push([...keys]); return endpoint.list(keys); } };
    const style = diffStyle(counted);
    const model = decisionModel(counted);

    await loadServerSettings([style, model]);

    expect(lists).toEqual([["diff_style", "decision_model"]]);
    expect([style.value, model.value]).toEqual(["split", "fast"]);
  });
});
