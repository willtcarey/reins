/**
 * Project Store
 *
 * Holds the task collection and session list data for a single project. One instance per project,
 * lazily created by ProjectsStore.
 *
 * Activity state is NOT owned here — it lives in the shared SessionCache.
 * ProjectStore derives read-only activity selectors for rendering session-level dots.
 *
 * Components subscribe via `subscribe()` and read public state directly.
 */

import type { SessionMoveTargetView } from "@backend/routes/sessions.js";
import type { ProjectLocationsView, SessionListView as SessionListItem } from "@backend/models/sessions.js";
import type { TaskWithDiffStats as TaskListItem } from "@backend/models/tasks.js";
import { ReinsHttpError } from "@reins/client";
import type { TaskChanges, TaskCreation } from "@reins/sdk";
import { api } from "../api.js";
import type { ActivityState, CachedSession, SessionCache, SessionPatch } from "./session-cache.js";

export type ProjectStoreListener = () => void;

export type CachedSessionListItem = CachedSession & SessionListItem;

/** Whether the cached session is loaded enough to list. */
export function isSessionListItem(session: CachedSession): session is CachedSessionListItem {
  return session.createdAt != null &&
    session.updatedAt != null &&
    session.messageCount != null &&
    session.placement != null;
}

/** Pinned first, then the latest activity first. */
export function compareSessionListItems(a: SessionListItem, b: SessionListItem): number {
  const pinned = Number(b.pinnedAt !== null) - Number(a.pinnedAt !== null);
  if (pinned !== 0) return pinned;
  const updated = b.updatedAt.localeCompare(a.updatedAt);
  return updated !== 0 ? updated : b.id.localeCompare(a.id);
}

export interface SessionMetadataUpdate {
  name?: string | null;
  pinned?: boolean;
  archived?: boolean;
}

/** Optimistically marks an idle session read or unread, in `cache` and then on the server. */
export async function setSessionUnread(
  cache: SessionCache,
  session: CachedSession,
  unread: boolean,
): Promise<{ ok: true } | { error: string }> {
  const sessionId = session.id;
  if (session.activityState === "running") {
    return unread ? { error: "Running sessions cannot be marked unread" } : { ok: true };
  }

  const previousState = session.activityState;
  const nextState = unread ? "finished" : null;
  if (previousState === nextState) return { ok: true };
  cache.set(sessionId, { activityState: nextState });

  try {
    await api.sessions.setActivity(sessionId, { unread });
    return { ok: true };
  } catch (error) {
    if (cache.get(sessionId)?.activityState === nextState) cache.set(sessionId, { activityState: previousState });
    return { error: error instanceof ReinsHttpError ? `HTTP ${error.status}` : "Network error" };
  }
}

/** Optimistically renames, pins/unpins or archives/unarchives a session, in `cache` and then on the server. */
export async function updateSessionMetadata(
  cache: SessionCache,
  session: CachedSession,
  updates: SessionMetadataUpdate,
): Promise<{ ok: true } | { error: string }> {
  const sessionId = session.id;
  const optimisticAt = new Date().toISOString();
  const previous: SessionPatch = {};
  const optimistic: SessionPatch = {};
  if (updates.name !== undefined) {
    previous.name = session.name;
    optimistic.name = updates.name?.trim() || null;
  }
  if (updates.pinned !== undefined) {
    previous.pinnedAt = session.pinnedAt;
    optimistic.pinnedAt = updates.pinned ? optimisticAt : null;
  }
  if (updates.archived !== undefined) {
    previous.archivedAt = session.archivedAt;
    optimistic.archivedAt = updates.archived ? optimisticAt : null;
  }
  cache.set(sessionId, optimistic);

  const rollback = () => {
    const current = cache.get(sessionId);
    const patch: SessionPatch = {};
    if (updates.name !== undefined && current?.name === optimistic.name) {
      patch.name = previous.name;
    }
    if (updates.pinned !== undefined && current?.pinnedAt === optimistic.pinnedAt) {
      patch.pinnedAt = previous.pinnedAt;
    }
    if (updates.archived !== undefined && current?.archivedAt === optimistic.archivedAt) {
      patch.archivedAt = previous.archivedAt;
    }
    cache.set(sessionId, patch);
  };

  try {
    const data = await api.sessions.update(sessionId, updates);
    const confirmed: SessionPatch = {};
    if (updates.name !== undefined) confirmed.name = data.name;
    if (updates.pinned !== undefined) confirmed.pinnedAt = data.pinnedAt;
    if (updates.archived !== undefined) confirmed.archivedAt = data.archivedAt;
    cache.set(sessionId, confirmed);
    return { ok: true };
  } catch (error) {
    rollback();
    return { error: error instanceof ReinsHttpError ? `HTTP ${error.status}` : "Network error" };
  }
}

/** Every node the session can move to, eligible ones first, with why the others are not. */
export async function loadMoveTargets(sessionId: string): Promise<SessionMoveTargetView[] | { error: string }> {
  try {
    return await api.sessions.moveTargets(sessionId);
  } catch (error) {
    return { error: error instanceof ReinsHttpError ? error.message : "Network error" };
  }
}

/** Where a new session or task of the project can work: every node, with the paths the project used there. */
export async function loadProjectLocations(projectId: number): Promise<ProjectLocationsView["nodes"] | { error: string }> {
  try {
    return (await api.projects.locations(projectId)).nodes;
  } catch (error) {
    return { error: error instanceof ReinsHttpError ? error.message : "Network error" };
  }
}

/** Moves a session to `path` on node `nodeId`, caching the placement the server answers with. */
export async function moveSession(cache: SessionCache | null, sessionId: string, nodeId: string, path: string): Promise<{ ok: true } | { error: string }> {
  try {
    const placement = await api.sessions.move(sessionId, { nodeId, path });
    cache?.set(sessionId, { placement });
  } catch (error) {
    return { error: error instanceof ReinsHttpError ? error.message : "Network error" };
  }
  return { ok: true };
}

export class ProjectStore {
  readonly projectId: number;

  // ---- Public reactive state ------------------------------------------------

  /** Active tasks loaded for the normal project sidebar. */
  tasks: TaskListItem[] = [];
  /** IDs returned by the latest active project-session list. Metadata lives in SessionCache. */
  sessionIds: string[] = [];
  /** Task IDs whose session sublists have been explicitly loaded and should be refreshed. */
  loadedTaskSessionIds: Set<number> = new Set();
  loading = false;
  loaded = false;

  // ---- Private state --------------------------------------------------------

  private _sessionCache: SessionCache | null;
  private _sessionCacheUnsubscribe: (() => void) | null = null;
  private _listeners = new Set<ProjectStoreListener>();

  constructor(projectId: number, sessionCache: SessionCache | null = null) {
    this.projectId = projectId;
    this._sessionCache = sessionCache;
    this._sessionCacheUnsubscribe = sessionCache?.subscribeAll((sessionId) => {
      const session = sessionCache.get(sessionId);
      if (session?.projectId === this.projectId) this.notify();
    }) ?? null;
  }

  // ---- Subscription ---------------------------------------------------------

  subscribe(fn: ProjectStoreListener): () => void {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  private notify() {
    for (const fn of this._listeners) fn();
  }

  dispose(): void {
    this._sessionCacheUnsubscribe?.();
    this._sessionCacheUnsubscribe = null;
  }

  // ---- Task selectors -------------------------------------------------------

  findTask(taskId: number): TaskListItem | undefined {
    return this.tasks.find((task) => task.id === taskId);
  }

  // ---- Session selectors ----------------------------------------------------

  getSession(sessionId: string): CachedSession | undefined {
    const session = this._sessionCache?.get(sessionId);
    return session?.projectId === this.projectId ? session : undefined;
  }

  /** Active project scratch sessions, with pinned sessions above the recency order. */
  get sessions(): SessionListItem[] {
    return this.sessionIds.flatMap((sessionId) => {
      const session = this._sessionCache?.get(sessionId);
      return session && isSessionListItem(session) && session.archivedAt === null ? [session] : [];
    }).toSorted(compareSessionListItems);
  }

  /** Task sessions derived live from SessionCache for one task, ordered like the server list endpoint. */
  taskSessionsFor(taskId: number): SessionListItem[] {
    return (this._sessionCache?.entries() ?? [])
      .filter((session) => (
        session.projectId === this.projectId &&
        session.taskId === taskId &&
        session.archivedAt === null
      ))
      .filter(isSessionListItem)
      .toSorted(compareSessionListItems);
  }

  /** Running direct children already present in the loaded project/task session data. */
  runningChildSessionsFor(parentSessionId: string): SessionListItem[] {
    return (this._sessionCache?.entries() ?? [])
      .filter((session) => (
        session.projectId === this.projectId &&
        session.parentSessionId === parentSessionId &&
        session.activityState === "running"
      ))
      .filter(isSessionListItem)
      .toSorted(compareSessionListItems);
  }

  // ---- Activity selectors ---------------------------------------------------

  activityForSession(sessionId: string): ActivityState {
    return this._sessionCache?.get(sessionId)?.activityState ?? null;
  }

  activityForTask(taskId: number): ActivityState {
    return this.activityForSessions(
      (session) => session.projectId === this.projectId && session.taskId === taskId,
    );
  }

  /** Derive the project-level activity state from SessionCache project metadata. */
  get activityState(): ActivityState {
    return this.activityForSessions((session) => session.projectId === this.projectId);
  }

  private activityForSessions(predicate: (session: CachedSession) => boolean): ActivityState {
    let hasFinished = false;
    for (const session of this._sessionCache?.entries() ?? []) {
      if (!predicate(session)) continue;
      if (session.activityState === "running") return "running";
      if (session.activityState === "finished") hasFinished = true;
    }
    return hasFinished ? "finished" : null;
  }

  // ---- Actions --------------------------------------------------------------

  /** Optimistically mark an idle session read or unread. */
  async setSessionUnread(sessionId: string, unread: boolean): Promise<{ ok: true } | { error: string }> {
    const session = this.getSession(sessionId);
    if (!session || !this._sessionCache) return { error: "Session not found" };
    return setSessionUnread(this._sessionCache, session, unread);
  }

  /** Optimistically rename, pin/unpin, or archive/unarchive a session. */
  async updateSessionMetadata(sessionId: string, updates: SessionMetadataUpdate): Promise<{ ok: true } | { error: string }> {
    const session = this.getSession(sessionId);
    if (!session || !this._sessionCache) return { error: "Session not found" };
    return updateSessionMetadata(this._sessionCache, session, updates);
  }

  /** Every node, eligible move targets first, with why the others are not. */
  async loadMoveTargets(sessionId: string): Promise<SessionMoveTargetView[] | { error: string }> {
    return loadMoveTargets(sessionId);
  }

  /**
   * Move a session to `path` on node `nodeId`. The server answers with the session's placement there, which
   * is cached here (the `session_updated` broadcast also refreshes it).
   */
  async moveSession(sessionId: string, nodeId: string, path: string): Promise<{ ok: true } | { error: string }> {
    return moveSession(this._sessionCache, sessionId, nodeId, path);
  }

  /**
   * Fetch tasks and sessions for this project in parallel.
   */
  async fetchLists(): Promise<void> {
    this.loading = true;
    this.notify();

    try {
      const [tasksResult, sessionsResult] = await Promise.allSettled([
        api.tasks.list(this.projectId),
        api.sessions.listForProject(this.projectId),
      ]);

      if (tasksResult.status === "fulfilled") {
        this.tasks = tasksResult.value;
      }
      if (sessionsResult.status === "fulfilled") {
        const sessions = sessionsResult.value;
        this._sessionCache?.setMany(sessions);
        this.sessionIds = sessions.map((session) => session.id);
      }
      const allLoaded = [tasksResult, sessionsResult].every((result) => (
        result.status === "fulfilled" || result.reason instanceof ReinsHttpError
      ));
      if (allLoaded) {
        if (this.loadedTaskSessionIds.size > 0) {
          await Promise.all(
            [...this.loadedTaskSessionIds].map((taskId) => this.fetchTaskSessions(taskId)),
          );
        }
        this.loaded = true;
      }
    } catch {
      // silent — leave loaded as-is (false if first attempt)
    }

    this.loading = false;
    this.notify();
  }

  /** Update a task's title and/or description. */
  async updateTask(
    taskId: number,
    updates: TaskChanges,
  ): Promise<{ ok: true } | { error: string }> {
    try {
      await api.tasks.update(this.projectId, taskId, updates);
      return { ok: true };
    } catch (error) {
      return { error: error instanceof ReinsHttpError ? error.message : "Network error" };
    }
  }

  /** Delete a task. */
  async deleteTask(taskId: number): Promise<{ ok: true } | { error: string }> {
    try {
      await api.tasks.delete(this.projectId, taskId);
      return { ok: true };
    } catch (error) {
      return { error: error instanceof ReinsHttpError ? error.message : "Network error" };
    }
  }

  /** Generate a task from a freeform prompt; with `branch`, it gets a branch of its own; with `source`, its
   * sessions start there. */
  async generateTask(prompt: string, { branch = false, source }: TaskCreation = {}): Promise<{ ok: true } | { error: string }> {
    try {
      await api.tasks.generate(this.projectId, { prompt, ...(branch ? { branch } : {}), ...(source ? { source: { nodeId: source.nodeId, path: source.path } } : {}) });
      return { ok: true };
    } catch (error) {
      return { error: error instanceof ReinsHttpError ? error.message : "Network error" };
    }
  }

  /**
   * Fetch sessions for a specific task (for expanded task sublists).
   * Session metadata changes notify through SessionCache subscriptions; this
   * only notifies directly when the loaded state or task session ordering changes.
   */
  async fetchTaskSessions(taskId: number): Promise<void> {
    try {
      const sessions = await api.sessions.listForTask(taskId);
      const wasLoaded = this.loadedTaskSessionIds.has(taskId);
      const previousIds = this.taskSessionsFor(taskId).map((session) => session.id);
      this.loadedTaskSessionIds.add(taskId);
      this._sessionCache?.setMany(sessions);
      const nextIds = this.taskSessionsFor(taskId).map((session) => session.id);
      if (!wasLoaded || JSON.stringify(previousIds) !== JSON.stringify(nextIds)) {
        this.notify();
      }
    } catch {
      // silent
    }
  }
}
