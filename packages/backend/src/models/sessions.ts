/**
 * Sessions
 *
 * Business logic for session read/write operations: session views read from the server's rows and
 * session storage, submitting work to a session's live runtime on the server (ADR-029), abort and resume,
 * metadata updates, model changes and moves, and their broadcasts.
 */

import {
  getSession,
  listSessions,
  listSessionsWithActivity,
  updateActivityState,
  updateSessionMeta,
  updateSessionMetadata,
  type SessionMetadataUpdates,
  type SessionRow,
} from "../session-store.js";
import {
  countMessages,
  loadMessagePage,
  type PersistedMessage,
  type SessionMessagePage,
  type ClientPromptContent,
} from "../messages-store.js";
import {
  MAX_PROMPT_ATTACHMENT_BYTES,
  getSessionAttachment,
  storeSessionAttachment,
  type SessionAttachmentInfo,
} from "../session-attachments-store.js";
import type { Broadcast } from "./broadcast.js";
import { UploadedFile } from "./uploaded-file.js";
import { parseThinkingLevel } from "./model-settings.js";
import {
  buildSessionContextSnapshot,
  type SessionContextSnapshot,
} from "./session-context.js";
import { stripLeadingSkillBlocks } from "./skill.js";
import { getDb } from "../app-globals.js";
import { readPendingPiOperation, type PendingPiOperation } from "../pi/run-state.js";
import { DEFAULT_COMPACTION_SETTINGS } from "@taco-ai/pi-harness";
import { findPiModel } from "../pi/model-catalog.js";
import { createDbCredentialStore } from "../pi/credential-store.js";
import { getNode, getSource, listNodePathsForProject } from "../node-store.js";
import type { AppState, NodeHub, ServerProcess, SessionRuntime } from "../state.js";
import { sessionKindViews, type SessionKindViews } from "../sessions/session-kinds.js";
import { SessionModel } from "./session.js";
import { NodeNotFoundError, Nodes } from "./nodes.js";
import { CheckoutNotFoundError, ensureSource } from "./sources.js";
import { assertPlace, createSession, inheritedSource, SessionCreationRefused, resolveKindModel, type SessionRequest } from "../sessions/create-session.js";
import { sessionActivity } from "./session-activity.js";
import { latestSettlement, sessionRuns, type SessionWaitResult } from "../sessions/session-runs.js";
import { requestSessionMove, scheduleSessionMove, sessionMoveTargets, type SessionMoveTarget } from "../sessions/session-ownership.js";
import { closeSessionRuntime, liveSessionRuntime, withSessionRuntime } from "../session-runtime/live.js";
import { Notifications } from "../notifications/notifications.js";

export interface SetSessionModelParams {
  sessionId: string;
  runtimeType?: string;
  provider: string;
  modelId: string;
  thinkingLevel?: string;
  projectId?: number;
}

export class SessionNotFoundError extends Error {
  constructor(message = "Session not found") {
    super(message);
    this.name = "SessionNotFoundError";
  }
}

export class SessionAttachmentNotFoundError extends Error {
  constructor() {
    super("Attachment not found");
    this.name = "SessionAttachmentNotFoundError";
  }
}

export class SessionAttachmentPrunedError extends Error {
  constructor() {
    super("Attachment data has been pruned");
    this.name = "SessionAttachmentPrunedError";
  }
}

export class SessionAttachmentUploadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionAttachmentUploadError";
  }
}

const mib = (bytes: number) => bytes / (1024 * 1024);

/** The most a prompt's or steer's content may take, the UTF-8 bytes of its JSON (`promptContentBytes`): a
 * sanity bound on one submission, refused before it reaches the runtime. */
export const MAX_PROMPT_CONTENT_BYTES = 8 * 1024 * 1024;
/** Prompt content's size as `MAX_PROMPT_CONTENT_BYTES` counts it. */
function promptContentBytes(content: readonly unknown[]): number {
  return Buffer.byteLength(JSON.stringify(content), "utf8");
}

/** Prompt or steer content larger than a submission may carry (`MAX_PROMPT_CONTENT_BYTES`). */
export class PromptTooLargeError extends Error {
  constructor(bytes: number) {
    super(`Prompt too large: ${mib(bytes).toFixed(1)} MiB of content; the most a prompt can carry is ${mib(MAX_PROMPT_CONTENT_BYTES)} MiB`);
    this.name = "PromptTooLargeError";
  }
}

export interface SessionView {
  id: string;
  /** Null for a session of no project. */
  projectId: number | null;
  taskId: number | null;
  parentSessionId: string | null;
  name: string | null;
  createdAt: string;
  updatedAt: string;
  activityState: SessionRow["activity_state"];
  placement: SessionPlacementView;
  pinnedAt: string | null;
  archivedAt: string | null;
  /** The backend extension that started it, or null. */
  sourceExtension: string | null;
  /** How it runs (`SessionInfo.kind`). */
  kind: string;
  /** The tabs its kind declares; none when its kind is not registered now. */
  views: SessionKindViews;
}

/**
 * Where the session runs: `nodeId`/`nodeName` are the node of its source, `available` whether that node
 * is connected (a run's checkout and tool calls wait while it is not), `removed` whether it was removed (the session takes no
 * work until it is moved), `path` its checkout's path on that node.
 */
export interface SessionPlacementView {
  available: boolean;
  removed: boolean;
  nodeId: string;
  nodeName: string;
  path: string;
}

/** Input submitted to a session: admitted by Pi under `clientId` (its `reinsId`, so a replay converges).
 * `sourceSessionId`: the session an addressed steer comes from; `sourceExtension`: the backend extension a
 * prompt or steer comes from. Both go into the input's metadata. */
export interface SessionSubmission {
  op: "prompt" | "steer";
  content: ClientPromptContent;
  clientId: string;
  sourceSessionId?: string;
  sourceExtension?: string;
  /** Where its hidden blocks begin in `content` (the chat collapses them), and their label: `metadata.details`. */
  details?: { start: number; label: string | null };
  /** What else the input carries (an extension's own keys), kept in its metadata beside Reins' keys. */
  metadata?: Record<string, unknown>;
}

function toPlacementView(row: SessionRow, nodes: Pick<NodeHub, "get">): SessionPlacementView {
  const source = getSource(row.source_id);
  const nodeId = source?.node_id ?? "unknown";
  const node = getNode(nodeId);
  return {
    available: nodes.get(nodeId).connected,
    removed: node?.removedAt != null,
    nodeId,
    nodeName: node?.name ?? nodeId,
    path: source?.path ?? "",
  };
}

export interface SessionDetailView extends SessionView {
  /** A background session: the browser keeps it out of its session lists and activity badges. */
  background: boolean;
  pendingOperation: Pick<PendingPiOperation, "kind"> | null;
  messageCount: number;
  runtimeType?: string;
  state: {
    model: { provider: string; id: string } | null;
    thinkingLevel: string;
  };
}

export interface SessionListView extends SessionView {
  messageCount: number;
  firstMessage: string | null;
}

export interface SessionAttachmentBytes {
  data: Buffer;
  mimeType: string;
}

interface TextBlock {
  type: "text";
  text: string;
  [key: string]: unknown;
}

function isTextBlock(value: unknown): value is TextBlock {
  if (typeof value !== "object" || value === null) return false;
  return "type" in value && value.type === "text" && "text" in value && typeof value.text === "string";
}

/** What session views read from the app: its nodes' connections and its extensions' kinds. */
type ViewSource = Pick<AppState, "nodes" | "extensions">;

function toSessionView(row: SessionRow, app: ViewSource): SessionView {
  return {
    id: row.id,
    projectId: row.project_id,
    taskId: row.task_id,
    parentSessionId: row.parent_session_id,
    name: row.name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    activityState: row.activity_state,
    placement: toPlacementView(row, app.nodes),
    pinnedAt: row.pinned_at,
    archivedAt: row.archived_at,
    sourceExtension: row.source_extension,
    kind: row.kind,
    views: sessionKindViews(row.kind, name => app.extensions.host.sessionKind(name)),
  };
}

/** The browser sees a pending operation's kind (the Resume button). */
function pendingOperationView(operation: PendingPiOperation | null): SessionDetailView["pendingOperation"] {
  return operation && { kind: operation.kind };
}

function toSessionListView(row: SessionRow, app: ViewSource): SessionListView {
  return {
    ...toSessionView(row, app),
    messageCount: row.message_count ?? 0,
    firstMessage: row.first_message ?? null,
  };
}

/**
 * Strip leading `<skill>` blocks from a user message's visible text so
 * historical messages don't render walls of hoisted skill content. The
 * expanded form stays in the DB for runtime replay / compaction.
 */
function strippedTextBlock(content: readonly unknown[]): { index: number; block: TextBlock; text: string } | null {
  const index = content.findIndex(isTextBlock);
  if (index < 0) return null;
  const block = content[index];
  if (!isTextBlock(block)) return null;
  const text = stripLeadingSkillBlocks(block.text);
  if (text === block.text) return null;
  return { index, block, text: text ?? block.text };
}

function stripPersistedUserSkillBlocks(msg: PersistedMessage): PersistedMessage {
  if (msg.role !== "user") return msg;
  const stripped = strippedTextBlock(msg.content);
  if (!stripped) return msg;
  const content = msg.content.slice();
  content[stripped.index] = { ...stripped.block, text: stripped.text };
  return { ...msg, content };
}

/**
 * Submits input to the session's live runtime (opened from its rows if it has none) and resolves once
 * Pi committed it under `clientId`: a prompt's run then proceeds in the background, a steer is queued on
 * the lane. A session's submissions apply one at a time in arrival order (its chain is entered as this is
 * called). A replay under the same clientId converges on the admitted input and resolves again. A node
 * that is offline does not hold admission up (a run waits for it at its first request), except to
 * expand a skill only the checkout has. It needs only the process, so a runtime submits too (a child's
 * report to its parent, with or without an app). Throws `PromptTooLargeError` at once and what opening
 * the runtime throws (`SessionNotFoundError`, `SourceNotFoundError`, `SessionNodeRemovedError`) before
 * anything is submitted, and rejects with what admission throws.
 */
export async function submitToSession(serverProcess: ServerProcess, sessionId: string, input: SessionSubmission): Promise<void> {
  const { content } = input;
  const bytes = promptContentBytes(content);
  if (bytes > MAX_PROMPT_CONTENT_BYTES) throw new PromptTooLargeError(bytes);
  const metadata = {
    ...input.metadata,
    ...(input.sourceSessionId ? { sourceSessionId: input.sourceSessionId } : {}),
    ...(input.sourceExtension ? { sourceExtension: input.sourceExtension } : {}),
    ...(input.details ? { details: { label: input.details.label, start: input.details.start } } : {}),
  };
  const options = { reinsId: input.clientId, ...(Object.keys(metadata).length > 0 ? { metadata } : {}) };
  await inSessionRuntime(serverProcess, sessionId, async runtime => {
    if (input.op === "prompt") await runtime.prompt(content, options);
    else await runtime.steer(content, options);
  });
}

/** Runs `use` on the session's live runtime (`withSessionRuntime`) once the session's earlier submissions
 * are done (`inSessionOrder`). */
function inSessionRuntime<T>(serverProcess: ServerProcess, sessionId: string, use: (runtime: SessionRuntime) => Promise<T>): Promise<T> {
  return inSessionOrder(serverProcess, sessionId, () => withSessionRuntime(serverProcess, sessionId, use));
}

/** Where a new session of a project can work: every node not removed, with the paths the project's
 * sessions used there (the latest first; its default source too), and where it works when none is chosen
 * (`inheritedSource`). */
export interface ProjectLocationsView {
  default: { nodeId: string; path: string };
  nodes: Array<{ nodeId: string; name: string; connected: boolean; paths: string[] }>;
}

/** Runs `work` once the session's earlier submissions are done (`OpenSessions.submissions`). Enters the
 * chain synchronously, so calls apply in the order they were made. */
function inSessionOrder<T>(serverProcess: ServerProcess, sessionId: string, work: () => Promise<T>): Promise<T> {
  const chains = serverProcess.sessions.submissions;
  const run = (chains.get(sessionId) ?? Promise.resolve()).then(work);
  const tail = run.then(() => undefined, () => undefined);
  chains.set(sessionId, tail);
  void tail.then(() => { if (chains.get(sessionId) === tail) chains.delete(sessionId); });
  return run;
}

export class Sessions {
  constructor(
    /** Views report whether a session's node is connected; work goes to the process's live runtimes. */
    private readonly state: AppState,
    private readonly broadcast: Broadcast,
  ) {}

  private get nodes(): Pick<NodeHub, "get"> { return this.state.nodes; }

  private listView = (row: SessionRow) => toSessionListView(row, this.state);

  /**
   * Creates a session as a client asks for one (an HTTP request, a script's `sessions.start`, an extension's
   * `reins.sessions.start`): everything is checked before anything is kept, cheap checks first (a blank
   * title, the project and the task, a model (given, or its kind's) the catalog does not have), then the location, made a source
   * if it is new (so a refused request leaves no source either), then the row (`createSession`). Throws
   * `SessionCreationRefused` for what the caller asked wrong (the router's 400); a node that cannot answer about a new
   * location fails as it is (the router's 503). It takes no prompt: a refused first prompt leaves the
   * session, to be prompted again or moved.
   */
  async create({ source, model, ...options }: SessionRequest): Promise<{ id: string }> {
    if (options.title !== undefined && !options.title.trim()) throw new SessionCreationRefused("A session's title must not be blank");
    assertPlace(options.projectId ?? null, options.taskId, source !== undefined || options.parentSessionId !== undefined);
    const checked = model ?? (options.kind === undefined ? undefined : resolveKindModel(this.state, options.kind));
    if (checked && !await findPiModel(createDbCredentialStore(this.state.process), checked.provider, checked.modelId)) {
      throw new SessionCreationRefused(`Model '${checked.modelId}' not found for provider '${checked.provider}'`);
    }
    const sourceId = source === undefined ? undefined : await this.requestedSource(source);
    return createSession(this.state, {
      ...options,
      ...(options.title === undefined ? {} : { title: options.title.trim() }),
      ...(model ? { model: { provider: model.provider, modelId: model.modelId }, thinkingLevel: model.thinkingLevel } : {}),
      ...(sourceId === undefined ? {} : { sourceId }),
    }, this.broadcast);
  }

  private async requestedSource(source: NonNullable<SessionRequest["source"]>): Promise<number> {
    if (typeof source === "number") {
      if (!getSource(source)) throw new SessionCreationRefused(`Source not found: ${source}`);
      return source;
    }
    try {
      return (await ensureSource(source.nodeId, source.path, new Nodes(this.state, this.broadcast))).id;
    } catch (error) {
      if (error instanceof NodeNotFoundError || error instanceof CheckoutNotFoundError) throw new SessionCreationRefused(error.message);
      throw error;
    }
  }

  /** Where a new session of the project (of `taskId`, a task of the project) can work, and works when none
   * is chosen. Throws `SessionCreationRefused` for a task of another project, as `create` does. */
  locations(projectId: number, taskId?: number): ProjectLocationsView {
    assertPlace(projectId, taskId, true);
    const fallback = inheritedSource(projectId, taskId);
    return {
      default: { nodeId: fallback.node_id, path: fallback.path },
      nodes: listNodePathsForProject(projectId).map(({ id, name, paths }) => ({ nodeId: id, name, connected: this.nodes.get(id).connected, paths })),
    };
  }

  /** Waits up to `timeoutMs` for the session's run to settle (`SessionRuns.waitForSettlement`). */
  waitForSettlement(sessionId: string, timeoutMs: number, options: { signal?: AbortSignal } = {}): Promise<SessionWaitResult> {
    return sessionRuns(this.state).waitForSettlement(sessionId, timeoutMs, options);
  }

  /** Submits input to the session's live runtime: `submitToSession`. */
  submit(sessionId: string, input: SessionSubmission): Promise<void> {
    return submitToSession(this.state.process, sessionId, input);
  }

  /**
   * Aborts the session's run in its live runtime at once (not ordered behind submissions), waiting for it
   * to stop: `{aborted: false}` when it has no live runtime or nothing is running (none is opened to
   * abort). Throws `SessionNotFoundError`.
   */
  async abort(sessionId: string): Promise<{ aborted: boolean }> {
    this.get(sessionId);
    const runtime = await liveSessionRuntime(this.state.process, sessionId);
    if (!runtime) return { aborted: false };
    const busy = runtime.isStreaming();
    await runtime.abort();
    return { aborted: busy };
  }

  /**
   * Drives the operation an interruption left pending in the session's storage, in its live runtime
   * (opened if needed): `{started: true}` while it is being driven (also when an input joined it first),
   * `{started: false}` when there is nothing to resume. Throws what opening the runtime throws
   * (`SessionNotFoundError`, `SourceNotFoundError`, `SessionNodeRemovedError`).
   */
  async resume(sessionId: string): Promise<{ started: boolean }> {
    // Not ordered behind submissions: a prompt that joins the pending operation first leaves it driven,
    // which reads as started.
    return { started: await withSessionRuntime(this.state.process, sessionId, runtime => runtime.resumePendingOperation()) };
  }

  /**
   * Compacts the session's context now, `instructions` focusing the summary, in its live runtime (opened
   * if needed) and in order with its submissions. Resolves once Pi accepted the compaction, which then
   * runs in the background: the session reads running until it ends. Throws what opening the runtime
   * throws (`SessionNotFoundError`, `SourceNotFoundError`, `SessionNodeRemovedError`), and
   * `CompactionRefusedError` while the session is running or has nothing to compact.
   */
  async compact(sessionId: string, options: { instructions?: string } = {}): Promise<void> {
    await inSessionRuntime(this.state.process, sessionId, runtime => runtime.compact(options));
  }

  /** Session `sessionId` as its node works with it; throws `SessionNotFoundError`. */
  get(sessionId: string): SessionModel {
    const row = getSession(sessionId);
    if (!row) throw new SessionNotFoundError(`Session not found: ${sessionId}`);
    return new SessionModel(row, this.nodes);
  }

  getDetail(sessionId: string): SessionDetailView | null {
    const row = getSession(sessionId);
    if (!row) return null;

    const messageCount = countMessages(sessionId);

    return {
      ...toSessionView(row, this.state),
      background: row.background === 1,
      messageCount,
      runtimeType: row.agent_runtime_type,
      pendingOperation: pendingOperationView(row.agent_runtime_type === "pi" && sessionActivity(row, this.state.process.sessions) === "idle"
        ? readPendingPiOperation(getDb(), sessionId)
        : null),
      state: {
        model: row.model_provider && row.model_id
          ? { provider: row.model_provider, id: row.model_id }
          : null,
        thinkingLevel: row.thinking_level,
      },
    };
  }

  async getContext(sessionId: string): Promise<SessionContextSnapshot | null> {
    const row = getSession(sessionId);
    if (!row) throw new SessionNotFoundError();
    if (!row.model_provider || !row.model_id || row.agent_runtime_type !== "pi") return null;

    const model = await findPiModel(createDbCredentialStore(this.state.process), row.model_provider, row.model_id);
    if (!model) return null;

    return buildSessionContextSnapshot(sessionId, {
      contextWindow: model.contextWindow,
      reserveTokens: DEFAULT_COMPACTION_SETTINGS.reserveTokens,
    });
  }

  getMessagePage(
    sessionId: string,
    limit: number,
    position: { beforeSeq?: number; afterSeq?: number } = {},
  ): SessionMessagePage | null {
    const row = getSession(sessionId);
    if (!row) return null;
    const page = loadMessagePage(sessionId, limit, position);
    const settlement = latestSettlement(sessionId);
    return {
      ...page,
      latestRunError: settlement?.status === "failed" ? settlement.error?.message ?? "Runtime response failed" : null,
      items: page.items.map((item) => ({ ...item, message: stripPersistedUserSkillBlocks(item.message) })),
    };
  }

  async uploadAttachments(sessionId: string, files: File[]): Promise<SessionAttachmentInfo[]> {
    const row = getSession(sessionId);
    if (!row) throw new SessionNotFoundError();
    if (files.length === 0) throw new SessionAttachmentUploadError("No files uploaded");

    const uploadedFiles = files.map((file) => new UploadedFile(file));

    let declaredTotalBytes = 0;
    for (const upload of uploadedFiles) {
      try {
        upload.assertSupportedImageAttachment();
      } catch (err) {
        const message = err instanceof Error ? err.message : "Invalid attachment";
        throw new SessionAttachmentUploadError(message);
      }
      declaredTotalBytes += upload.declaredByteSize;
      if (declaredTotalBytes > MAX_PROMPT_ATTACHMENT_BYTES) {
        throw new SessionAttachmentUploadError(`Attachments exceed ${MAX_PROMPT_ATTACHMENT_BYTES} byte prompt limit`);
      }
    }

    let actualTotalBytes = 0;
    const attachments: SessionAttachmentInfo[] = [];

    for (const upload of uploadedFiles) {
      try {
        const input = await upload.toImageAttachmentInput();
        actualTotalBytes += input.data.length;
        if (actualTotalBytes > MAX_PROMPT_ATTACHMENT_BYTES) {
          throw new Error(`Attachments exceed ${MAX_PROMPT_ATTACHMENT_BYTES} byte prompt limit`);
        }

        attachments.push(storeSessionAttachment(sessionId, input));
      } catch (err) {
        const message = err instanceof Error ? err.message : "Invalid attachment";
        throw new SessionAttachmentUploadError(message);
      }
    }

    return attachments;
  }

  getAttachmentBytes(sessionId: string, attachmentId: string): SessionAttachmentBytes {
    const row = getSession(sessionId);
    if (!row) throw new SessionNotFoundError();

    const attachment = getSessionAttachment(sessionId, attachmentId);
    if (!attachment) throw new SessionAttachmentNotFoundError();
    if (!attachment.data) throw new SessionAttachmentPrunedError();

    return { data: attachment.data, mimeType: attachment.mime_type };
  }

  listByProject(projectId: number): SessionListView[] {
    return listSessions({ projectId, taskId: null }).map(this.listView);
  }

  /** The sessions of no project the browser shows: not archived, not background. */
  listUnowned(): SessionListView[] {
    return listSessions({ projectId: null, includeTaskSessions: true }).map(this.listView);
  }

  listArchivedByProject(
    projectId: number,
    options: { limit?: number; offset?: number; search?: string } = {},
  ): SessionListView[] {
    return listSessions({
      projectId,
      includeTaskSessions: true,
      archived: "only",
      orderBy: "archived",
      ...options,
    }).map(this.listView);
  }

  listByTask(taskId: number, archived: "exclude" | "include" = "exclude"): SessionListView[] {
    return listSessions({ taskId, archived }).map(this.listView);
  }

  /** Whether the session's run is in progress now (`sessionActivity`). */
  running(row: SessionRow): boolean {
    return sessionActivity(row, this.state.process.sessions) === "running";
  }

  /** Sessions with activity (running, or unread), for initial activity snapshots
   * (`listSessionsWithActivity`). */
  activeSessions() {
    return listSessionsWithActivity().map((row) => ({
      id: row.id,
      projectId: row.project_id,
      taskId: row.task_id,
      activityState: row.activity_state,
    }));
  }

  updateActivityState(sessionId: string, activityState: "finished" | null): void {
    const row = getSession(sessionId);
    if (!row) throw new SessionNotFoundError();

    const persistedActivityState = updateActivityState(sessionId, activityState);
    if (persistedActivityState === undefined) return;

    this.broadcast({
      type: "session_updated",
      sessionId,
      projectId: row.project_id,
    });
  }

  updateMetadata(sessionId: string, updates: SessionMetadataUpdates): SessionView {
    const row = getSession(sessionId);
    if (!row) throw new SessionNotFoundError();

    const updated = updateSessionMetadata(sessionId, updates);
    if (!updated) throw new SessionNotFoundError();

    this.broadcast({
      type: "session_updated",
      sessionId,
      projectId: row.project_id,
    });
    return toSessionView(updated, this.state);
  }

  /** Set an idle session's unread state without disturbing active work. */
  setUnread(sessionId: string, unread: boolean): void {
    const row = getSession(sessionId);
    if (!row) throw new SessionNotFoundError();
    if (unread && row.activity_state === "running") {
      throw new Error("Running sessions cannot be marked unread");
    }

    const activityState = unread ? "finished" : null;
    if (row.activity_state === activityState || (!unread && row.activity_state === "running")) return;
    this.updateActivityState(sessionId, activityState);
    if (!unread) new Notifications(this.state.process).clearSession(sessionId);
  }


  /** Every node not removed, with the paths its project's sessions used there. */
  moveTargets(sessionId: string): SessionMoveTarget[] {
    const row = getSession(sessionId);
    if (!row) throw new SessionNotFoundError();
    return sessionMoveTargets(row);
  }

  /**
   * Moves the idle session to `path` on node `to.nodeId` (`ensureSource`: a location not known yet must be
   * a directory there): it is re-pointed at that source at once (see `requestSessionMove`), and its live
   * runtime, bound to the source it left, is closed, so its next submission opens it there. Returns the
   * session's placement; throws `SessionMoveConflict` while the session is busy, `NodeNotFoundError` for a
   * removed node, and what `ensureSource` throws.
   */
  async move(sessionId: string, to: { nodeId: string; path: string }): Promise<SessionPlacementView> {
    if (!getSession(sessionId)) throw new SessionNotFoundError();
    if (getNode(to.nodeId)?.removedAt) throw new NodeNotFoundError(to.nodeId);
    const nodes = new Nodes(this.state, this.broadcast);
    const source = await ensureSource(to.nodeId, to.path, nodes);
    const sources = nodes.watchSources();
    const moved = requestSessionMove(sessionId, source.id, this.state.process.sessions);
    if (!moved) throw new SessionNotFoundError();
    sources.publishChanged();
    if (moved.moved) await closeSessionRuntime(this.state.process, sessionId);
    const row = getSession(sessionId);
    if (!row) throw new SessionNotFoundError();
    this.broadcast({ type: "session_updated", sessionId, projectId: row.project_id });
    return toPlacementView(row, this.nodes);
  }

  /** The source the session moves to when its run ends (`moveWhenIdle`), if a move waits. */
  pendingMove(sessionId: string): number | undefined {
    return this.state.process.sessions.pendingMoves.get(sessionId);
  }

  /**
   * Moves the session as a script or extension asks (`reins.sessions.move`): to `path` on node `to.nodeId`
   * (`ensureSource`), at once when it is idle (as `move`), else when its run ends (`scheduleSessionMove`), so
   * a session can move itself from its own run. Throws `SessionNotFoundError`, `NodeNotFoundError` for a
   * removed node, and what `ensureSource` throws.
   */
  async moveWhenIdle(sessionId: string, to: { nodeId: string; path: string }): Promise<{ source: { nodeId: string; path: string }; whenRunEnds: boolean }> {
    if (!getSession(sessionId)) throw new SessionNotFoundError();
    if (getNode(to.nodeId)?.removedAt) throw new NodeNotFoundError(to.nodeId);
    const nodes = new Nodes(this.state, this.broadcast);
    const source = await ensureSource(to.nodeId, to.path, nodes);
    const sources = nodes.watchSources();
    const scheduled = scheduleSessionMove(sessionId, source.id, this.state.process.sessions);
    if (!scheduled) throw new SessionNotFoundError();
    sources.publishChanged();
    if (scheduled.moved) await closeSessionRuntime(this.state.process, sessionId);
    const row = getSession(sessionId);
    if (!row) throw new SessionNotFoundError();
    this.broadcast({ type: "session_updated", sessionId, projectId: row.project_id });
    return { source: { nodeId: source.record.node_id, path: source.path }, whenRunEnds: scheduled.whenRunEnds };
  }

  /**
   * Change the AI model for a session.
   *
   * In order with the session's submissions, from the moment it is called: the model is validated against
   * the server's catalog, then set through the session's live runtime (opened with the new model if
   * needed, so a lane Pi has not created yet, or one whose model is gone, is repaired), and only then
   * stored on the row. A failure is
   * this call's: the row keeps its model. Omitting the thinking level keeps Pi's. All session metadata
   * changes broadcast a generic session_updated event so clients can reload the canonical session state.
   */
  setModel(params: SetSessionModelParams): Promise<SessionRow> {
    // In order with the session's submissions from the moment it is called: validation waits its turn.
    return inSessionOrder(this.state.process, params.sessionId, async () => {
      const sessionRow = getSession(params.sessionId);
      if (!sessionRow || (params.projectId !== undefined && sessionRow.project_id !== params.projectId)) {
        throw new SessionNotFoundError();
      }

      const nextRuntimeType = params.runtimeType ?? sessionRow.agent_runtime_type;
      if (nextRuntimeType !== "pi") {
        throw new Error("Canonical sessions use the pi runtime");
      }
      const isRuntimeSwitch = nextRuntimeType !== sessionRow.agent_runtime_type;
      if (isRuntimeSwitch && countMessages(params.sessionId) > 0) {
        throw new Error("Session runtime can only be changed before any messages are sent");
      }

      if (!await findPiModel(createDbCredentialStore(this.state.process), params.provider, params.modelId)) {
        throw new Error(`Model '${params.modelId}' not found for provider '${params.provider}'`);
      }

      const liveThinkingLevel = params.thinkingLevel ? parseThinkingLevel(params.thinkingLevel) : null;
      const model = { provider: params.provider, modelId: params.modelId, ...(liveThinkingLevel ? { thinkingLevel: liveThinkingLevel } : {}) };
      await withSessionRuntime(this.state.process, params.sessionId, runtime => runtime.setModel(model), { model });

      updateSessionMeta(params.sessionId, {
        modelProvider: params.provider,
        modelId: params.modelId,
        thinkingLevel: liveThinkingLevel ?? sessionRow.thinking_level,
        agentRuntimeType: nextRuntimeType,
      });
      this.broadcast({
        type: "session_updated",
        sessionId: params.sessionId,
        projectId: sessionRow.project_id,
      });

      const updated = getSession(params.sessionId);
      if (!updated) throw new Error(`Session ${params.sessionId} not found after update`);
      return updated;
    });
  }
}
