/**
 * The sidebar's sections (the SDK's `sidebar.registerSection`) and how the user arranged them (Settings →
 * Sidebar): their order and which are off, stored as the `sidebar_sections` setting. The sidebar shows
 * `shown()`; the settings section edits `arrangement()`.
 */

import type { Disposer, SidebarSection } from "@reins/sdk";
import type { SidebarSectionsSetting as SidebarLayout } from "@backend/settings-store.js";
import { ServerSetting, type SettingsEndpoint } from "../models/server-setting.js";

function isStringList(list: unknown): boolean {
  return Array.isArray(list) && list.every((item) => typeof item === "string");
}

function isSidebarLayout(value: unknown): value is SidebarLayout {
  return typeof value === "object" && value !== null && "order" in value && "hidden" in value && isStringList(value.order) && isStringList(value.hidden);
}

/** The user's arrangement, by section ID, the `sidebar_sections` setting: `order` may name sections not registered
 * now, which keep their place. None stored: registration order, all on. */
export function sidebarLayoutSetting(settings?: SettingsEndpoint): ServerSetting<"sidebar_sections"> {
  return new ServerSetting({ key: "sidebar_sections", fallback: { order: [], hidden: [] }, is: isSidebarLayout, settings });
}

export interface ArrangedSection {
  readonly section: SidebarSection;
  /** The extension that registered it; null for the app's own. */
  readonly extension: string | null;
  readonly visible: boolean;
}

const SECTION_ID = /^[a-z0-9][a-z0-9-]*$/;

interface Registered { section: SidebarSection; extension: string | null }

export class SidebarSections {
  private registered: Registered[] = [];
  private listeners = new Set<() => void>();

  constructor(private readonly setting: ServerSetting<"sidebar_sections"> = sidebarLayoutSetting()) {
    setting.subscribe(() => this.notify());
  }

  private get layout(): SidebarLayout {
    return this.setting.value;
  }

  register(section: SidebarSection, extension?: string): Disposer {
    if (!SECTION_ID.test(section.id)) throw new Error(`"${section.id}" is not a sidebar section ID: use lowercase letters, digits and hyphens`);
    if (this.registered.some((entry) => entry.section.id === section.id)) throw new Error(`The sidebar already has a "${section.id}" section`);
    const entry: Registered = { section, extension: extension ?? null };
    this.registered.push(entry);
    this.notify();
    return () => {
      const index = this.registered.indexOf(entry);
      if (index < 0) return;
      this.registered.splice(index, 1);
      this.notify();
    };
  }

  /** The IDs of the sections `extension` registered, in registration order. */
  registeredBy(extension: string): string[] {
    return this.registered.filter((entry) => entry.extension === extension).map((entry) => entry.section.id);
  }

  /** Every registered section in the user's order (those it does not name after, in registration order), with whether it is on. */
  arrangement(): ArrangedSection[] {
    const position = new Map(this.layout.order.map((id, index) => [id, index]));
    const rank = (entry: Registered) => position.get(entry.section.id) ?? Number.POSITIVE_INFINITY;
    const hidden = new Set(this.layout.hidden);
    return this.registered
      .map((entry, index) => ({ entry, index }))
      .toSorted((a, b) => rank(a.entry) - rank(b.entry) || a.index - b.index)
      .map(({ entry }) => ({ section: entry.section, extension: entry.extension, visible: !hidden.has(entry.section.id) }));
  }

  /** The sections the sidebar shows, in order. */
  shown(): SidebarSection[] {
    return this.arrangement().filter((arranged) => arranged.visible).map((arranged) => arranged.section);
  }

  /** Loads the user's arrangement; until then (and when there is none) sections are in registration order, all on. */
  load(): Promise<void> {
    return this.setting.load();
  }

  /** Turns a section on or off, at once, and stores it; put back when it cannot be stored, and the caller is told why. */
  setVisible(id: string, visible: boolean): Promise<void> {
    const hidden = this.layout.hidden.filter((hiddenId) => hiddenId !== id);
    return this.setting.set({ order: this.layout.order, hidden: visible ? hidden : [...hidden, id] });
  }

  /** Moves a section `by` places (-1 up, 1 down) among the registered ones, at once, and stores the order. */
  move(id: string, by: number): Promise<void> {
    const ids = this.arrangement().map((arranged) => arranged.section.id);
    const from = ids.indexOf(id);
    const to = from + by;
    if (from < 0 || to < 0 || to >= ids.length) return Promise.resolve();
    ids.splice(to, 0, ...ids.splice(from, 1));
    const absent = this.layout.order.filter((other) => !ids.includes(other));
    return this.setting.set({ order: [...ids, ...absent], hidden: this.layout.hidden });
  }

  subscribe(listener: () => void): Disposer {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}
