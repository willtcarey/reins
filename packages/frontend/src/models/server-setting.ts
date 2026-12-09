import type { SettingValue, SettingsKey } from "@backend/settings-store.js";
import { api } from "./api.js";

/** The server's settings (`/api/settings`), as `api.settings` reaches them. */
export interface SettingsEndpoint {
  list(keys: readonly string[]): Promise<ReadonlyArray<SettingEntryLike>>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

interface SettingEntryLike {
  readonly key: string;
  readonly value: unknown;
}

/**
 * One of the server's settings as a value the page reads and subscribes to: the same on each device and
 * after a reload. `load()` reads it; `set()` and `clear()` show the new value at once and store it, and put
 * the previous one back when they cannot. `Fallback` is the value while none is stored: a value of the
 * setting, or null for "none".
 */
export class ServerSetting<K extends SettingsKey, Fallback extends SettingValue<K> | null = SettingValue<K>> {
  readonly key: K;
  readonly settings: SettingsEndpoint;
  private current: SettingValue<K> | Fallback;
  private readonly fallback: Fallback;
  private readonly is: (value: unknown) => value is SettingValue<K>;
  private listeners = new Set<() => void>();

  /** `is`: what a stored value must be; one of another shape (from a server older than the page) counts as none. */
  constructor(options: {
    key: K;
    fallback: Fallback;
    is: (value: unknown) => value is SettingValue<K>;
    settings?: SettingsEndpoint;
  }) {
    this.key = options.key;
    this.fallback = options.fallback;
    this.current = options.fallback;
    this.is = options.is;
    this.settings = options.settings ?? api.settings;
  }

  get value(): SettingValue<K> | Fallback {
    return this.current;
  }

  async load(): Promise<void> {
    this.receive(await this.settings.list([this.key]));
  }

  /** Takes this setting's value from the server's list of settings, which may hold others. */
  receive(entries: ReadonlyArray<SettingEntryLike>): void {
    const stored = entries.find((entry) => entry.key === this.key)?.value;
    this.show(this.is(stored) ? stored : this.fallback);
  }

  set(value: SettingValue<K>): Promise<void> {
    return this.change(value, () => this.settings.put(this.key, value));
  }

  /** Removes the stored value, so the setting is its fallback. */
  clear(): Promise<void> {
    return this.change(this.fallback, () => this.settings.delete(this.key));
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async change(value: SettingValue<K> | Fallback, store: () => Promise<void>): Promise<void> {
    const previous = this.current;
    if (value === previous) return;
    this.show(value);
    try {
      await store();
    } catch (error) {
      if (this.current === value) this.show(previous);
      throw error;
    }
  }

  private show(value: SettingValue<K> | Fallback): void {
    if (value === this.current) return;
    this.current = value;
    for (const listener of this.listeners) listener();
  }
}

/** Loads `settings` with one request; they share the first one's endpoint. */
export async function loadServerSettings(
  settings: ReadonlyArray<{ readonly key: string; readonly settings: SettingsEndpoint; receive(entries: ReadonlyArray<SettingEntryLike>): void }>,
): Promise<void> {
  const [first] = settings;
  if (!first) return;
  const entries = await first.settings.list(settings.map(({ key }) => key));
  for (const setting of settings) setting.receive(entries);
}
