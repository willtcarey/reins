/**
 * Task Store
 *
 * SQLite-backed persistence for tasks.
 * Tasks represent units of work on a project. A task records where it started (its first run's branch and
 * commit), and has a branch of its own when its creator asked for one.
 */

import { getDb } from "./app-globals.js";

// ---- Types -----------------------------------------------------------------

export type TaskStatus = "open" | "closed";

/** A task is closed exactly while it has a `closed_at`; its status is derived from that. */
const STATUS_SQL = "CASE WHEN closed_at IS NULL THEN 'open' ELSE 'closed' END AS status";

export interface TaskRow {
  id: number;
  project_id: number;
  title: string;
  description: string | null;
  /** Its own branch, given at its creation; null: its sessions work on whatever is checked out. */
  branch_name: string | null;
  /** The branch its checkout was on when its first run started (`HEAD` when detached); null before that. */
  start_branch: string | null;
  /** What its changes are measured from: where its branch begins, else the commit its first run started on. */
  base_commit: string | null;
  /** Where its sessions start when nothing else places them (`inheritedSource`); null: its project's default source. */
  source_id: number | null;
  status: TaskStatus;
  created_at: string;
  updated_at: string;
  /** When the task last closed; null while open. */
  closed_at: string | null;
}

export interface TaskListItem extends TaskRow {
  /** Its source's node and path; null without a source of its own. */
  source_node_id: string | null;
  source_path: string | null;
  session_count: number;
  session_ids: string[];
}

// ---- CRUD ------------------------------------------------------------------

export function createTask(
  projectId: number,
  title: string,
  description: string | null,
  branchName: string | null,
  sourceId: number | null = null,
): TaskRow {
  const db = getDb();
  return db
    .query<TaskRow, [number, string, string | null, string | null, number | null]>(
      `INSERT INTO tasks (project_id, title, description, branch_name, source_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       RETURNING *, ${STATUS_SQL}`,
    )
    .get(projectId, title, description, branchName, sourceId)!;
}

/** Whether one of the project's tasks has the branch name. */
export function projectHasTaskBranch(projectId: number, branchName: string): boolean {
  return getDb().query("SELECT 1 FROM tasks WHERE project_id = ? AND branch_name = ?").get(projectId, branchName) !== null;
}

/** Whether the task's first run recorded where it started. */
export function taskStartRecorded(id: number): boolean {
  return getDb().query("SELECT 1 FROM tasks WHERE id = ? AND start_branch IS NOT NULL").get(id) !== null;
}

/** Records where the task started, once: its first run's branch, and its commit as the base its changes are
 * measured from unless it has one (where its branch begins). */
export function recordTaskStart(id: number, { branch, commit }: { branch: string; commit: string }): void {
  getDb().query("UPDATE tasks SET start_branch = ?, base_commit = COALESCE(base_commit, ?) WHERE id = ? AND start_branch IS NULL").run(branch, commit, id);
}

export function getTask(id: number): TaskRow | null {
  const db = getDb();
  return db.query<TaskRow, [number]>(`SELECT *, ${STATUS_SQL} FROM tasks WHERE id = ?`).get(id) ?? null;
}

export interface TaskListOptions {
  limit?: number;
  offset?: number;
  search?: string;
}

export function listTasks(
  projectId: number,
  status?: TaskStatus,
  options: TaskListOptions = {},
): TaskListItem[] {
  const db = getDb();
  const filters: string[] = [];
  const params: (number | string)[] = [projectId];
  if (status) filters.push(status === "closed" ? "t.closed_at IS NOT NULL" : "t.closed_at IS NULL");
  if (options.search?.trim()) {
    filters.push("(t.title LIKE ? OR t.description LIKE ?)");
    const pattern = `%${options.search.trim()}%`;
    params.push(pattern, pattern);
  }
  const filterSql = filters.length > 0 ? `AND ${filters.join(" AND ")}` : "";
  const rows = db
    .query<Omit<TaskListItem, "session_ids"> & { session_ids_json: string }, (number | string)[]>(
      `SELECT
         t.*,
         ${STATUS_SQL},
         src.node_id AS source_node_id,
         src.path AS source_path,
         COALESCE(sc.cnt, 0) AS session_count,
         COALESCE(sc.ids, '[]') AS session_ids_json
       FROM tasks t
       LEFT JOIN (
         SELECT task_id, COUNT(*) AS cnt,
                json_group_array(id) AS ids
         FROM sessions
         WHERE task_id IS NOT NULL AND background = 0
         GROUP BY task_id
       ) sc ON sc.task_id = t.id
       LEFT JOIN sources src ON src.id = t.source_id
       WHERE t.project_id = ? ${filterSql}
       ORDER BY t.closed_at IS NOT NULL, t.updated_at DESC
       ${options.limit === undefined ? "" : "LIMIT ? OFFSET ?"}`,
    )
    .all(...params, ...(options.limit === undefined ? [] : [options.limit, options.offset ?? 0]));

  return rows.map(({ session_ids_json, ...rest }) => ({
    ...rest,
    session_ids: JSON.parse(session_ids_json),
  }));
}

export function updateTask(
  id: number,
  updates: { title?: string; description?: string | null; base_commit?: string; source_id?: number | null },
): TaskRow | null {
  const db = getDb();
  const existing = getTask(id);
  if (!existing) return null;

  const title = updates.title ?? existing.title;
  const description = updates.description !== undefined ? updates.description : existing.description;
  const baseCommit = updates.base_commit !== undefined ? updates.base_commit : existing.base_commit;
  const sourceId = updates.source_id !== undefined ? updates.source_id : existing.source_id;

  db.query(
    `UPDATE tasks SET title = ?, description = ?, base_commit = ?, source_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`,
  ).run(title, description, baseCommit, sourceId, id);

  return getTask(id);
}

export function touchTask(id: number): void {
  const db = getDb();
  db.query("UPDATE tasks SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(id);
}

/**
 * Delete a task and all its associated sessions + messages.
 * Returns true if the task was found and deleted, false otherwise.
 */
export function deleteTask(id: number): boolean {
  const db = getDb();
  const task = getTask(id);
  if (!task) return false;

  const tx = db.transaction(() => {
    // Delete messages for all sessions belonging to this task
    db.query(
      `DELETE FROM session_messages WHERE session_id IN
       (SELECT id FROM sessions WHERE task_id = ?)`,
    ).run(id);
    // Delete sessions belonging to this task
    db.query("DELETE FROM sessions WHERE task_id = ?").run(id);
    // Delete the task itself
    db.query("DELETE FROM tasks WHERE id = ?").run(id);
  });
  tx();

  return true;
}

/**
 * Close or reopen a task: closing records `closed_at` (kept if already closed), reopening clears it.
 * Returns the updated row, or null if not found.
 */
export function setTaskStatus(id: number, status: TaskStatus): TaskRow | null {
  const db = getDb();
  const task = getTask(id);
  if (!task) return null;
  db.query(
    `UPDATE tasks SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
       closed_at = CASE WHEN ?1 = 'closed' THEN COALESCE(closed_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) END WHERE id = ?2`,
  ).run(status, id);
  return getTask(id);
}

/**
 * Get the IDs of all sessions belonging to a task.
 */
export function getTaskSessionIds(taskId: number): string[] {
  const db = getDb();
  const rows = db
    .query<{ id: string }, [number]>("SELECT id FROM sessions WHERE task_id = ?")
    .all(taskId);
  return rows.map((r) => r.id);
}
