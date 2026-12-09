/**
 * Branch Indicator
 *
 * Displays the branch currently being viewed in the diff store.
 * Task sessions show their task branch; scratch sessions show the current
 * branch reported by diff polling.
 */

import { LitElement, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import { branchIcon } from "../ui/icons.js";
import { TooltipController, tooltip } from "../ui/tooltip.js";

@customElement("branch-indicator")
export class BranchIndicator extends LitElement {
  override createRenderRoot() {
    return this;
  }

  /** The branch currently being viewed, provided by the diff store. */
  @property({ type: String }) currentBranch: string | null = null;

  /** A tap keeps the full name open, as a long one is cut short in the toolbar. */
  private _tooltips = new TooltipController(this, {
    placement: "bottom-end",
    pinOnClick: true,
    class: "max-w-[calc(100vw-1rem)] whitespace-normal break-all font-mono",
    viewportPad: 8,
  });

  override render() {
    if (!this.currentBranch) return nothing;

    return html`
      <button
        type="button"
        class="flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-md border border-zinc-800/70 bg-zinc-950/30 px-2 text-sm text-zinc-500 hover:border-zinc-700 hover:bg-zinc-900/70 hover:text-zinc-300 focus:outline-none focus:ring-1 focus:ring-zinc-600 cursor-pointer transition-colors"
        aria-label=${`Current branch: ${this.currentBranch}`}
        ${tooltip(this._tooltips, this.currentBranch)}
      >
        ${branchIcon("shrink-0 text-zinc-500")}
        <span class="min-w-0 truncate font-mono text-zinc-400">${this.currentBranch}</span>
      </button>
      ${this._tooltips.render()}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "branch-indicator": BranchIndicator;
  }
}
