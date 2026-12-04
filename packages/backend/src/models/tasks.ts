/**
 * Project Tasks
 *
 * Business logic for task lifecycle: creation, listing, update, and deletion.
 * Orchestrates store calls, branch-name derivation, the checkout's git (diff stats, deleting a branch)
 * and WebSocket broadcasts. A task's branch is made where its sessions work, by their runs
 * (Reins' own hook before a run, `sessions/hooks/task-branch.ts`), not here.
 *
 * Accessed via `ProjectModel.tasks()` — not constructed directly by callers.
 */

import {
  createTask,
  listTasks,
  getTask as storeGetTask,
  updateTask as storeUpdateTask,
  setTaskStatus,
  deleteTask as storeDeleteTask,
  getTaskSessionIds,
  projectHasTaskBranch,
  type TaskRow,
  type TaskListItem,
  type TaskListOptions,
  type TaskStatus,
} from "../task-store.js";
import { clearFinishedActivityForTasks, getSession } from "../session-store.js";
import { slugifyBranchName } from "../branch-name.js";
import type { Git, DiffStats } from "../git.js";
import type { Broadcast } from "./broadcast.js";
import { logger } from "../logger.js";
import { sessionActivity } from "./session-activity.js";
import type { ServerProcess } from "../state.js";
import { closeSessionRuntimes } from "../session-runtime/live.js";
import { RequestRefused } from "../errors.js";
import { CheckoutNotFoundError, ensureSource, resolveSource, SourceModel } from "./sources.js";
import { NodeNotFoundError, type Nodes } from "./nodes.js";

// ---------------------------------------------------------------------------
// Domain errors
// ---------------------------------------------------------------------------

export class TaskNotFoundError extends Error {
  constructor(message = "Task not found") { super(message); }
}

export class TaskHasActiveSessionsError extends Error {
  readonly activeCount: number;
  constructor(count: number) {
    super(`Cannot delete task: ${count} session(s) are currently running`);
    this.activeCount = count;
  }
}

/** A task cannot work where it is asked to; its message says why, to whoever asked (HTTP: 400). */
export class TaskSourceRefused extends RequestRefused {
  constructor(message: string) {
    super(message);
    this.name = "TaskSourceRefused";
  }
}

export interface CreateTaskParams {
  title: string;
  description: string;
  /** Where its sessions start when nothing else places them (`inheritedSource`): a node and a path there (a
   * directory not known yet is checked on its node, `ensureSource`). Left out, its project's default. */
  source?: { nodeId: string; path: string };
  /** Its own branch: its sessions work on it. */
  branch_name?: string;
  /** Give it a branch of its own named from its title, when `branch_name` is not given. */
  branch?: boolean;
}

/** What `ProjectTasks.update` changes; what it leaves out is kept. */
export interface TaskUpdate {
  title?: string;
  description?: string | null;
  base_commit?: string;
  /** A node and a path (`CreateTaskParams.source`), or null for none: its project's default source. */
  source?: { nodeId: string; path: string } | null;
}

export interface TaskWithDiffStats extends TaskListItem {
  diffStats: DiffStats | null;
}

// ---------------------------------------------------------------------------
// ProjectTasks
// ---------------------------------------------------------------------------

export class ProjectTasks {
  constructor(
    private projectId: number,
    private git: Git,
    private baseBranch: string,
    private nodes: Nodes,
  ) {}

  private get broadcast(): Broadcast { return this.nodes.broadcast; }

  /**
   * Create a task and broadcast it. Touches no checkout. It has a branch of its own when one is given or asked
   * for (`branch`: named from the title); its sessions then work on it (the Task branches extension makes it,
   * or adopts one of that name that exists, where they work). A name derived from the title that another of the
   * project's tasks has gets a suffix; a name given is kept, to adopt that branch. A source is checked first
   * (`ensureTaskSource`).
   */
  async create(params: CreateTaskParams): Promise<TaskRow> {
    const sourceId = params.source === undefined ? null : await this.ensureTaskSource(params.source);
    const given = params.branch_name?.trim();
    let branchName = given || (params.branch ? slugifyBranchName(params.title) : null);
    if (!given && branchName && projectHasTaskBranch(this.projectId, branchName)) branchName = `${branchName}-${Date.now().toString(36).slice(-4)}`;

    const task = createTask(this.projectId, params.title.trim(), params.description?.trim() || null, branchName, sourceId);
    this.broadcast({ type: "task_updated", projectId: this.projectId });
    return task;
  }

  /**
   * The ID of the source a task of the project may be given (`CreateTaskParams.source`), made if it is a new
   * location. Any directory may be one, another project's checkout too: whoever creates the task knows where its
   * work is. Throws `TaskSourceRefused` for an unknown node or a path that is not a directory there; a node that
   * cannot answer about a new location fails as it is.
   */
  async ensureTaskSource(location: { nodeId: string; path: string }): Promise<number> {
    try {
      return (await ensureSource(location.nodeId, location.path, this.nodes)).id;
    } catch (error) {
      if (error instanceof NodeNotFoundError || error instanceof CheckoutNotFoundError) throw new TaskSourceRefused(error.message);
      throw error;
    }
  }

  /**
   * Get a single task by ID. Returns null if not found or doesn't belong to this project.
   */
  get(taskId: number): TaskRow | null {
    const task = storeGetTask(taskId);
    if (!task || task.project_id !== this.projectId) return null;
    return task;
  }

  /**
   * List tasks for a project, optionally filtered by status.
   * Open tasks appear before closed ones, ordered by most recent update.
   */
  list(status?: TaskStatus): TaskListItem[] {
    return listTasks(this.projectId, status);
  }

  /**
   * List tasks for a project, optionally filtered by status, enriching open ones with diff stats.
   *
   * A task with a branch of its own is measured from `Git.diffBase`; one without, by the checkout's
   * changes since `Git.taskBase` of the commit it started on (none before its first run). Each is measured in its own source
   * when it has one, else in the project's default. Per-task errors (e.g. a missing
   * branch) are swallowed: the task is returned with `diffStats: null`.
   */
  async listWithDiffStats(
    status?: TaskStatus,
    options: TaskListOptions = {},
  ): Promise<TaskWithDiffStats[]> {
    const tasks = listTasks(this.projectId, status, options);

    return Promise.all(
      tasks.map(async (task) => {
        if (task.status !== "open") {
          return { ...task, diffStats: null };
        }
        // A task's own checkout holds its work: the changes since its start are measured there.
        const git = task.source_id === null ? this.git : new SourceModel(this.nodes.hub, resolveSource(task.source_id)).git;
        try {
          const diffStats = task.branch_name ? await git.getDiffStats(task.branch_name, this.baseBranch)
            : task.base_commit ? await git.getDiffStatsSince(await git.taskBase(task.base_commit, this.baseBranch))
            : null;
          return { ...task, diffStats };
        } catch {
          return { ...task, diffStats: null };
        }
      }),
    );
  }

  /**
   * Update a task's title, description, base commit or source (`ensureTaskSource`; null: none) and broadcast the
   * change. A new source moves no session: the task's next sessions start there (`inheritedSource`).
   *
   * Returns the updated row, or null if the task doesn't exist.
   */
  async update(taskId: number, { source, ...updates }: TaskUpdate): Promise<TaskRow | null> {
    if (!this.get(taskId)) return null;
    const sourceId = source === undefined ? undefined : source === null ? null : await this.ensureTaskSource(source);
    const updated = storeUpdateTask(taskId, { ...updates, ...(sourceId === undefined ? {} : { source_id: sourceId }) });
    if (updated) {
      this.broadcast({ type: "task_updated", projectId: this.projectId });
    }
    return updated;
  }

  /**
   * Close an open task and broadcast the change.
   * Throws if the task doesn't exist.
   */
  close(taskId: number): TaskRow {
    if (!this.get(taskId)) throw new TaskNotFoundError();
    const task = setTaskStatus(taskId, "closed");
    if (!task) throw new TaskNotFoundError();
    const clearedFinishedSessionIds = clearFinishedActivityForTasks([taskId]);
    this.broadcast({ type: "task_updated", projectId: this.projectId });
    for (const sessionId of clearedFinishedSessionIds) {
      this.broadcast({
        type: "session_updated",
        sessionId,
        projectId: this.projectId,
      });
    }
    return task;
  }

  /**
   * Reopen a closed task and broadcast the change. Throws if the task doesn't exist.
   */
  reopen(taskId: number): TaskRow {
    if (!this.get(taskId)) throw new TaskNotFoundError();
    const task = setTaskStatus(taskId, "open");
    if (!task) throw new TaskNotFoundError();
    this.broadcast({ type: "task_updated", projectId: this.projectId });
    return task;
  }

  /**
   * Delete a task, its sessions/messages, and remove its git branch if it has one. The counterpart to `create`.
   *
   * Throws if the task doesn't exist, doesn't belong to the project,
   * or has active sessions (`sessionActivity`). The sessions' live runtimes (`serverProcess`'s) are closed
   * before their rows go.
   */
  async delete(taskId: number, serverProcess: ServerProcess): Promise<void> {
    const task = this.get(taskId);
    if (!task) throw new TaskNotFoundError();

    const sessionIds = getTaskSessionIds(taskId);
    const activeSessions = sessionIds.filter((sid) => {
      const row = getSession(sid);
      return !!row && sessionActivity(row, serverProcess.sessions) !== "idle";
    });
    if (activeSessions.length > 0) {
      throw new TaskHasActiveSessionsError(activeSessions.length);
    }
    await closeSessionRuntimes(serverProcess, sessionIds);

    // Delete task (cascades sessions + messages in DB)
    const sources = this.nodes.watchSources();
    storeDeleteTask(taskId);
    sources.publishChanged();
    this.broadcast({ type: "task_updated", projectId: this.projectId });

    // Delete the git branch (best-effort — may fail if checked out)
    const branch = task.branch_name;
    if (!branch) return;
    try {
      const currentBranch = await this.git.getCurrentBranch();
      if (currentBranch === branch) {
        await this.git.checkoutBranch(this.baseBranch);
      }
      await this.git.deleteBranch(branch);
    } catch (err: any) {
      logger.warn(`  Could not delete branch ${branch}: ${err.message}`);
    }
  }
}
