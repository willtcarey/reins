/**
 * The modal container as the SDK sees it (`workspace.open(view, { in: "modal" })`): one view at a time over the page,
 * kept in the URL beside the main area's route (`?modal=<the view's route>`, `withModalHash`), so Back closes it,
 * Forward opens it again, and a reload or a link shows it over the same page.
 */

import type { CurrentView, Disposer, Subject, View } from "@reins/sdk";
import type { ModalArea } from "../sdk-host/create-sdk.js";
import type { ViewRegistry } from "../sdk-host/view-registry.js";
import { mainViewHash, modalViewOf, splitModalHash, withModalHash } from "./app-router.js";

/** Where the modal's routes are: the browser's history, in the app. */
export interface ModalHistory {
  readonly hash: string;
  /** Whether the entry shown is one the modal added by opening over its page, so Back closes it. */
  readonly openedModal: boolean;
  /** Goes to `hash`, in place of the entry shown with `replace`; `openedModal` marks the entry. */
  go(hash: string, options: { replace: boolean; openedModal: boolean }): void;
  back(): void;
}

/** The dialog that shows the modal's view, which knows what the mounted view is about. */
export interface ModalPage {
  subject(): readonly Subject[];
}

const OPENED_MODAL = "reins:opened-modal";

const browserHistory: ModalHistory = {
  get hash() {
    return location.hash;
  },
  get openedModal() {
    const state: unknown = history.state;
    return typeof state === "object" && state !== null && OPENED_MODAL in state && state[OPENED_MODAL] === true;
  },
  go(hash, { replace, openedModal }) {
    // In the entry's state, which the browser keeps for it across a reload, as it does Back and Forward.
    const state = openedModal ? { [OPENED_MODAL]: true } : null;
    if (replace) history.replaceState(state, "", hash);
    else history.pushState(state, "", hash);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  },
  back() {
    history.back();
  },
};

export class RoutedModal implements ModalArea {
  /** The modal's route in the URL now; null when none is shown. */
  private route: string | null = null;
  private shown: View | null = null;
  private listeners = new Set<() => void>();
  private showListeners = new Set<() => void>();
  private told = "null";
  /** Gone back to close it, until the URL says so: a second close then would leave the page under it too. */
  private leaving = false;

  constructor(
    private readonly views: Pick<ViewRegistry, "rendererFor" | "keyOf">,
    private readonly page: () => ModalPage | null,
    private readonly history: ModalHistory = browserHistory,
  ) {}

  /** The view the modal shows; a new object for each open of it, the same while the URL keeps it. */
  get view(): View | null {
    return this.shown;
  }

  /** Reads the modal's view from the URL, which changed (an open, Back, Forward, a link). */
  follow(): void {
    const route = splitModalHash(this.history.hash).modal;
    if (route === this.route) return;
    this.route = route;
    this.leaving = false;
    this.show(modalViewOf(route));
  }

  /**
   * Shows the view: over the page as a new history entry, or in place of the view shown and its entry, so Back
   * closes the modal rather than stepping through each view it showed. Throws as the main area does.
   */
  open(view: View): void {
    if (!this.views.rendererFor(view)?.pane) {
      throw new Error(`The "${view.view}" view has no pane presentation, so the modal cannot show it`);
    }
    const hash = mainViewHash(view);
    if (!hash) throw new Error(`The modal cannot show this "${view.view}" view`);
    const route = hash.slice(1);
    if (route === this.route) {
      // The view shown, opened again: a new object, as any open, with the URL as it is.
      this.show(modalViewOf(route));
      return;
    }
    const over = this.route !== null;
    this.history.go(withModalHash(this.history.hash, route), { replace: over, openedModal: over ? this.history.openedModal : true });
    this.follow();
  }

  /** Back to the page under it when the modal added its entry; in place of the entry otherwise (a reload, a link). */
  close(): void {
    if (this.route === null || this.leaving) return;
    if (this.history.openedModal) {
      this.leaving = true;
      this.history.back();
    }
    else this.history.go(withModalHash(this.history.hash, null), { replace: true, openedModal: false });
    this.follow();
  }

  /** Closes the modal when it shows `view` (by its renderer's key), as `workspace.close` does an Inspector tab. */
  closeView(view: View): void {
    const shown = this.shown;
    if (shown && shown.view === view.view && this.views.keyOf(shown) === this.views.keyOf(view)) this.close();
  }

  /** Shows its view in the main area in place of the modal's entry, so Back returns to the page it was over. */
  openInMain(): void {
    const hash = this.shown && mainViewHash(this.shown);
    if (!hash) return;
    this.history.go(hash, { replace: true, openedModal: false });
    this.follow();
  }

  current(): CurrentView | null {
    return this.shown ? { view: this.shown, subject: this.page()?.subject() ?? [] } : null;
  }

  /** Listens for `current()` changing, which `changed` tells. */
  subscribe(listener: () => void): Disposer {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Listens for the view shown changing, or opened again: the dialog draws it. */
  onShow(listener: () => void): Disposer {
    this.showListeners.add(listener);
    return () => this.showListeners.delete(listener);
  }

  /** Tells listeners if the view shown, or what it is about, changed; the dialog calls it after it renders. */
  changed(): void {
    const shown = JSON.stringify(this.current());
    if (shown === this.told) return;
    this.told = shown;
    for (const listener of this.listeners) listener();
  }

  private show(view: View | null): void {
    this.shown = view;
    for (const listener of this.showListeners) listener();
  }
}
