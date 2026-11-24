import { describe, test, expect, beforeEach, afterEach, mock, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { findSource } from "../../node-store.js";
import { Sessions } from "../../models/sessions.js";
import { SEEDED_NODE_ID } from "../helpers/loopback-node.js";
import { useTestDb } from "../helpers/test-db.js";
import { useTestRepo } from "../helpers/test-repo.js";
import { localGit } from "../helpers/local-git.js";
import { stubRuntime, useLoopbackState } from "../helpers/app-state.js";
import { createProject, createSourceAt } from "../project-fixture.js";
import { createTask, getTask } from "../../task-store.js";
import { createSession, getSession, updateActivityState } from "../session-fixture.js";
import { ProjectModel } from "../../models/projects.js";
import { Nodes } from "../../models/nodes.js";
import { TaskSourceRefused, type CreateTaskParams } from "../../models/tasks.js";
import { openSessionRuntime } from "../../session-runtime/live.js";
import type { Broadcast, ServerMessage } from "../../models/broadcast.js";

describe("ProjectTasks", () => {
  let projectId: number;
  let broadcastSpy: ReturnType<typeof mock<(msg: ServerMessage) => void>>;
  let broadcast: Broadcast;
  let model: ProjectModel;

  useTestDb();
  const repo = useTestRepo();
  const loopback = useLoopbackState();

  beforeEach(() => {
    const project = createProject("Test Project", repo.dir, "main");
    projectId = project.id;
    broadcastSpy = mock<(msg: ServerMessage) => void>();
    broadcast = broadcastSpy;
    model = new ProjectModel(projectId, new Nodes(loopback.state, broadcast));
  });

  test("creates the task's row with no branch unless one is asked for", async () => {
    const params: CreateTaskParams = {
      title: "Add login page",
      description: "Build the login UI",
    };

    const task = await model.tasks().create(params);

    // DB row exists and has correct fields
    expect(task.id).toBeGreaterThan(0);
    expect(task.project_id).toBe(projectId);
    expect(task.title).toBe("Add login page");
    expect(task.description).toBe("Build the login UI");
    expect(task.status).toBe("open");
    expect(task.branch_name).toBeNull();
    expect(task.base_commit).toBeNull();
    expect(task.created_at).toBeTruthy();
    expect(task.updated_at).toBeTruthy();


    // DB row matches what getTask returns
    const fetched = getTask(task.id);
    expect(fetched).toEqual(task);
  });

  test("a task asked to have a branch gets one named from its title, made by no one yet", async () => {
    const task = await model.tasks().create({ title: "Fix broken tests", description: "", branch: true });

    expect(task.branch_name).toBe("task/fix-broken-tests");
    expect(await localGit(repo.dir).branchExists("task/fix-broken-tests")).toBe(false);
  });

  test("a branch name given is the task's branch", async () => {
    const task = await model.tasks().create({ title: "Some task", description: "", branch_name: "task/custom-name" });

    expect(task.branch_name).toBe("task/custom-name");
  });

  test("a branch name derived from the title that another of the project's tasks has gets a suffix; one given is kept", async () => {
    await model.tasks().create({ title: "My Feature", description: "", branch: true });

    const derived = await model.tasks().create({ title: "My Feature", description: "", branch: true });
    const given = await model.tasks().create({ title: "Again", description: "", branch_name: "task/my-feature" });

    expect(derived.branch_name).toStartWith("task/my-feature-");
    expect(given.branch_name).toBe("task/my-feature");
  });

  describe("a task's source", () => {
    const worktrees: string[] = [];
    afterEach(() => { for (const dir of worktrees.splice(0)) rmSync(dir, { recursive: true, force: true }); });
    const directory = () => {
      const dir = mkdtempSync(join(tmpdir(), "reins-task-source-"));
      worktrees.push(dir);
      return dir;
    };

    test("has none unless one is given", async () => {
      expect((await model.tasks().create({ title: "Here", description: "" })).source_id).toBeNull();
    });

    test("is given as a node and a path: a known location is that source", async () => {
      const known = createSourceAt(directory());

      const task = await model.tasks().create({ title: "Known", description: "", source: { nodeId: SEEDED_NODE_ID, path: `${known.path}/` } });

      expect(task.source_id).toBe(known.id);
    });

    test("a path not known yet is checked on its node and becomes one of the project's locations", async () => {
      const path = directory();

      const task = await model.tasks().create({ title: "New", description: "", source: { nodeId: SEEDED_NODE_ID, path } });

      expect(task.source_id).toBe(findSource(SEEDED_NODE_ID, path)!.id);
      expect(new Sessions(loopback.state, broadcast).locations(projectId).nodes.find(node => node.nodeId === SEEDED_NODE_ID)?.paths).toEqual([repo.dir, path]);
    });

    test("may be any directory, another project's checkout too", async () => {
      const otherPath = directory();
      createProject("Other", otherPath);

      const task = await model.tasks().create({ title: "Elsewhere", description: "", source: { nodeId: SEEDED_NODE_ID, path: otherPath } });

      expect(task.source_id).toBe(findSource(SEEDED_NODE_ID, otherPath)!.id);
    });

    test("is refused when it is not a directory or is on no known node; nothing is created", async () => {
      const create = (source: CreateTaskParams["source"]) => model.tasks().create({ title: "Refused", description: "", source });

      await expect(create({ nodeId: SEEDED_NODE_ID, path: "/nonexistent/reins-task-source" })).rejects.toThrow(TaskSourceRefused);
      await expect(create({ nodeId: "no-such-node", path: "/tmp" })).rejects.toThrow(TaskSourceRefused);
      expect(model.tasks().list()).toEqual([]);
    });
  });

  describe("changing a task's source", () => {
    test("names another directory, which is checked like a new one, or none; its sessions stay where they are", async () => {
      const worktree = mkdtempSync(join(tmpdir(), "reins-task-update-"));
      try {
        const task = await model.tasks().create({ title: "Moves", description: "" });
        const session = createSession("in-task", projectId, { agentRuntimeType: "pi", taskId: task.id });

        const moved = await model.tasks().update(task.id, { source: { nodeId: SEEDED_NODE_ID, path: worktree } });
        expect(moved?.source_id).toBe(findSource(SEEDED_NODE_ID, worktree)!.id);
        expect(getSession("in-task")?.source_id).toBe(session.source_id);
        await expect(model.tasks().update(task.id, { source: { nodeId: SEEDED_NODE_ID, path: "/nonexistent/reins-task-update" } })).rejects.toThrow(TaskSourceRefused);
        expect((await model.tasks().update(task.id, { source: null }))?.source_id).toBeNull();
        expect(broadcastSpy).toHaveBeenCalledWith({ type: "task_updated", projectId });
      } finally {
        rmSync(worktree, { recursive: true, force: true });
      }
    });
  });

  test("calls broadcast with task_updated", async () => {
    await model.tasks().create({ title: "Broadcast test", description: "" });

    expect(broadcastSpy).toHaveBeenCalledTimes(1);
    expect(broadcastSpy).toHaveBeenCalledWith({
      type: "task_updated",
      projectId,
    });
  });

  test("trims title and description", async () => {
    const task = await model.tasks().create({ title: "  Trimmed Title  ", description: "  Trimmed Desc  " });

    expect(task.title).toBe("Trimmed Title");
    expect(task.description).toBe("Trimmed Desc");
  });

  test("closing a task clears finished session activity but preserves running activity", () => {
    const task = createTask(projectId, "Close me", null, "task/close-me");
    createSession("finished-session", projectId, { agentRuntimeType: "pi", taskId: task.id });
    createSession("running-session", projectId, { agentRuntimeType: "pi", taskId: task.id });
    updateActivityState("finished-session", "finished");
    stubRuntime(loopback.state.process, "running-session");

    model.tasks().close(task.id);

    expect(getSession("finished-session")!.activity_state).toBeNull();
    expect(getSession("running-session")!.activity_state).toBe("running");
    expect(broadcastSpy).toHaveBeenCalledWith({ type: "task_updated", projectId });
    expect(broadcastSpy).toHaveBeenCalledWith({
      type: "session_updated",
      sessionId: "finished-session",
      projectId,
    });
  });

  test("does not delete a task while one of its sessions is running", async () => {
    const task = createTask(projectId, "Running", null, "task/node-running");
    createSession("node-active", projectId, { agentRuntimeType: "pi", taskId: task.id });
    stubRuntime(loopback.state.process, "node-active");

    await expect(model.tasks().delete(task.id, loopback.state.process)).rejects.toThrow("currently running");
    expect(getTask(task.id)).not.toBeNull();
    expect(getSession("node-active")!.activity_state).toBe("running");
  });

  test("deleting a task deletes its own branch, and no branch of a task without one", async () => {
    const git = localGit(repo.dir);
    await git.createBranch("task/owned", "main");
    await git.createBranch("task/unrelated", "main");
    const owned = createTask(projectId, "Owned", null, "task/owned");
    const branchless = createTask(projectId, "Branchless", null, null);

    await model.tasks().delete(owned.id, loopback.state.process);
    await model.tasks().delete(branchless.id, loopback.state.process);

    expect(await git.branchExists("task/owned")).toBe(false);
    expect(await git.branchExists("task/unrelated")).toBe(true);
  });

  test("deleting a task closes its sessions' live runtimes before their rows go", async () => {
    const task = createTask(projectId, "Deleted", null, "task/deleted");
    createSession("idle-session", projectId, { agentRuntimeType: "pi", taskId: task.id, modelProvider: "anthropic", modelId: "claude-sonnet-4-5" });
    const runtime = await openSessionRuntime(loopback.state.process, "idle-session");
    const rowAtClose: unknown[] = [];
    spyOn(runtime, "close").mockImplementation(async () => { rowAtClose.push(getSession("idle-session")?.id); });

    await model.tasks().delete(task.id, loopback.state.process);
    expect(rowAtClose).toEqual(["idle-session"]);
    expect(loopback.state.process.sessions.live.has("idle-session")).toBe(false);
    expect(getSession("idle-session")).toBeNull();
  });
});
