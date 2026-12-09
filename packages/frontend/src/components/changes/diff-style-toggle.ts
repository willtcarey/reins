import { LitElement, html, nothing } from "lit";
import { customElement } from "lit/decorators.js";
import type { DiffStyle } from "@backend/settings-store.js";
import { StoreController } from "../../controllers/store-controller.js";
import type { ServerSetting } from "../../models/server-setting.js";
import { splitDiffIcon, unifiedDiffIcon } from "../../ui/icons.js";
import { TooltipController, tooltip } from "../../ui/tooltip.js";

const STYLES: ReadonlyArray<{ style: DiffStyle; label: string; icon: typeof unifiedDiffIcon }> = [
  { style: "unified", label: "Unified", icon: unifiedDiffIcon },
  { style: "split", label: "Split", icon: splitDiffIcon },
];

/** Changes' Unified/Split choice: two icon buttons, named in tooltips, the chosen one pressed. */
@customElement("diff-style-toggle")
export class DiffStyleToggle extends LitElement {
  override createRenderRoot() {
    return this;
  }

  private settings = new StoreController<ServerSetting<"diff_style">>(this);
  private tooltips = new TooltipController(this);

  set setting(setting: ServerSetting<"diff_style"> | null) { this.settings.store = setting; }
  get setting(): ServerSetting<"diff_style"> | null { return this.settings.store; }

  private choose(style: DiffStyle) {
    // A choice the server refuses is put back by the setting, which shows it.
    this.setting?.set(style).catch(() => {});
  }

  override render() {
    const chosen = this.setting?.value;
    if (!chosen) return nothing;
    return html`
      <div class="flex items-center gap-0.5 rounded-md border border-zinc-700 bg-zinc-800/60 p-0.5" role="group" aria-label="Diff layout">
        ${STYLES.map(({ style, label, icon }) => html`
          <button
            type="button"
            aria-pressed=${chosen === style ? "true" : "false"}
            aria-label=${label}
            ${tooltip(this.tooltips, label)}
            class="inline-flex cursor-pointer items-center rounded px-1.5 py-1 transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sky-400 ${chosen === style ? "bg-zinc-600 text-zinc-100" : "text-zinc-400 hover:bg-zinc-700 hover:text-zinc-200"}"
            @click=${() => this.choose(style)}
          >${icon("shrink-0", 14)}</button>
        `)}
      </div>
      ${this.tooltips.render()}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "diff-style-toggle": DiffStyleToggle;
  }
}
