/** Root application shell: lifecycle, route outlet, and global overlays. */

import { LitElement, html, type PropertyValues } from "lit";
import { customElement, query, state } from "lit/decorators.js";
import { AppRouteController } from "../controllers/app-route-controller.js";
import { BUILT_IN_EXTENSION_INFO, BUILT_IN_EXTENSIONS } from "../extensions/built-in.js";
import { api } from "../models/api.js";
import { AppStore } from "../models/stores/app-store.js";
import { FileBrowserStore } from "../models/stores/file-browser-store.js";
import { LauncherStore } from "../models/stores/launcher-store.js";
import { createReinsSdk, type SdkHost } from "../sdk-host/create-sdk.js";
import { SdkSessions } from "../sdk-host/sessions.js";
import { SdkUi } from "../sdk-host/ui.js";
import { Extensions } from "../extension-system/extensions.js";
import { SdkNodes, SdkProjects, SdkTasks } from "../sdk-host/projects.js";
import { AppClient } from "../models/ws-client.js";
import { mainViewOf, navigate, openSettings, renderRoutePage, settingsExtensionHash } from "../routing/app-router.js";
import { RoutedMainArea } from "../routing/main-area.js";
import { RoutedModal } from "../routing/modal.js";
import type { Route } from "../routing/router.js";
import type { CurrentView, Subject, SubjectTypes, View, Workspace } from "@reins/sdk";
import type { SourceDetail, OpenImageViewerDetail, OpenInBrowserDetail } from "./events.js";
import type { AppWorkspace } from "./app-workspace.js";
import type { ImageLightbox } from "./image-lightbox.js";
import type { WorkspaceModal } from "./workspace-modal.js";
import { registerNewSessionPage } from "./new-session-page.js";
import { registerChangesCommand, registerDiffFileTree } from "./changes/diff-file-tree.js";
import { openFilesOfShownSession } from "../models/open-file-requests.js";
import { closeTabsOnSourceChange } from "../models/inspector.js";
import { followPage } from "../models/notifications.js";
import { registerSessionViews } from "./session-views.js";
import type { Launcher } from "./launcher.js";
import { commandIcon, paneIcon } from "../ui/icons.js";
import "./file-browser/file-browser.js";
import "./file-browser/file-search.js";
import "./image-lightbox.js";
import "./launcher.js";
import "./workspace-modal.js";

@customElement("app-shell")
export class AppShell extends LitElement {
  override createRenderRoot() {
    return this;
  }

  private appStore = new AppStore(new AppClient(), undefined, BUILT_IN_EXTENSION_INFO);
  /** The main area is the workspace routes' page, which knows what the view it shows is about. */
  private mainArea = new RoutedMainArea(this.appStore.views, () => this.workspace);
  /** The modal container, over any page; its dialog knows what the view it shows is about. */
  private modal = new RoutedModal(this.appStore.views, () => this.modalElement);
  /** What each extension's SDK is built over. */
  private sdkSessions = new SdkSessions(this.appStore);
  private sdkHost: SdkHost = {
    app: this.appStore,
    sessions: this.sdkSessions,
    ui: new SdkUi(this.appStore.sessionCache, this.sdkSessions),
    projects: new SdkProjects(this.appStore.projectsStore),
    tasks: new SdkTasks(this.appStore.projectsStore),
    nodes: new SdkNodes(this.appStore.projectsStore),
    containers: {
      // The Inspector is under the modal: a view opened there (a file named in the modal's chat) closes the modal, so
      // the user sees it beside the page the modal was over.
      inspector: {
        open: (view) => {
          this.modal.close();
          this.appStore.inspector.open(view);
        },
        closeView: (view) => this.appStore.inspector.closeView(view),
      },
      main: this.mainArea,
      modal: this.modal,
    },
    http: api,
    socket: this.appStore.client,
    showSettings: (extension) => navigate(settingsExtensionHash(extension)),
  };
  private disposeSdk: Array<() => void> = [];
  /** The extensions' frontend parts, built in and added, as the server's report says they should be. */
  private extensions = new Extensions({
    host: this.appStore.extensionHost,
    sdkFor: (extension, scope) => createReinsSdk(extension, this.sdkHost, { scope }),
    addStyles: linkStylesheet,
    importModule: (url) => import(url),
    builtIns: BUILT_IN_EXTENSIONS,
    reserved: new Set(["app", "file-browser"]),
    report: (name, script, error) => {
      void api.installedExtensions.reportFrontend(name, { script, error })
        .catch((failure: unknown) => console.error(`Could not report how ${name}'s frontend loaded:`, failure));
    },
  });
  /** Counts report requests, so a late answer to an older one is dropped. */
  private extensionsRequest = 0;
  private fileBrowserStore: FileBrowserStore | null = null;
  private launcherStore = new LauncherStore({
    sources: this.appStore.launcher,
    commands: this.appStore.commands,
    commandIcon: paneIcon(commandIcon),
    openInModal: (view) => this.modal.open(view),
    context: async () => {
      const current = this.modal.current() ?? this.mainArea.current();
      const shown = current?.subject.find((subject): subject is Subject & { type: "session" } => subject.type === "session");
      return { current, session: shown ? await this.sdkSessions.get(shown.id).catch(() => null) : null };
    },
  });
  private unsubscribeStore: (() => void) | null = null;
  private stopNotifications: (() => void) | null = null;
  private routes = new AppRouteController(this, {
    onRouteChange: (route) => {
      this.currentRoute = route;
      this.modal.follow();
    },
  });

  @state() private currentRoute: Route = { name: "empty", params: {} };
  @state() private storeVersion = 0;
  @query("app-launcher") private launcher!: Launcher;
  /** The workspace routes' page: the main area's view, when it shows one. */
  @query("app-workspace") private workspace!: AppWorkspace | null;
  @query("image-lightbox") private imageLightbox!: ImageLightbox;
  @query("workspace-modal") private modalElement!: WorkspaceModal | null;

  /** Brings the extensions' frontend parts in line with the server's report. Without one, the built-in parts
   * are activated as if all were on, so the app works; the next report turns off what is off. */
  private syncExtensions(): void {
    // Only the latest request's report applies: an older one that answers later would undo a newer one.
    const request = ++this.extensionsRequest;
    void api.installedExtensions.list()
      .catch((error: unknown) => {
        console.error("Loading the server's extensions failed:", error);
        return [];
      })
      .then((report) => { if (request === this.extensionsRequest) return this.extensions.sync(report); });
  }

  override connectedCallback() {
    // The app's own views follow the main area through the SDK's workspace, as an extension would.
    const { workspace, sessions } = createReinsSdk({ name: "app", label: "Reins" }, this.sdkHost);
    // The Inspector is beside the main area, so what it shows follows the main area's view, not the modal's.
    const mainWorkspace = mainAreaWorkspace(workspace, this.mainArea);
    this.disposeSdk = [
      this.modal.onShow(() => this.requestUpdate()),
      registerSessionViews(this.appStore.views, this.appStore),
      registerNewSessionPage(this.appStore.views, this.appStore),
      registerDiffFileTree(this.appStore.views, mainWorkspace, this.appStore.diffs),
      registerChangesCommand(this.appStore.commands, workspace),
      openFilesOfShownSession(this.appStore.client, workspace, (source, file) => this.fileBrowserStore?.open(source, file)),
      // Before any extension listens: a view an extension opens for the new session in the same change is not closed.
      closeTabsOnSourceChange(mainWorkspace, sessions, this.appStore.inspector),
      this.launcherStore.followWorkspace(workspace),
      // Before the extensions load: their first items are then gathered before the Launcher first opens.
      this.launcherStore.followSources(),
      // A page registered or gone changes the title of the page shown.
      this.appStore.views.subscribe(() => this.updateDocumentTitle()),
      // Extensions load as the server's report says, at each connect (a server may have changed them while the
      // browser was away) and when the server says they changed: the user may have turned one off.
      this.appStore.client.onConnection((connected) => { if (connected) this.syncExtensions(); }),
      this.appStore.client.subscribe({ extensions_changed: () => this.syncExtensions() }),
      () => this.extensions.dispose(),
    ];
    // The file browser is app-shell's own overlay, not a registered extension, but it uses only the SDK.
    this.fileBrowserStore = new FileBrowserStore(createReinsSdk({ name: "file-browser", label: "File browser" }, this.sdkHost));
    super.connectedCallback();
    this.unsubscribeStore = this.appStore.subscribe(() => {
      this.storeVersion += 1;
      this.updateDocumentTitle();
    });
    this.routes.connect();
    // The server's `open_file` is dispatched on the document, outside any component.
    document.addEventListener("open-in-browser", this.handleOpenInBrowser);
    this.appStore.connect();
    this.stopNotifications = followPage(this.appStore.notifications, (url) => navigate(new URL(url, location.origin).hash || "#/"));
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.unsubscribeStore?.();
    document.removeEventListener("open-in-browser", this.handleOpenInBrowser);
    this.stopNotifications?.();
    this.stopNotifications = null;
    this.appStore.disconnect();
    this.launcherStore.dispose();
    this.fileBrowserStore?.dispose();
    this.fileBrowserStore = null;
    for (const dispose of this.disposeSdk) dispose();
    this.disposeSdk = [];
    this.appStore.dispose();
  }

  /**
   * The title of the view the main area shows alone, if any, after the activity across sessions. A tab's title
   * names the tab, not the page, so a session's Chat and Changes leave it out.
   */
  private updateDocumentTitle(): void {
    const { running, finished } = this.appStore.activitySummary;
    const view = mainViewOf(this.currentRoute);
    const alone = view && !this.appStore.views.rendererFor(view)?.tabOf;
    const context = this.workspace?.mainContext();
    const page = alone && context ? this.appStore.views.titleOf(view, context) : null;
    const name = page ? `${page} · REINS` : "REINS";
    if (running > 0) document.title = `(${running} running) ${name}`;
    else if (finished > 0) document.title = `(${finished} new) ${name}`;
    else document.title = name;
  }

  protected override updated(changed: PropertyValues): void {
    if (changed.has("currentRoute")) this.updateDocumentTitle();
    this.mainArea.changed();
  }

  private handleOpenInBrowser = (event: CustomEvent<OpenInBrowserDetail>) => {
    const { source, path, startLine, endLine, mode } = event.detail;
    this.fileBrowserStore?.open(source, { path, startLine, endLine, mode });
  };

  private handleOpenImageViewer = (event: CustomEvent<OpenImageViewerDetail>) => {
    this.imageLightbox?.show(event.detail);
  };

  override render() {
    void this.storeVersion;
    const store = this.appStore;
    const mainContent = renderRoutePage(this.currentRoute, { app: store, covered: this.modal.view != null });

    return html`
      <div
        class="h-dvh w-full flex flex-col bg-zinc-900 text-zinc-100 overflow-hidden"
        @open-launcher=${() => this.launcher?.open()}
        @open-file-search=${(event: CustomEvent<SourceDetail>) => this.fileBrowserStore?.openSearch(event.detail.source)}
        @open-file-browser=${(event: CustomEvent<SourceDetail>) => this.fileBrowserStore?.open(event.detail.source)}
        @open-image-viewer=${this.handleOpenImageViewer}
        @open-settings=${() => openSettings()}
        @main-view-change=${() => this.mainArea.changed()}
        @open-main-view=${(event: CustomEvent<View>) => this.mainArea.open(event.detail)}
      >
        ${!store.connected ? html`
          <div class="bg-yellow-800 text-yellow-200 text-xs text-center py-1">
            Connecting to server...
          </div>
        ` : ""}

        <div class="flex-1 min-h-0 min-w-0 overflow-hidden">${mainContent}</div>

        <app-launcher .store=${this.launcherStore}></app-launcher>
        <file-search .store=${this.fileBrowserStore}></file-search>
        <file-browser .store=${this.fileBrowserStore}></file-browser>
        <workspace-modal .app=${store} .modal=${this.modal}></workspace-modal>
        <image-lightbox></image-lightbox>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "app-shell": AppShell;
  }
}

/** `workspace` as the main area alone answers it: what the Inspector beside it follows, under any modal. */
function mainAreaWorkspace(workspace: Workspace, main: RoutedMainArea): Workspace {
  const currentSubject = <K extends keyof SubjectTypes>(type: K): SubjectTypes[K] | null => {
    const shown: CurrentView | null = main.current();
    const found = shown?.subject.find((subject): subject is Subject & { type: K; id: SubjectTypes[K] } => subject.type === type);
    return found ? found.id : null;
  };
  return { ...workspace, current: () => main.current(), currentSubject, onDidChange: (listener) => main.subscribe(listener) };
}

/** A `<link>` in the page's head for an added extension's scoped stylesheet; resolves once it loaded or failed
 * (logged), so the extension's views show either way. */
function linkStylesheet(name: string, url: string): Promise<() => void> {
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = url;
  link.dataset.reinsExtensionStyles = name;
  const loaded = new Promise<void>((resolve) => {
    link.addEventListener("load", () => resolve(), { once: true });
    link.addEventListener("error", () => {
      console.error(`The ${name} extension's stylesheet could not be loaded: ${url}`);
      resolve();
    }, { once: true });
  });
  document.head.append(link);
  return loaded.then(() => () => link.remove());
}
