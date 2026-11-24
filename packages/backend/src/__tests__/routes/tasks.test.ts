import { describe, test, expect, beforeEach } from "bun:test";
import { useTestDb } from "../helpers/test-db.js";
import { makeRequest } from "../helpers/request.js";
import { createAppState, stubRuntime, useLoopbackState } from "../helpers/app-state.js";
import { useTestRepo, createTestRepo, commitFile, git } from "../helpers/test-repo.js";
import { buildRouter } from "../../routes/index.js";
import { createProject } from "../project-fixture.js";
import { createTask, getTask, recordTaskStart, setTaskStatus } from "../../task-store.js";
import { localGit } from "../helpers/local-git.js";
import { createSession, updateSessionMetadata } from "../session-fixture.js";
import { getSession } from "../../session-store.js";
import { fauxAssistantMessage, fauxProvider, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { registerPiProvider, unregisterPiProvider } from "../../pi/factory.js";
import { openSessionRuntime } from "../../session-runtime/live.js";
import { setApiKeyCredential } from "../../auth-credentials-store.js";
import { setSetting } from "../../settings-store.js";
import { getDb } from "../../app-globals.js";
import { findSource, upsertSource } from "../../node-store.js";
import { SEEDED_NODE_ID } from "../helpers/loopback-node.js";

describe("task routes", () => {
  let state: ReturnType<typeof createAppState>;
  let router: ReturnType<typeof buildRouter>;
  let projectId: number;

  useTestDb();
  const repo = useTestRepo();
  const loopback = useLoopbackState();

  beforeEach(() => {
    state = loopback.state;
    router = buildRouter();
    const p = createProject("Test Project", repo.dir);
    projectId = p.id;
  });

  describe("GET /api/projects/:id/tasks", () => {
    test("returns empty list when no tasks", async () => {
      const res = await router.handle(
        makeRequest("GET", `/api/projects/${projectId}/tasks`),
        state,
      );
      expect(res!.status).toBe(200);
      expect(await res!.json()).toEqual([]);
    });

    test("returns tasks with diffStats for open tasks", async () => {
      // Create a branch and a task pointing to it
      const proc = Bun.spawn(["git", "checkout", "-b", "task/my-task"], { cwd: repo.dir, stdout: "pipe", stderr: "pipe" });
      await proc.exited;
      await commitFile(repo.dir, "new-file.txt", "hello", "Add file");
      // Switch back to main so getDiffStats can work
      const proc2 = Bun.spawn(["git", "checkout", "main"], { cwd: repo.dir, stdout: "pipe", stderr: "pipe" });
      await proc2.exited;

      createTask(projectId, "My Task", null, "task/my-task");

      const res = await router.handle(
        makeRequest("GET", `/api/projects/${projectId}/tasks`),
        state,
      );
      expect(res!.status).toBe(200);
      const body = await res!.json();
      expect(body).toHaveLength(1);
      expect(body[0].title).toBe("My Task");
      expect(body[0].diffStats).toEqual({ additions: 1, removals: 0 });
    });

    test("measures a task without a branch of its own by the checkout's changes since the commit it started on; one that has not run, not at all", async () => {
      const started = createTask(projectId, "Started", null, null);
      const unstarted = createTask(projectId, "Unstarted", null, null);
      recordTaskStart(started.id, { branch: "main", commit: (await localGit(repo.dir).revParse("HEAD")) });
      await commitFile(repo.dir, "work.txt", "one\ntwo\n", "Work");

      const res = await router.handle(makeRequest("GET", `/api/projects/${projectId}/tasks`), state);
      const body: { id: number; diffStats: unknown }[] = await res!.json();
      expect(body.find(task => task.id === started.id)?.diffStats).toEqual({ additions: 2, removals: 0 });
      expect(body.find(task => task.id === unstarted.id)?.diffStats).toBeNull();
    });

    test("measures a task with a source of its own in that checkout, and names it", async () => {
      const worktree = `${repo.dir}-worktree`;
      await git(repo.dir, ["worktree", "add", worktree, "-b", "work/elsewhere"]);
      try {
        const source = findSource(SEEDED_NODE_ID, worktree) ?? upsertSource(SEEDED_NODE_ID, worktree);
        const task = createTask(projectId, "Elsewhere", null, null, source.id);
        recordTaskStart(task.id, { branch: "work/elsewhere", commit: (await localGit(worktree).revParse("HEAD")) });
        await commitFile(worktree, "work.txt", "one\ntwo\nthree\n", "Work");

        const res = await router.handle(makeRequest("GET", `/api/projects/${projectId}/tasks`), state);
        expect(await res!.json()).toEqual([expect.objectContaining({ id: task.id, source_id: source.id, source_node_id: SEEDED_NODE_ID, source_path: worktree, diffStats: { additions: 3, removals: 0 } })]);
      } finally {
        await git(repo.dir, ["worktree", "remove", "--force", worktree]);
      }
    });

    test("with the source's node offline, still lists tasks, without diffStats", async () => {
      createTask(projectId, "My Task", null, "task/my-task");
      const offline = createAppState();

      const res = await router.handle(makeRequest("GET", `/api/projects/${projectId}/tasks`), offline);
      expect(res!.status).toBe(200);
      const body = await res!.json();
      expect(body.map((task: { title: string; diffStats: unknown }) => [task.title, task.diffStats])).toEqual([["My Task", null]]);
      offline.nodes.close();
    });

    test("paginates and searches closed tasks without changing workspace responses", async () => {
      for (const title of ["Router work", "Database work", "Design work"]) {
        const task = createTask(projectId, title, null, `task/${title}`);
        setTaskStatus(task.id, "closed");
      }

      const response = await router.handle(
        makeRequest("GET", `/api/projects/${projectId}/tasks?status=closed&limit=1&offset=0&search=work`),
        state,
      );
      const page = await response!.json();

      expect(page.items).toHaveLength(1);
      expect(page.hasMore).toBe(true);

      const searched = await router.handle(
        makeRequest("GET", `/api/projects/${projectId}/tasks?status=closed&limit=20&offset=0&search=router`),
        state,
      );
      expect((await searched!.json()).items.map((task: { title: string }) => task.title)).toEqual(["Router work"]);

      const unpaginated = await router.handle(
        makeRequest("GET", `/api/projects/${projectId}/tasks?status=closed`),
        state,
      );
      expect(await unpaginated!.json()).toHaveLength(3);
    });

    test("rejects invalid collection pagination", async () => {
      const response = await router.handle(
        makeRequest("GET", `/api/projects/${projectId}/tasks?limit=0`),
        state,
      );

      expect(response?.status).toBe(400);
    });

    test("filters task lists by status", async () => {
      createTask(projectId, "Open task", null, "task/open");
      const closed = createTask(projectId, "Closed task", null, "task/closed");
      setTaskStatus(closed.id, "closed");

      const openResponse = await router.handle(
        makeRequest("GET", `/api/projects/${projectId}/tasks?status=open`),
        state,
      );
      const closedResponse = await router.handle(
        makeRequest("GET", `/api/projects/${projectId}/tasks?status=closed`),
        state,
      );

      expect((await openResponse!.json()).map((task: { title: string }) => task.title)).toEqual(["Open task"]);
      expect((await closedResponse!.json()).map((task: { title: string }) => task.title)).toEqual(["Closed task"]);
    });
  });

  describe("GET /api/projects/:id/tasks/:taskId", () => {
    test("returns task with sessions", async () => {
      const task = createTask(projectId, "Test Task", null, "task/test");

      const res = await router.handle(
        makeRequest("GET", `/api/projects/${projectId}/tasks/${task.id}`),
        state,
      );
      expect(res!.status).toBe(200);
      const body = await res!.json();
      expect(body.id).toBe(task.id);
      expect(body.title).toBe("Test Task");
      expect(body.sessions).toBeArray();
    });

    test("optionally includes archived sessions for History", async () => {
      const task = createTask(projectId, "Test Task", null, "task/test");
      createSession("current", projectId, { agentRuntimeType: "pi", taskId: task.id });
      createSession("archived", projectId, { agentRuntimeType: "pi", taskId: task.id });
      updateSessionMetadata("archived", { archived: true });

      const response = await router.handle(
        makeRequest("GET", `/api/projects/${projectId}/tasks/${task.id}?archived=include`),
        state,
      );

      expect((await response!.json()).sessions.map((session: { id: string }) => session.id).toSorted()).toEqual([
        "archived",
        "current",
      ]);
    });

    test("returns 404 for nonexistent task", async () => {
      const res = await router.handle(
        makeRequest("GET", `/api/projects/${projectId}/tasks/9999`),
        state,
      );
      expect(res!.status).toBe(404);
    });
  });

  describe("PATCH /api/projects/:id/tasks/:taskId", () => {
    test("updates task title", async () => {
      const task = createTask(projectId, "Original", null, "task/original");

      const res = await router.handle(
        makeRequest("PATCH", `/api/projects/${projectId}/tasks/${task.id}`, { title: "Updated" }),
        state,
      );
      expect(res!.status).toBe(200);
      const body = await res!.json();
      expect(body.title).toBe("Updated");
    });

    test("clears a task description", async () => {
      const task = createTask(projectId, "Original", "Existing description", "task/original");

      const res = await router.handle(
        makeRequest("PATCH", `/api/projects/${projectId}/tasks/${task.id}`, { description: null }),
        state,
      );

      expect(res!.status).toBe(200);
      expect(await res!.json()).toMatchObject({ description: null });
    });

    test("changes or clears a task's source, refusing one that is not a directory", async () => {
      const task = createTask(projectId, "Moves", null, null);
      const patch = (body: unknown) => router.handle(makeRequest("PATCH", `/api/projects/${projectId}/tasks/${task.id}`, body), state);

      const moved = await patch({ source: { nodeId: SEEDED_NODE_ID, path: repo.dir } });
      expect(await moved!.json()).toMatchObject({ source_id: findSource(SEEDED_NODE_ID, repo.dir)!.id });
      const refused = await patch({ source: { nodeId: SEEDED_NODE_ID, path: "/nonexistent/reins-route-update" } });
      expect(refused!.status).toBe(400);
      expect((await patch({ source: { path: repo.dir } }))!.status).toBe(400);
      expect(await (await patch({ source: null }))!.json()).toMatchObject({ source_id: null });
    });

    test("returns 404 for nonexistent task", async () => {
      const res = await router.handle(
        makeRequest("PATCH", `/api/projects/${projectId}/tasks/9999`, { title: "Nope" }),
        state,
      );
      expect(res!.status).toBe(404);
    });
  });

  describe("DELETE /api/projects/:id/tasks/:taskId", () => {
    test("deletes task and cleans up branch", async () => {
      // Create the branch in git
      const proc = Bun.spawn(["git", "branch", "task/to-delete"], { cwd: repo.dir, stdout: "pipe", stderr: "pipe" });
      await proc.exited;

      const task = createTask(projectId, "To Delete", null, "task/to-delete");

      const res = await router.handle(
        makeRequest("DELETE", `/api/projects/${projectId}/tasks/${task.id}`),
        state,
      );
      expect(res!.status).toBe(200);
      expect(await res!.json()).toEqual({ ok: true });

      // Verify task is deleted from DB
      expect(getTask(task.id)).toBeNull();

      // Verify branch is deleted
      const branchProc = Bun.spawn(["git", "branch", "--list", "task/to-delete"], {
        cwd: repo.dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = await new Response(branchProc.stdout).text();
      await branchProc.exited;
      expect(stdout.trim()).toBe("");
    });

    test("returns 404 for nonexistent task", async () => {
      const res = await router.handle(
        makeRequest("DELETE", `/api/projects/${projectId}/tasks/9999`),
        state,
      );
      expect(res!.status).toBe(404);
    });

    test("returns 404 when task belongs to different project", async () => {
      const otherRepo = await createTestRepo();
      const otherProject = createProject("Other", otherRepo.dir);
      const task = createTask(otherProject.id, "Other Task", null, "task/other");

      const res = await router.handle(
        makeRequest("DELETE", `/api/projects/${projectId}/tasks/${task.id}`),
        state,
      );
      expect(res!.status).toBe(404);
      otherRepo.cleanup();
    });

    test("returns 409 when task has running sessions", async () => {
      const task = createTask(projectId, "Active", null, "task/active");
      const sessionId = "session-1";
      createSession(sessionId, projectId, { agentRuntimeType: "pi", taskId: task.id });
      // Its runtime has a run in progress.
      stubRuntime(state.process, sessionId);

      const res = await router.handle(
        makeRequest("DELETE", `/api/projects/${projectId}/tasks/${task.id}`),
        state,
      );
      expect(res!.status).toBe(409);
      const body = await res!.json();
      expect(body.error).toContain("currently running");
    });

    test("deletes its sessions, closing their live runtimes first", async () => {
      // Create branch for the task
      const proc = Bun.spawn(["git", "branch", "task/cascade"], { cwd: repo.dir, stdout: "pipe", stderr: "pipe" });
      await proc.exited;

      const task = createTask(projectId, "Cascade", null, "task/cascade");
      createSession("s1", projectId, { agentRuntimeType: "pi", taskId: task.id, modelProvider: "anthropic", modelId: "claude-sonnet-4-5" });
      await openSessionRuntime(state.process, "s1");

      const res = await router.handle(
        makeRequest("DELETE", `/api/projects/${projectId}/tasks/${task.id}`),
        state,
      );
      expect(res!.status).toBe(200);
      expect(getSession("s1")).toBeNull();
      expect(state.process.sessions.live.has("s1")).toBe(false);
    });
  });

  describe("POST /api/projects/:id/tasks/generate", () => {
    test("generates the task with the utility model, creates it (with the branch it names when asked for one), and leaves no session behind", async () => {
      const provider = fauxProvider({ provider: "task-generator-faux", models: [{ id: "fake", contextWindow: 200_000, maxTokens: 1_000 }] });
      const seen: Array<{ systemPrompt?: string; tools: string[] }> = [];
      provider.setResponses([context => {
        seen.push({ systemPrompt: getCurrentSystemPrompt(context.messages), tools: getCurrentTools(context.messages).map(tool => tool.name) });
        return fauxAssistantMessage(JSON.stringify({ title: "Add dark mode", description: "A theme toggle.", branch_name: "task/dark-mode" }));
      }]);
      registerPiProvider(provider.provider);
      setApiKeyCredential(provider.provider.id, "test-key");
      setSetting("utility_model", { provider: provider.provider.id, modelId: "fake", runtimeType: "pi", thinkingLevel: "minimal" });
      const broadcasts: Array<{ type: string }> = [];
      state.process.clients.add({ ws: { send(payload: string) { broadcasts.push(JSON.parse(payload)); return payload.length; } } });
      try {
        const res = await router.handle(
          makeRequest("POST", `/api/projects/${projectId}/tasks/generate`, { prompt: "I'd like a dark mode" }),
          state,
        );

        expect(res!.status).toBe(201);
        expect(await res!.json()).toMatchObject({ title: "Add dark mode", description: "A theme toggle.", branch_name: null });
        provider.setResponses([fauxAssistantMessage(JSON.stringify({ title: "Add dark mode", description: "A theme toggle.", branch_name: "task/dark-mode" }))]);
        const branched = await router.handle(makeRequest("POST", `/api/projects/${projectId}/tasks/generate`, { prompt: "Dark mode", branch: true }), state);
        expect(await branched!.json()).toMatchObject({ branch_name: "task/dark-mode" });
        expect(seen.slice(0, 1)).toEqual([{ systemPrompt: expect.stringContaining("You parse user intent into a structured task definition."), tools: [] }]);
        expect(getDb().query("SELECT id FROM sessions").all()).toEqual([]);
        expect(state.process.sessions.live.size).toBe(0);
        expect(broadcasts.filter(message => message.type === "session_created")).toEqual([]);
      } finally {
        unregisterPiProvider(provider.provider.id);
      }
    });

    test("creates the task in the source it names, and refuses a source that is not a directory, creating nothing", async () => {
      const provider = fauxProvider({ provider: "task-generator-source", models: [{ id: "fake", contextWindow: 200_000, maxTokens: 1_000 }] });
      const answer = () => fauxAssistantMessage(JSON.stringify({ title: "In a worktree", description: "Work there.", branch_name: "task/worktree" }));
      provider.setResponses([answer, answer]);
      registerPiProvider(provider.provider);
      setApiKeyCredential(provider.provider.id, "test-key");
      setSetting("utility_model", { provider: provider.provider.id, modelId: "fake", runtimeType: "pi", thinkingLevel: "minimal" });
      try {
        const created = await router.handle(makeRequest("POST", `/api/projects/${projectId}/tasks/generate`, { prompt: "Work there", source: { nodeId: SEEDED_NODE_ID, path: repo.dir } }), state);
        expect(created!.status).toBe(201);
        expect(await created!.json()).toMatchObject({ title: "In a worktree", source_id: findSource(SEEDED_NODE_ID, repo.dir)!.id });

        const refused = await router.handle(makeRequest("POST", `/api/projects/${projectId}/tasks/generate`, { prompt: "Work nowhere", source: { nodeId: SEEDED_NODE_ID, path: "/nonexistent/reins-route-source" } }), state);
        expect(refused!.status).toBe(400);
        expect((await refused!.json()).error).toContain("Directory does not exist: /nonexistent/reins-route-source");
        expect(getDb().query("SELECT title FROM tasks").all()).toEqual([{ title: "In a worktree" }]);
      } finally {
        unregisterPiProvider(provider.provider.id);
      }
    });

    test("returns 400 for a source that is not a location", async () => {
      const res = await router.handle(makeRequest("POST", `/api/projects/${projectId}/tasks/generate`, { prompt: "Work", source: { path: "/tmp" } }), state);
      expect(res!.status).toBe(400);
    });

    test("returns 400 when prompt is empty", async () => {
      const res = await router.handle(
        makeRequest("POST", `/api/projects/${projectId}/tasks/generate`, { prompt: "" }),
        state,
      );
      expect(res!.status).toBe(400);
      const body = await res!.json();
      expect(body.error).toContain("prompt");
    });

    test("returns 400 when prompt is whitespace only", async () => {
      const res = await router.handle(
        makeRequest("POST", `/api/projects/${projectId}/tasks/generate`, { prompt: "   " }),
        state,
      );
      expect(res!.status).toBe(400);
    });

    test("returns 400 when prompt field is missing", async () => {
      const res = await router.handle(
        makeRequest("POST", `/api/projects/${projectId}/tasks/generate`, {}),
        state,
      );
      expect(res!.status).toBe(400);
    });
  });

});
