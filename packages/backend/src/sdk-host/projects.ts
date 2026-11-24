/**
 * `projects` and `tasks` (docs/dev/server-sdk.md *Projects and tasks*), `reins.projects` and
 * `reins.tasks`, for an extension and an agent's script alike: any project or task, by its ID. What a
 * script leaves out is its session's (its project, its node); an extension names it.
 */

import { Type } from "@sinclair/typebox";
import type { ProjectInfo, ScriptNamespace, TaskInfo } from "@reins/sdk/server";
import { getProject, listProjects, type Project } from "../project-store.js";
import { getTask, type TaskRow } from "../task-store.js";
import { getSource } from "../node-store.js";
import { sdkMethod, type CallContext } from "./declaration.js";
import { LocationSchema, PlaceSchema, requestedSource } from "./nodes.js";

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

export const ProjectSchema = Type.Object({
  id: Type.Number(),
  name: Type.String(),
  baseBranch: Type.String({ description: "The branch its tasks' branches start from and its diffs compare with." }),
  defaultSource: Type.Union([LocationSchema, Type.Null()], { description: "Its default source: where it was created, where a new session of it works unless told otherwise." }),
  createdAt: Type.String(),
  lastOpenedAt: Type.String(),
});

const TaskStatusSchema = Type.Union([Type.Literal("open"), Type.Literal("closed")]);

export const TaskSchema = Type.Object({
  id: Type.Number(),
  projectId: Type.Number(),
  title: Type.String(),
  description: Type.Union([Type.String(), Type.Null()]),
  branchName: Type.Union([Type.String(), Type.Null()], { description: "Its own branch, given at its creation, which its sessions work on; null when it has none (they work on whatever is checked out)." }),
  startBranch: Type.Union([Type.String(), Type.Null()], { description: "The branch checked out when its first run started; null before that." }),
  baseCommit: Type.Union([Type.String(), Type.Null()], { description: "What its changes are measured from: where its branch begins, else the commit its first run started on." }),
  source: Type.Union([LocationSchema, Type.Null()], {
    description: "Where its sessions start when nothing else places them (a worktree, say); null: its project's default source.",
  }),
  status: TaskStatusSchema,
  closedAt: Type.Union([Type.String(), Type.Null()], { description: "When it was closed; null while it is open." }),
  createdAt: Type.String(),
  updatedAt: Type.String(),
});

const ProjectIdParam = Type.Union([Type.Number(), Type.Literal("current")], { description: "The project: the caller's when left out or \"current\"." });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function projectInfo(project: Project): ProjectInfo {
  return {
    id: project.id,
    name: project.name,
    baseBranch: project.base_branch,
    defaultSource: locationOf(project.default_source_id),
    createdAt: project.created_at,
    lastOpenedAt: project.last_opened_at,
  };
}

/** A source as scripts see it: where it is, not its ID. */
function locationOf(sourceId: number | null): { nodeId: string; path: string } | null {
  const source = sourceId === null ? null : getSource(sourceId);
  return source && { nodeId: source.node_id, path: source.path };
}

export function taskInfo(task: TaskRow): TaskInfo {
  return {
    id: task.id,
    projectId: task.project_id,
    title: task.title,
    description: task.description,
    branchName: task.branch_name,
    startBranch: task.start_branch,
    baseCommit: task.base_commit,
    source: locationOf(task.source_id),
    status: task.status,
    closedAt: task.closed_at,
    createdAt: task.created_at,
    updatedAt: task.updated_at,
  };
}

function projectRow(projectId: number): Project {
  const project = getProject(projectId);
  if (!project) throw new Error(`Project not found: ${projectId}`);
  return project;
}

function taskRow(taskId: number): TaskRow {
  const task = getTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  return task;
}

/** The ID of project `projectId`, the caller's by default; throws for a session of no project, and for an
 * extension that names none: tasks belong to projects. */
function projectIdOf(context: CallContext, projectId: number | "current" = "current"): number {
  if (projectId !== "current") return projectRow(projectId).id;
  if (context.caller.kind !== "session") throw new Error("An extension names the project: it has no calling session");
  const id = context.caller.session.projectId;
  if (id === null) throw new Error("This session has no project, and tasks belong to projects");
  return id;
}

/** The tasks of the project of task `taskId`, whichever project that is. */
function tasksOfTask(context: CallContext, taskId: number) {
  return context.models.project(taskRow(taskId).project_id).tasks();
}

// ---------------------------------------------------------------------------
// projects
// ---------------------------------------------------------------------------

const projectsList = sdkMethod({
  description: "List all projects.",
  params: [],
  returns: Type.Array(ProjectSchema),
  tags: ["projects", "list", "query", "read"],
  run: async () => listProjects().map(projectInfo),
});

const projectsGet = sdkMethod({
  description: "Get a project by ID. Throws if not found.",
  params: [{ name: "projectId", schema: Type.Number() }],
  returns: ProjectSchema,
  tags: ["projects", "get", "read", "lookup"],
  run: async (_context, projectId) => projectInfo(projectRow(projectId)),
});

const projectsCurrent = sdkMethod({
  description: "Get the current project (the one this session belongs to), or null for a session of no project. No ID needed.",
  params: [],
  returns: Type.Union([ProjectSchema, Type.Null()]),
  tags: ["projects", "current", "read", "self", "context"],
  async run(context) {
    if (context.caller.kind !== "session") throw new Error("projects.current is the calling session's project, and an extension has none");
    const { projectId } = context.caller.session;
    return projectId === null ? null : projectInfo(projectRow(projectId));
  },
});

const projectsCreate = sdkMethod({
  description:
    "Create a new project whose default source is `path` on node `nodeId` (default: the node this session runs on), a directory there. " +
    "Detects the default branch (main, master or develop) there if baseBranch is not given.",
  params: [
    { name: "name", schema: Type.String() },
    { name: "path", schema: Type.String() },
    { name: "baseBranch", schema: Type.String(), optional: true },
    { name: "nodeId", schema: Type.String(), optional: true },
  ],
  returns: ProjectSchema,
  tags: ["projects", "create", "write", "mutation"],
  async run(context, name, path, baseBranch, nodeId) {
    const node = nodeId ?? (context.caller.kind === "session" ? context.caller.session.source.record.node_id : undefined);
    if (!node) throw new Error("An extension names the project's node");
    return projectInfo(await context.models.projects.create({ name, path, nodeId: node, ...(baseBranch === undefined ? {} : { base_branch: baseBranch }) }));
  },
});

export const PROJECTS = {
  namespace: "projects",
  methods: { list: projectsList, get: projectsGet, create: projectsCreate, current: projectsCurrent },
  types: { Project: ProjectSchema },
} satisfies ScriptNamespace<CallContext>;

// ---------------------------------------------------------------------------
// tasks
// ---------------------------------------------------------------------------

const tasksList = sdkMethod({
  description: "List tasks of a project, the current one unless projectId names another. Open tasks appear before closed ones. Optionally filter by status.",
  params: [
    { name: "status", schema: TaskStatusSchema, optional: true },
    { name: "projectId", schema: ProjectIdParam, optional: true },
  ],
  returns: Type.Array(TaskSchema),
  tags: ["tasks", "list", "query", "read", "filter"],
  run: async (context, status, projectId) => context.models.project(projectIdOf(context, projectId)).tasks().list(status).map(taskInfo),
});

const tasksCurrent = sdkMethod({
  description: "Get the task for the current session. Returns null if this is a scratch session.",
  params: [],
  returns: Type.Union([TaskSchema, Type.Null()]),
  tags: ["tasks", "current", "read", "self", "context"],
  async run(context) {
    const projectId = projectIdOf(context);
    const taskId = context.caller.kind === "session" ? context.caller.session.taskId : null;
    const task = taskId === null ? null : context.models.project(projectId).tasks().get(taskId);
    return task && taskInfo(task);
  },
});

const tasksGet = sdkMethod({
  description: "Get a task by ID, of any project. Throws if not found.",
  params: [{ name: "taskId", schema: Type.Number() }],
  returns: TaskSchema,
  tags: ["tasks", "get", "read", "lookup"],
  run: async (_context, taskId) => taskInfo(taskRow(taskId)),
});

const TaskCreateOptionsSchema = Type.Object({
  source: Type.Optional(PlaceSchema),
});

const tasksCreate = sdkMethod({
  description: "Create a new task, in the current project unless projectId names another. No checkout is touched. " +
    "With branchName, the task has that branch of its own: before each run its sessions' checkout is put on it, made there (or adopted when it exists, there or on origin) if missing. Without, its sessions work on whatever is checked out. " +
    "With options.source (a git worktree or other checkout of the project: { nodeId?, path }, on the caller's node when nodeId is left out), its sessions start there instead of the project's default checkout; " +
    "a task meant to work in a worktree is created with it, not told to cd there. For a worktree made on its own branch, give that branch as branchName.",
  params: [
    { name: "title", schema: Type.String() },
    { name: "description", schema: Type.String() },
    { name: "branchName", schema: Type.String(), optional: true },
    { name: "projectId", schema: ProjectIdParam, optional: true },
    { name: "options", schema: TaskCreateOptionsSchema, optional: true },
  ],
  returns: TaskSchema,
  tags: ["tasks", "create", "write", "branch", "source", "worktree"],
  run: async (context, title, description, branchName, projectId, options) =>
    taskInfo(await context.models.project(projectIdOf(context, projectId)).tasks().create({
      title, description, branch_name: branchName,
      ...(options?.source === undefined ? {} : { source: requestedSource(context, options.source) }),
    })),
});

const tasksUpdate = sdkMethod({
  description: "Update a task's title, description, baseCommit and/or source, in any project. Throws if the task is not found. " +
    "source ({ nodeId?, path }, on the caller's node when nodeId is left out; null for none, the project's default) is where its next sessions start; its sessions already made stay where they are.",
  params: [
    { name: "taskId", schema: Type.Number() },
    {
      name: "updates",
      schema: Type.Object({
        title: Type.Optional(Type.String()),
        description: Type.Optional(Type.String()),
        baseCommit: Type.Optional(Type.String()),
        source: Type.Optional(Type.Union([PlaceSchema, Type.Null()])),
      }),
    },
  ],
  returns: TaskSchema,
  tags: ["tasks", "update", "write", "edit", "baseCommit", "base", "commit", "source", "worktree"],
  async run(context, taskId, { title, description, baseCommit, source }) {
    const task = await tasksOfTask(context, taskId).update(taskId, {
      ...(title === undefined ? {} : { title }),
      ...(description === undefined ? {} : { description }),
      ...(baseCommit === undefined ? {} : { base_commit: baseCommit }),
      ...(source === undefined ? {} : { source: source && requestedSource(context, source) }),
    });
    if (!task) throw new Error(`Task not found: ${taskId}`);
    return taskInfo(task);
  },
});

const tasksClose = sdkMethod({
  description: "Close an open task, of any project. Throws if the task is not found.",
  params: [{ name: "taskId", schema: Type.Number() }],
  returns: TaskSchema,
  tags: ["tasks", "close", "write", "status"],
  run: async (context, taskId) => taskInfo(tasksOfTask(context, taskId).close(taskId)),
});

const tasksReopen = sdkMethod({
  description: "Reopen a closed task, of any project. Throws if the task is not found.",
  params: [{ name: "taskId", schema: Type.Number() }],
  returns: TaskSchema,
  tags: ["tasks", "reopen", "write", "status"],
  run: async (context, taskId) => taskInfo(tasksOfTask(context, taskId).reopen(taskId)),
});

export const TASKS = {
  namespace: "tasks",
  methods: { list: tasksList, current: tasksCurrent, get: tasksGet, create: tasksCreate, update: tasksUpdate, close: tasksClose, reopen: tasksReopen },
  types: { Task: TaskSchema, TaskCreateOptions: TaskCreateOptionsSchema },
} satisfies ScriptNamespace<CallContext>;
