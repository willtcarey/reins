import type { DiffStyle } from "@backend/settings-store.js";

export function isDiffStyle(value: unknown): value is DiffStyle {
  return value === "unified" || value === "split";
}

/** The style Changes shows: the user's choice, but unified in the phone layout, too narrow for two columns. */
export function shownDiffStyle(chosen: DiffStyle, mobileLayout: boolean): DiffStyle {
  return mobileLayout ? "unified" : chosen;
}
