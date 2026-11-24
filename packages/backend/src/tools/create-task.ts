/**
 * Server side of the `create_task` agent tool (`ReinsToolCalls.createTask`).
 *
 * Creates a task in the calling session's project through the task model layer (its branch and source, when
 * given, and the WS broadcast). With a `prompt`, kicks off an initial session on the new task
 * (fire-and-forget): the task is returned immediately and the session runs in the background.
 */

import type { Models } from "../models/models.js";
import type { SessionModel } from "../models/session.js";
import { logger } from "../logger.js";

export interface TaskSessionStarter {
  startTaskSession(taskId: number, prompt: string): Promise<{ sessionId: string }>;
}

export interface CreateTaskScope {
  /** The calling session: the task is its project's (a session of no project cannot create tasks). */
  session: SessionModel;
  models: Models;
  /** When set, a prompt starts a session on the new task. */
  instance?: TaskSessionStarter;
}

/** What `create_task` asks for. `source`: where the task's sessions work, a path on a node (the calling session's
 * node when `nodeId` is left out). */
export interface CreateTaskInput { title: string; description: string; branchName?: string; source?: { nodeId?: string; path: string }; prompt?: string }
/** `task` is the created task row. `sessionStarting` is true when a prompt was given and a session was
 * started (fire-and-forget) on the task. */
export interface CreateTaskResult { task: { id: number; [field: string]: unknown }; sessionStarting: boolean }

/** Loads the project at call time so project path or base branch changes are picked up. */
export async function createTaskForSession(scope: CreateTaskScope, input: CreateTaskInput): Promise<CreateTaskResult> {
  const { projectId } = scope.session;
  if (projectId === null) throw new Error("This session has no project, and a task belongs to a project");
  const { source } = input;
  const task = await scope.models.project(projectId).tasks().create({
    title: input.title,
    description: input.description,
    branch_name: input.branchName,
    ...(source === undefined ? {} : { source: { nodeId: source.nodeId ?? scope.session.source.record.node_id, path: source.path } }),
  });
  // Fire-and-forget: intentionally not awaited — the tool returns task info immediately.
  const sessionStarting = Boolean(input.prompt && scope.instance);
  if (input.prompt && scope.instance) {
    void scope.instance.startTaskSession(task.id, input.prompt).catch((err: unknown) => {
      logger.error(`  Failed to start session for task ${task.id}:`, err);
    });
  }
  return { task: { ...task }, sessionStarting };
}
