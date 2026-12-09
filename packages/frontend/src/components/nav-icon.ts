/**
 * Nav Icon — reusable toolbar icon button with animated tooltip.
 *
 * Renders a styled button with a named SVG icon. Used for sidebar
 * and tab-bar navigation actions (session search, settings, file browser).
 *
 * Its label is the app's tooltip (`ui/tooltip.ts`), beside the rail's icons and below the others.
 *
 * Usage:
 *   <nav-icon icon="search" label="Launcher (Cmd+K)" @click=${handler}></nav-icon>
 */

import { LitElement, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { TemplateResult } from "lit";
import { TooltipController, tooltip } from "../ui/tooltip.js";
import { navigationFolderIcon, searchIcon, settingsIcon } from "../ui/icons.js";

type IconName = "search" | "settings" | "folder";

const icons: Record<IconName, (className: string, size: number) => TemplateResult> = {
  search: searchIcon,
  settings: settingsIcon,
  folder: navigationFolderIcon,
};

@customElement("nav-icon")
export class NavIcon extends LitElement {
  override createRenderRoot() {
    return this;
  }

  /** Which icon to render. */
  @property() icon: IconName = "search";

  /** Tooltip text for the button. */
  @property() label = "";

  /** Icon width/height in px. */
  @property({ type: Number }) size = 14;

  /** Compact mode — smaller padding, more subdued color. Used in the collapsed sidebar rail. */
  @property({ type: Boolean }) compact = false;

  private _tooltips = new TooltipController(this, { placement: () => this.compact ? "right" : "bottom" });

  override render() {
    const iconContent = icons[this.icon]("", this.size);
    if (!iconContent) return nothing;

    const buttonClass = this.compact
      ? "p-1.5 rounded-md text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800/70 cursor-pointer transition-colors"
      : "p-2 rounded-md text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/70 cursor-pointer transition-colors shrink-0";

    return html`
      <button class=${buttonClass} aria-label=${this.label} ${this.label ? tooltip(this._tooltips, this.label) : nothing}>
        ${iconContent}
      </button>
      ${this.label ? this._tooltips.render() : nothing}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "nav-icon": NavIcon;
  }
}
