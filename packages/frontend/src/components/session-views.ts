/**
 * A session in the main area: its Chat and its Changes, two views that are tabs of the session (workspace-inspector.md
 * slice 5) when its kind names them, and their toolbar. App code, which app-shell registers for the app's lifetime: each view finds its session's
 * state from its own view, Chat its session's store and Changes and the toolbar its session's diff (`app.diffs`).
 */

import { LitElement, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import { sameSource, type Disposer, type PanePresentation, type Source, type Subject, type TabOf } from "@reins/sdk";
import { StoreController } from "../controllers/store-controller.js";
import type { SessionDiff } from "../models/stores/session-diffs.js";
import { ActiveSessionStore } from "../models/stores/active-session-store.js";
import type { AppStore } from "../models/stores/app-store.js";
import type { ServerSetting } from "../models/server-setting.js";
import type { ViewRegistry } from "../sdk-host/view-registry.js";
import { conversationIcon, diffIcon, paneIcon } from "../ui/icons.js";
import { openFileBrowserEvent } from "./events.js";
import "./branch-indicator.js";
import "./chat-panel.js";
import "./changes/review-diff-panel.js";
import "./nav-icon.js";

/** A session's conversation: its Chat tab, at the session's route. */
export type SessionView = { view: "session"; sessionId: string };
/** A session's changes, its diff and review: its Changes tab; `file`, the file it is opened at, which it reveals. */
export type SessionChangesView = { view: "session-changes"; sessionId: string; file?: string };

declare module "@reins/sdk" {
  interface ViewTypes {
    session: SessionView;
    "session-changes": SessionChangesView;
  }
  /** What a session's views are about (`workspace.current()`): its session, its task and its project. */
  interface SubjectTypes {
    project: number;
    task: number;
    session: string;
  }
}

function taskAndProject(projectId: number | null, taskId: number | null): Subject[] {
  if (projectId == null) return [];
  return taskId == null ? [{ type: "project", id: projectId }] : [{ type: "task", id: taskId }, { type: "project", id: projectId }];
}

/** The session, then its task and project once the app has its details. */
function sessionSubject(app: AppStore, sessionId: string): Subject[] {
  const detail = app.sessionCache.getDetail(sessionId);
  return [{ type: "session", id: sessionId }, ...taskAndProject(detail?.projectId || null, detail?.taskId ?? null)];
}

/**
 * The conversation of one session, while the Chat shows it: its active session store, refreshed on reconnect, and its
 * project loaded for the chat's parent and child sessions.
 */
class ChatSession {
  readonly store: ActiveSessionStore;
  private unreconcile: Disposer;

  constructor(app: AppStore, sessionId: string) {
    this.store = new ActiveSessionStore(sessionId, app.client, app.sessionCache, app.activeConversationsStore, app.sessionOperations);
    this.unreconcile = app.registerReconciler(() => this.store.refreshFromServer());
    void this.store.initialize().then(() => {
      const projectId = this.store.projectId;
      if (projectId != null) void app.projectsStore.ensureLoaded(projectId);
    });
  }

  dispose(): void {
    this.unreconcile();
    this.store.dispose();
  }
}

/** A session's conversation, over its own session store. */
@customElement("session-chat-pane")
export class SessionChatPane extends LitElement {
  override createRenderRoot() {
    return this;
  }

  private sessions = new StoreController<ActiveSessionStore>(this);
  /** The app's projects and connection, which the parent and running children come from. */
  private apps = new StoreController<AppStore>(this);
  @property({ attribute: false }) visible = true;

  set session(session: ActiveSessionStore | null) { this.sessions.store = session; }
  get session(): ActiveSessionStore | null { return this.sessions.store; }
  set app(app: AppStore | null) { this.apps.store = app; }
  get app(): AppStore | null { return this.apps.store; }

  override render() {
    const { app, session } = this;
    if (!app || !session) return nothing;
    const projectId = session.projectId;
    const projectStore = projectId == null ? null : app.projectsStore.peekStore(projectId) ?? null;
    const parentSessionId = session.sessionData.parentSessionId;
    const placement = session.sessionData.placement;
    return html`
      <chat-panel
        class="block h-full min-h-0 min-w-0"
        .store=${session}
        .projectStore=${projectStore}
        .parentSession=${parentSessionId ? projectStore?.getSession(parentSessionId) ?? null : null}
        .runningChildSessions=${projectStore?.runningChildSessionsFor(session.sessionId) ?? []}
        .source=${placement?.path ? this.sourceOf(placement.nodeId, placement.path) : null}
        .skills=${app.locationSkills}
        .decorators=${app.decorators}
        .commands=${app.commands}
        .sendHandoff=${app.sendHandoff}
        ?visible=${this.visible}
      ></chat-panel>
    `;
  }

  private source: Source | null = null;

  /** The same object while the session's checkout is, so the chat is not updated by every render. */
  private sourceOf(nodeId: string, path: string): Source {
    const source = { nodeId, path };
    if (!sameSource(this.source, source)) this.source = source;
    return this.source ?? source;
  }
}

/** What a session's Changes is about: the file its review is on, the session, then its task and project once known. */
function changesSubject(app: AppStore, diff: SessionDiff, file: string | null): Subject[] {
  const { source, sessionId } = diff;
  const reviewed: Subject[] = file && source ? [{ type: "file", id: { source, path: file } }] : [];
  return [...reviewed, ...sessionSubject(app, sessionId)];
}

/** A session's diff and review, for its project. */
@customElement("session-changes-pane")
export class SessionChangesPane extends LitElement {
  override createRenderRoot() {
    return this;
  }

  private stores = new StoreController<SessionDiff>(this);
  @property({ attribute: false }) visible = true;
  /** The file the review was opened at, a new object each open, which the review reveals. */
  @property({ attribute: false }) reveal: { path: string } | null = null;
  /** The user's choice of unified or split diffs. */
  @property({ attribute: false }) diffStyle: ServerSetting<"diff_style"> | null = null;
  /** The file the review is on. */
  activeFile: string | null = null;
  /** Told when the review moves to another file, which the view is about. */
  subjectChanged: () => void = () => {};

  set diff(diff: SessionDiff | null) { this.stores.store = diff; }
  get diff(): SessionDiff | null { return this.stores.store; }

  override render() {
    const diff = this.diff;
    if (!diff || diff.projectId == null) return nothing;
    return html`
      <review-diff-panel
        class="block h-full min-h-0 min-w-0"
        .store=${diff.files}
        .reviewStore=${diff.review}
        .source=${diff.source}
        .sessionId=${diff.sessionId}
        .visible=${this.visible}
        .reveal=${this.reveal}
        .diffStyle=${this.diffStyle}
        @active-file-change=${(event: CustomEvent<string | null>) => {
          if (event.detail === this.activeFile) return;
          this.activeFile = event.detail;
          this.subjectChanged();
        }}
      ></review-diff-panel>
    `;
  }
}

/** A session's tools in the host's toolbar, beside its tabs: its files, and its branch while it has a diff. */
@customElement("session-toolbar")
export class SessionToolbar extends LitElement {
  override createRenderRoot() {
    return this;
  }

  private stores = new StoreController<SessionDiff>(this);
  /** The session's checkout, which its files button browses; null until the app knows it. */
  @property({ attribute: false }) source: Source | null = null;

  set diff(diff: SessionDiff | null) { this.stores.store = diff; }
  get diff(): SessionDiff | null { return this.stores.store; }

  override render() {
    const diff = this.diff;
    return html`
      <nav-icon icon="folder" label="Browse files" .size=${18}
        @click=${() => {
          if (this.source) this.dispatchEvent(openFileBrowserEvent(this.source));
        }}></nav-icon>
      <div class="min-w-0 flex-1 overflow-hidden flex justify-end">
        ${diff ? html`<branch-indicator class="block min-w-0 max-w-full" .currentBranch=${diff.files.branch ?? null}></branch-indicator>` : nothing}
      </div>
    `;
  }
}

/** The main area's tabs of session `sessionId`: its Chat, then those its kind names (the Chat alone until the app knows its kind). */
function sessionTabs(app: AppStore, sessionId: string): string[] {
  const main = app.sessionCache.get(sessionId)?.views?.main ?? [];
  return ["session", ...main.filter((name) => name !== "session")];
}

/**
 * Pins in the Inspector the views the session's kind names, as `{ view, sessionId }`, until released: those with a
 * renderer, followed as the session's kind arrives (a session not loaded yet) and as renderers come and go.
 */
function pinKindViews(app: AppStore, sessionId: string): Disposer {
  const held = new Map<string, Disposer>();
  const follow = () => {
    const names = (app.sessionCache.get(sessionId)?.views?.pinned ?? []).filter((name) => app.views.rendererFor({ view: name }));
    for (const [name, unpin] of held) {
      if (names.includes(name)) continue;
      unpin();
      held.delete(name);
    }
    for (const name of names) if (!held.has(name)) held.set(name, app.inspector.pin({ view: name, sessionId }));
  };
  follow();
  const unsubscribe = [app.sessionCache.subscribe(sessionId, follow), app.views.subscribe(follow)];
  return () => {
    for (const stop of unsubscribe) stop();
    for (const unpin of held.values()) unpin();
    held.clear();
  };
}

/**
 * Registers the session's Chat and Changes, each over its own session's state in the app, and a session's tabs: those
 * its kind declares. While its Chat is mounted in the main area (it always is, a session's first tab), its kind's views are pinned.
 */
export function registerSessionViews(views: ViewRegistry, app: AppStore): Disposer {
  const diffs = app.diffs;
  // The branch is the diff's, so it is shown, and the diff loaded, only where the session's Changes is a tab: a
  // session whose kind has no Changes usually has nothing to diff (a coordinator in a directory that is no repository).
  const toolbar: PanePresentation<SessionView | SessionChangesView>["toolbar"] = {
    mount(target, view) {
      const tools = target.ownerDocument.createElement("session-toolbar");
      tools.setAttribute("class", "flex min-w-0 flex-1 items-center gap-1.5");
      let used: { release: Disposer } | null = null;
      const follow = () => {
        const placement = app.sessionCache.get(view.sessionId)?.placement;
        const source = placement?.path ? { nodeId: placement.nodeId, path: placement.path } : null;
        if (!sameSource(tools.source, source)) tools.source = source;
        const changes = views.tabsFor(view).some((tab) => tab.view === "session-changes");
        if (changes && !used) {
          const { diff, release } = diffs.use(view.sessionId);
          used = { release };
          tools.diff = diff;
        } else if (!changes && used) {
          used.release();
          used = null;
          tools.diff = null;
        }
      };
      follow();
      const unsubscribe = [app.sessionCache.subscribe(view.sessionId, follow), views.subscribe(follow)];
      target.append(tools);
      return {
        // The host mounts a view of another session anew, so an update is the same session's.
        update: () => {},
        dispose: () => {
          for (const stop of unsubscribe) stop();
          used?.release();
          tools.remove();
        },
      };
    },
  };
  const tabOf: TabOf = { type: "session", parameter: "sessionId" };
  const disposers = [
    views.declareTabs("session", (sessionId) => sessionTabs(app, String(sessionId))),
    views.register("session", {
      key: (view) => view.sessionId,
      tabOf,
      pane: {
        title: () => "Chat",
        description: () => "The session's conversation",
        icon: paneIcon(conversationIcon),
        toolbar,
        mount(target, view, context) {
          const pane = target.ownerDocument.createElement("session-chat-pane");
          pane.setAttribute("class", "block h-full min-h-0 min-w-0");
          pane.app = app;
          const chat = new ChatSession(app, view.sessionId);
          pane.session = chat.store;
          target.append(pane);
          // The Inspector is beside the main area: a session elsewhere (the modal, over another page) leaves it be.
          const unpin = context.container === "main" ? pinKindViews(app, view.sessionId) : () => {};
          return {
            // A new open of the session shows its conversation as it is.
            update: () => {},
            setVisible: (visible) => { pane.visible = visible; },
            subject: () => sessionSubject(app, chat.store.sessionId),
            dispose: () => {
              unpin();
              chat.dispose();
              pane.remove();
            },
          };
        },
      },
    }),
    views.register("session-changes", {
      key: (view) => view.sessionId,
      tabOf,
      pane: {
        title: () => "Changes",
        description: () => "The session's changes and review",
        icon: paneIcon(diffIcon),
        toolbar,
        mount(target, view, context) {
          const pane = target.ownerDocument.createElement("session-changes-pane");
          pane.setAttribute("class", "block h-full min-h-0 min-w-0");
          const { diff, release } = diffs.use(view.sessionId);
          pane.diff = diff;
          pane.diffStyle = app.diffStyle;
          pane.subjectChanged = () => context.subjectChanged();
          // Each open at a file reveals it, even the file revealed last.
          const open = (shown: SessionChangesView) => { if (shown.file) pane.reveal = { path: shown.file }; };
          open(view);
          target.append(pane);
          return {
            update: open,
            setVisible: (visible) => { pane.visible = visible; },
            subject: () => changesSubject(app, diff, pane.activeFile),
            dispose: () => {
              release();
              pane.remove();
            },
          };
        },
      },
    }),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}

declare global {
  interface HTMLElementTagNameMap {
    "session-chat-pane": SessionChatPane;
    "session-changes-pane": SessionChangesPane;
    "session-toolbar": SessionToolbar;
  }
}
