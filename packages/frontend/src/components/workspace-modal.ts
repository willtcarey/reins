/**
 * The modal container's dialog (`workspace.open(view, { in: "modal" })`, `RoutedModal`): the view's pane over the
 * page, under one bar: its title and icon, its own toolbar (a session's files and branch), Open in main and close. It shows
 * the view alone: not the other tabs of its subject (a session's Changes), which Open in main reaches.
 * A full-screen sheet on a phone, with Back in place of the close button.
 */

import { LitElement, html, nothing } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { customElement, property } from "lit/decorators.js";
import type { Disposer, PaneContext, Subject, View } from "@reins/sdk";
import type { AppStore } from "../models/stores/app-store.js";
import type { ModalPage, RoutedModal } from "../routing/modal.js";
import { chevronLeftIcon, closeIcon, expandIcon } from "../ui/icons.js";
import { openFileSearchEvent } from "./events.js";
import type { ViewMount } from "./view-mount.js";
import "../ui/dialog.js";
import "./view-mount.js";

const HEADER_BUTTON = "flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md p-2 text-xs text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100";

@customElement("workspace-modal")
export class WorkspaceModal extends LitElement implements ModalPage {
  override createRenderRoot() {
    return this;
  }

  @property({ attribute: false }) app: AppStore | null = null;
  @property({ attribute: false }) modal: RoutedModal | null = null;

  /** One object, so the views shown are not updated by every render. */
  private context: PaneContext = { container: "modal", subjectChanged: () => void this.followShownView() };
  private stops: Disposer[] = [];

  override connectedCallback() {
    super.connectedCallback();
    this.follow();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.unfollow();
  }

  override willUpdate(changed: Map<string, unknown>) {
    if (this.isConnected && (changed.has("app") || changed.has("modal"))) this.follow();
  }

  protected override updated(): void {
    void this.followShownView();
  }

  /** What the shown tab's mounted view is about; nothing until it is mounted. */
  subject(): readonly Subject[] {
    return this.shownMount()?.subject() ?? [];
  }

  private shownMount(): ViewMount | null {
    return typeof this.querySelector === "function" ? this.querySelector<ViewMount>("reins-view-mount[data-modal-shown]") : null;
  }

  /** Once the shown view's mount applied the view just rendered, the modal tells its listeners what changed. */
  private async followShownView(): Promise<void> {
    await this.shownMount()?.updateComplete;
    this.modal?.changed();
  }

  private follow() {
    this.unfollow();
    const { app, modal } = this;
    const update = () => this.requestUpdate();
    this.stops = [
      ...(modal ? [modal.onShow(update)] : []),
      // A session's name for the heading, the connection, and renderers registered after the view was routed.
      ...(app ? [app.subscribe(update), app.views.subscribe(update), app.sessionCache.subscribeAll(update)] : []),
    ];
  }

  private unfollow() {
    for (const stop of this.stops) stop();
    this.stops = [];
  }

  /** A session's name and project for its views, which are titled by what they show (Chat, Changes); a view's title otherwise. */
  private heading(app: AppStore, view: View): { title: string; detail: string | null } {
    const renderer = app.views.rendererFor(view);
    const sessionId = renderer?.tabOf?.type === "session" ? view[renderer.tabOf.parameter] : undefined;
    if (typeof sessionId === "string") {
      const session = app.sessionCache.get(sessionId);
      const project = session?.projectId ? app.projects.find((candidate) => candidate.id === session.projectId)?.name ?? null : null;
      // A first message can be long: its first line, cut, as a title.
      const title = session?.name || session?.firstMessage?.split("\n", 1)[0]?.slice(0, 120) || "Session";
      return { title, detail: project };
    }
    return { title: app.views.titleOf(view, this.context) ?? view.view, detail: null };
  }

  /** ⌘P searches the files of the session its view is about, as the main area's does under it otherwise. */
  private searchFiles(app: AppStore, event: KeyboardEvent) {
    if (!(event.metaKey || event.ctrlKey) || event.key !== "p") return;
    const session = this.subject().find((subject) => subject.type === "session");
    const placement = typeof session?.id === "string" ? app.sessionCache.getDetail(session.id)?.placement : null;
    if (!placement?.path) return;
    event.preventDefault();
    this.dispatchEvent(openFileSearchEvent({ nodeId: placement.nodeId, path: placement.path }));
  }

  /** One bar: the view's title, its own tools (a session's files and branch), Open in main and close. */
  private renderHeader(app: AppStore, modal: RoutedModal, view: View) {
    const { title, detail } = this.heading(app, view);
    const pane = app.views.rendererFor(view)?.pane;
    const icon = pane?.icon;
    const toolbar = pane?.toolbar;
    return html`
      <header class="flex min-h-12 shrink-0 items-center gap-1 border-b border-zinc-800 bg-zinc-900 px-1 pt-[env(safe-area-inset-top)] md:gap-2 md:px-3 md:pt-0">
        <button type="button" class="${HEADER_BUTTON} md:hidden" title="Back" @click=${() => modal.close()}>${chevronLeftIcon()}<span class="sr-only">Back</span></button>
        ${icon ? html`<reins-view-mount class="block size-3.5 shrink-0 overflow-hidden text-zinc-400 max-md:hidden" aria-hidden="true" .presentation=${icon} .view=${view} .context=${this.context}></reins-view-mount>` : nothing}
        <div class="min-w-0 flex-1">
          <h2 class="truncate text-sm font-semibold text-zinc-100">${title}</h2>
          ${detail ? html`<p class="truncate text-[11px] text-zinc-500">${detail}</p>` : nothing}
        </div>
        ${toolbar ? keyed(app.views.keyOf(view), html`<reins-view-mount class="flex min-w-0 max-w-[30%] items-center gap-1.5 md:max-w-[45%]" .presentation=${toolbar} .view=${view} .context=${this.context}></reins-view-mount>`) : nothing}
        <button type="button" class=${HEADER_BUTTON} title="Open in main" @click=${() => modal.openInMain()}>${expandIcon()}<span class="max-md:sr-only">Open in main</span></button>
        <button type="button" class="${HEADER_BUTTON} max-md:hidden" title="Close (Esc)" @click=${() => modal.close()}>${closeIcon()}<span class="sr-only">Close</span></button>
      </header>
    `;
  }

  private renderView(app: AppStore, view: View) {
    const pane = app.views.rendererFor(view)?.pane;
    if (!pane) {
      return html`<p class="flex h-full items-center justify-center px-6 text-center text-sm text-zinc-500">Nothing shows “${view.view}” views now. The view opens here once the extension that shows it is loaded.</p>`;
    }
    return html`<reins-view-mount data-modal-shown class="block h-full min-h-0 min-w-0 overflow-y-auto overscroll-contain" .presentation=${pane} .view=${view} .context=${this.context}></reins-view-mount>`;
  }

  /** The view alone, without the other tabs of its subject (a session's Changes): those are a glance too far, in the main area. */
  private renderBody(app: AppStore, modal: RoutedModal, view: View) {
    return html`
      <!-- Focused first, rather than its first button: the view focuses what it would (the composer, on a desktop). -->
      <div class="flex h-full min-h-0 flex-col outline-none" tabindex="-1" autofocus @keydown=${(event: KeyboardEvent) => this.searchFiles(app, event)}>
        ${this.renderHeader(app, modal, view)}
        <div class="relative min-h-0 flex-1">${keyed(app.views.keyOf(view), this.renderView(app, view))}</div>
      </div>
    `;
  }

  override render() {
    const { app, modal } = this;
    const view = modal?.view ?? null;
    if (!app || !modal || !view) return html`<app-dialog .open=${false}></app-dialog>`;
    return html`
      <app-dialog
        .open=${true}
        width="view"
        .heading=${this.heading(app, view).title}
        .body=${this.renderBody(app, modal, view)}
        @dialog-cancel=${() => modal.close()}
      ></app-dialog>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "workspace-modal": WorkspaceModal;
  }
}
