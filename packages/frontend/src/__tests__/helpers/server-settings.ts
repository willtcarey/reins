import { isDiffStyle } from "../../models/changes/diff-style.js";
import { ServerSetting, type SettingsEndpoint } from "../../models/server-setting.js";

/** Stands for the server's settings: what one page puts, a later page lists. */
export function memorySettings(initial: Record<string, unknown> = {}) {
  const stored = new Map(Object.entries(initial));
  const puts: Array<[string, unknown]> = [];
  const endpoint: SettingsEndpoint = {
    list: async (keys) => keys.filter((key) => stored.has(key)).map((key) => ({ key, value: stored.get(key) })),
    put: async (key, value) => {
      puts.push([key, value]);
      stored.set(key, value);
    },
    delete: async (key) => {
      stored.delete(key);
    },
  };
  return { endpoint, puts };
}

/** The app's `diff_style` setting, over `settings` (a server of its own unless given). */
export function diffStyleSetting(settings: SettingsEndpoint = memorySettings().endpoint) {
  return new ServerSetting({ key: "diff_style", fallback: "unified", is: isDiffStyle, settings });
}
