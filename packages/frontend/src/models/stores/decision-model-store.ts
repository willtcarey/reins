/** The default decision model (Settings → Models → Decision model): the models `reins.decisions.list()` gives,
 * and the one chosen, the `decision_model` setting. */

import type { DecisionModelView } from "@backend/sdk-host/decisions.js";
import { api } from "../api.js";
import { ServerSetting } from "../server-setting.js";

export type DecisionModelStoreResult = { ok: true } | { error: string };

export class DecisionModelStore {
  loading = false;
  models: DecisionModelView[] = [];
  private readonly setting = new ServerSetting({
    key: "decision_model",
    fallback: null,
    is: (value): value is string => typeof value === "string",
  });

  private readonly listeners = new Set<() => void>();

  constructor() {
    this.setting.subscribe(() => this.notify());
  }

  /** The stored ID, which may no longer be listed; null for none. */
  get selected(): string | null {
    return this.setting.value;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify() {
    for (const fn of this.listeners) fn();
  }

  async load(): Promise<DecisionModelStoreResult> {
    this.loading = true;
    this.notify();
    try {
      const [models] = await Promise.all([api.decisions.models(), this.setting.load()]);
      this.models = models;
      return { ok: true };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    } finally {
      this.loading = false;
      this.notify();
    }
  }

  /** `null`: none, so a call without a model fails until one is chosen. */
  async select(id: string | null): Promise<DecisionModelStoreResult> {
    try {
      if (id === null) await this.setting.clear();
      else await this.setting.set(id);
      return { ok: true };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    } finally {
      this.notify();
    }
  }
}
