/**
 * The app's overlays over the page (the Launcher, file search, the file browser, the image viewer) are modal
 * `<dialog>`s shown in the browser's top layer, which stacks in the order things were shown: a modal dialog shown
 * before them (the modal container, any `<app-dialog>`) would otherwise cover them whatever their z-index, and make
 * them inert. The overlay draws its own backdrop and keeps its own Escape handling.
 */

import type { ReactiveController, ReactiveControllerHost } from "lit";

/** Its root `<dialog>`'s classes: the whole viewport, without the browser's dialog box. */
export const TOP_LAYER_OVERLAY = "m-0 h-dvh max-h-none w-screen max-w-none border-0 p-0 text-inherit backdrop:bg-transparent";

/**
 * Shows the overlay's `<dialog>` (the first in its element) in the top layer while `open()`, above anything shown
 * before it, and closes it otherwise: before the render that removes it, so focus goes back.
 */
export class TopLayerController implements ReactiveController {
  constructor(private readonly host: ReactiveControllerHost & ParentNode, private readonly open: () => boolean) {
    host.addController(this);
  }

  hostUpdate(): void {
    if (!this.open()) this.sync(false);
  }

  hostUpdated(): void {
    this.sync(this.open());
  }

  private sync(shown: boolean): void {
    const dialog = typeof this.host.querySelector === "function" ? this.host.querySelector("dialog") : null;
    if (!dialog || typeof dialog.showModal !== "function") return;
    if (shown && !dialog.open) dialog.showModal();
    else if (!shown && dialog.open) dialog.close();
  }
}

/** Its `cancel` (Escape, the browser's close request): the overlay closes as it would, rather than the browser. */
export function cancelInto(close: () => void) {
  return (event: Event) => {
    event.preventDefault();
    close();
  };
}
