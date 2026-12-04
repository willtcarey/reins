import type { SendAnimationSource } from "../helpers/chat-send-animation.js";
import type { ClientPromptContent } from "../models/chat-content.js";
import type { ModelSetting } from "@backend/settings-store.js";
import type { Project, Source, Task, View } from "@reins/sdk";
import type { FileView, FileViewerMode } from "./file-viewer/file-viewer.js";
import type { WorkspacePane } from "../models/workspace-pages.js";

/**
 * Shared custom event factories.
 *
 * Centralizes event names and payloads so renaming or changing the
 * shape is a compile-time error at every call site.
 */

// Augment the global event maps so addEventListener/removeEventListener
// are fully typed for our custom events — no `as EventListener` casts needed.
declare global {
  interface DocumentEventMap {
    "open-in-browser": CustomEvent<OpenInBrowserDetail>;
    "open-image-viewer": CustomEvent<OpenImageViewerDetail>;
    "open-launcher": CustomEvent<void>;
    "open-file-search": CustomEvent<SourceDetail>;
    "open-settings": CustomEvent<void>;
  }

  interface HTMLElementEventMap {
    "open-in-browser": CustomEvent<OpenInBrowserDetail>;
    "open-image-viewer": CustomEvent<OpenImageViewerDetail>;
    "open-launcher": CustomEvent<void>;
    "open-file-search": CustomEvent<SourceDetail>;
    "open-settings": CustomEvent<void>;
    "open-file-browser": CustomEvent<SourceDetail>;
    "file-select": CustomEvent<string>;
    "inspector-tab-focus": CustomEvent<string>;
    "inspector-tab-close": CustomEvent<string>;
    "file-viewer-mode-change": CustomEvent<FileViewerMode>;
    "open-in-inspector": CustomEvent<FileView>;
    "palette-alternate-confirm": CustomEvent<number>;
    "pane-select": CustomEvent<MainPaneSelectDetail>;
    "open-main-view": CustomEvent<View>;
    "reload-request": CustomEvent<void>;
    "rename-session": CustomEvent<RenameSessionDetail>;
    "move-session": CustomEvent<MoveSessionDetail>;
    "active-file-change": CustomEvent<string | null>;
    "active-item-change": CustomEvent<string>;
  }
}

function componentEvent<T>(type: string, detail: T) {
  return new CustomEvent<T>(type, { detail, bubbles: true, composed: true });
}

function componentSignal(type: string) {
  return new CustomEvent(type, { bubbles: true, composed: true });
}

/** The source the file browser is opened for: the viewed session's. */
export interface SourceDetail {
  source: Source;
}

export interface OpenInBrowserDetail extends SourceDetail {
  path: string;
  /** Optional 1-based start line to highlight and scroll to. */
  startLine?: number;
  /** Optional 1-based end line (inclusive) of the highlight range. */
  endLine?: number;
  /** Optional file browser tab to show after opening. */
  mode?: FileViewerMode;
}

/** Request to open a file in the file browser overlay. */
export function openInBrowserEvent(
  source: Source,
  path: string,
  options?: Omit<OpenInBrowserDetail, "source" | "path">,
) {
  return componentEvent<OpenInBrowserDetail>("open-in-browser", { source, path, ...options });
}

export interface OpenImageViewerDetail {
  src: string;
  alt?: string;
  title?: string;
}

/** Request to open an image preview in the zoomable image viewer. */
export function openImageViewerEvent(detail: OpenImageViewerDetail) {
  return componentEvent("open-image-viewer", detail);
}

/** Request to open the Launcher (Cmd+K). */
export function openLauncherEvent() {
  return componentSignal("open-launcher");
}

/** Request to open the file-search palette. */
export function openFileSearchEvent(source: Source) {
  return componentEvent<SourceDetail>("open-file-search", { source });
}

/** Request to open the settings page. */
export function openSettingsEvent() {
  return componentSignal("open-settings");
}

/** The workspace drew again: what its main area shows, or what that is about, may have changed (`workspace.subscribe`). */
export function mainViewChangeEvent() {
  return componentSignal("main-view-change");
}

/** Request to open the file browser overlay. */
export function openFileBrowserEvent(source: Source) {
  return componentEvent<SourceDetail>("open-file-browser", { source });
}

export function inspectorTabFocusEvent(key: string) {
  return componentEvent("inspector-tab-focus", key);
}

export function inspectorTabCloseEvent(key: string) {
  return componentEvent("inspector-tab-close", key);
}

/** The file viewer's Code/Preview tab, chosen by the user. */
export function fileViewerModeChangeEvent(mode: FileViewerMode) {
  return componentEvent("file-viewer-mode-change", mode);
}

/** Request, from a file viewer outside the Inspector, to open its file there. */
export function openInInspectorEvent(view: FileView) {
  return componentEvent("open-in-inspector", view);
}

export interface MainPaneSelectDetail {
  pane: WorkspacePane;
}

/** Request to switch the workspace to another pane. */
export function paneSelectEvent(pane: WorkspacePane) {
  return componentEvent<MainPaneSelectDetail>("pane-select", { pane });
}

/** Request to show a view in the main area (a tab chosen, a page swiped to), as `workspace.open(view, { in: "main" })`. */
export function openMainViewEvent(view: View) {
  return componentEvent("open-main-view", view);
}

/** Request to reload the application. */
export function reloadRequestEvent() {
  return componentSignal("reload-request");
}

export function activeFileChangeEvent(path: string | null) {
  return componentEvent("active-file-change", path);
}

export function activeItemChangeEvent(id: string) {
  return componentEvent("active-item-change", id);
}

/** A session row chosen: its session opens in the main area, or in the modal (`in`). */
export function selectSessionEvent(sessionId: string, projectId?: number | null, container?: "modal") {
  return componentEvent("select-session", container ? { projectId, sessionId, in: container } : { projectId, sessionId });
}

export function newSessionEvent(projectId: number | null) {
  return componentEvent("new-session", { projectId });
}

export interface RenameSessionDetail {
  sessionId: string;
}

export function renameSessionEvent(sessionId: string) {
  return componentEvent<RenameSessionDetail>("rename-session", { sessionId });
}

export interface MoveSessionDetail {
  sessionId: string;
}

export function moveSessionEvent(sessionId: string) {
  return componentEvent<MoveSessionDetail>("move-session", { sessionId });
}

export function toggleTaskExpandEvent(taskId: number) {
  return componentEvent("toggle-expand", { taskId });
}

export function newTaskSessionEvent(projectId: number | null, taskId: number) {
  return componentEvent("new-task-session", { projectId, taskId });
}

export function editTaskEvent(projectId: number | null, task: Task) {
  return componentEvent("edit-task", { projectId, task });
}

export function requestDeleteTaskEvent(task: Task) {
  return componentEvent("delete-task", { task });
}

export function newTaskEvent(projectId: number | null) {
  return componentEvent("new-task", { projectId });
}

export function deleteTaskEvent(projectId: number | null, taskId: number) {
  return componentEvent("delete-task", { projectId, taskId });
}

export type ProjectEventName = "toggle-project" | "edit-project" | "delete-project";

export function projectEvent(name: ProjectEventName, project: Project) {
  return componentEvent(name, project);
}

export function projectCreatedEvent(project: Project) {
  return componentEvent("project-created", { project });
}

export function projectUpdatedEvent() {
  return componentSignal("project-updated");
}

export interface SaveTaskDetail {
  taskId: number;
  title: string;
  description: string | null;
  /** Where its next sessions start, when changed; null: the project's default checkout. */
  source?: { nodeId: string; path: string } | null;
}

export function saveTaskEvent(detail: SaveTaskDetail) {
  return componentEvent("save-task", detail);
}

export function cancelDeleteEvent() {
  return componentSignal("cancel-delete");
}

export function confirmDeleteEvent(taskId: number) {
  return componentEvent("confirm-delete", { taskId });
}

export function paletteQueryChangeEvent(query: string) {
  return componentEvent("query-change", query);
}

export function paletteConfirmEvent(index: number) {
  return componentEvent("confirm", index);
}

/** The palette's other action for an item (⌘/Ctrl+Enter), beside `confirm`. */
export function paletteAlternateConfirmEvent(index: number) {
  return componentEvent("palette-alternate-confirm", index);
}

export function paletteCloseEvent() {
  return componentSignal("close");
}

export interface ChatComposerSubmitDetail {
  content: ClientPromptContent;
  source: SendAnimationSource | null;
}

export function composerSubmitEvent(detail: ChatComposerSubmitDetail) {
  return componentEvent("composer-submit", detail);
}

export function composerStopEvent() {
  return componentSignal("composer-stop");
}

export interface SlashInsertDetail {
  /** The name of the accepted command or skill (without the leading `/`). */
  name: string;
}

export function slashInsertEvent(name: string) {
  return componentEvent<SlashInsertDetail>("slash-insert", { name });
}

export interface ModelSelectionDetail {
  runtimeType: string;
  provider: string;
  modelId: string;
}

export function modelSelectionChangeEvent(detail: ModelSelectionDetail) {
  return componentEvent("selection-change", detail);
}

export function thinkingChangeEvent(thinkingLevel: ModelSetting["thinkingLevel"]) {
  return componentEvent("thinking-change", { thinkingLevel });
}

export function clearModelSelectionEvent() {
  return componentSignal("clear");
}

export function treeFileClickEvent(path: string) {
  return componentEvent("tree-file-click", path);
}

export function treeDirToggleEvent(path: string) {
  return componentEvent("tree-dir-toggle", path);
}

export function fileSelectEvent(path: string) {
  return componentEvent("file-select", path);
}

export function tabChangeEvent(index: number) {
  return componentEvent("tab-change", index);
}

export function htmlPreviewEscapeEvent() {
  return componentSignal("html-preview-escape");
}

export interface ExpandDetail {
  filePath: string;
  hunkIndex: number;
}

export function diffExpandEvent(direction: "up" | "down", detail: ExpandDetail) {
  return componentEvent(direction === "up" ? "expand-up" : "expand-down", detail);
}
