/**
 * Where a task works, as the task dialogs choose it: the project's default checkout, or another directory on a
 * node (a worktree, say), with the paths the project used on each node suggested (`location-dialog`).
 */

import { LitElement, html, nothing } from "lit";
import { customElement, property, query } from "lit/decorators.js";
import type { Projects } from "@reins/sdk";
import type { LocationDialog } from "../../../components/location-dialog.js";
import "../../../components/location-dialog.js";

export type TaskSourceValue = { nodeId: string; path: string } | null;

@customElement("task-source-choice")
export class TaskSourceChoice extends LitElement {
  override createRenderRoot() {
    return this;
  }

  @property({ attribute: false }) projects: Pick<Projects, "list" | "locations"> | null = null;
  @property({ attribute: false }) projectId: number | null = null;
  /** The directory chosen; null: the project's default checkout. */
  @property({ attribute: false }) value: TaskSourceValue = null;
  @property({ attribute: false }) choose: (value: TaskSourceValue) => void = () => {};

  @query("location-dialog") private locationDialog?: LocationDialog;

  /** The node names the dialog loaded, to show beside the path. */
  private nodeNames = new Map<string, string>();

  openDialog() {
    const { projectId, projects } = this;
    if (projectId == null || !projects) return;
    void this.locationDialog?.open({
      heading: "Where the task works",
      subtitle: projects.list().find((project) => project.id === projectId)?.name ?? "",
      confirmLabel: "Use",
      busyLabel: "Use",
      loadTargets: () => projects.locations(projectId).then(
        (locations) => {
          this.nodeNames = new Map(locations.map((location) => [location.nodeId, location.name]));
          return locations.map((location) => ({ ...location, paths: [...location.paths] }));
        },
        (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
      ),
      ...(this.value ? { initial: this.value } : {}),
      // Checked on its node when the task is saved.
      choose: async (nodeId, path) => {
        this.choose({ nodeId, path });
        return { ok: true as const };
      },
    });
  }

  override render() {
    const source = this.value;
    const node = source && (this.nodeNames.get(source.nodeId) ?? source.nodeId);
    return html`
      <div data-role="task-source" class="mt-3 flex min-w-0 items-center gap-2 text-xs text-zinc-300">
        <span class="shrink-0">Works in</span>
        <span class="min-w-0 truncate ${source ? "font-mono text-zinc-200" : "text-zinc-400"}" title=${source ? `${source.path} on ${node}` : ""}>
          ${source ? `${source.path} · ${node}` : "the project's checkout"}
        </span>
        <button type="button" class="shrink-0 text-blue-400 hover:text-blue-300" @click=${() => this.openDialog()}>${source ? "Change…" : "Another directory…"}</button>
        ${source ? html`<button type="button" class="shrink-0 text-zinc-500 hover:text-zinc-300" @click=${() => this.choose(null)}>Reset</button>` : nothing}
      </div>
      <p class="mt-1 text-[10px] text-zinc-500">A git worktree or other checkout of the project: its next sessions start there.</p>
      <location-dialog></location-dialog>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "task-source-choice": TaskSourceChoice;
  }
}
