import { describe, test, expect, beforeEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { upsertSource } from "../../node-store.js";
import { createSession as insertSession } from "../../session-store.js";
import { defaultSourceOf } from "../../models/sources.js";
import { useTestDb } from "../helpers/test-db.js";
import { makeRequest } from "../helpers/request.js";
import { createAppState, useLoopbackState } from "../helpers/app-state.js";
import { useTestRepo, commitFile, git, mergeUpstream } from "../helpers/test-repo.js";
import { buildRouter } from "../../routes/index.js";
import { createProject } from "../project-fixture.js";
import { createSession } from "../session-fixture.js";

describe("diff routes", () => {
  let state: ReturnType<typeof createAppState>;
  let router: ReturnType<typeof buildRouter>;
  let sessionId: string;
  let projectId: number;

  useTestDb();
  const repo = useTestRepo();
  const loopback = useLoopbackState();

  beforeEach(() => {
    state = loopback.state;
    router = buildRouter();
    const p = createProject("Test Project", repo.dir);
    projectId = p.id;
    sessionId = createSession("viewed", p.id, { agentRuntimeType: "pi" }).id;
  });

  describe("GET /api/sessions/:sessionId/diff/files", () => {
    test("returns empty files when no changes (branch mode)", async () => {
      const res = await router.handle(
        makeRequest("GET", `/api/sessions/${sessionId}/diff/files?mode=branch`),
        state,
      );
      expect(res!.status).toBe(200);
      const body = await res!.json();
      expect(body.files).toEqual([]);
      expect(body.baseBranch).toBe("main");
    });

    test("returns changed files in branch mode", async () => {
      // Create a feature branch with a change
      const proc = Bun.spawn(["git", "checkout", "-b", "feature/test"], { cwd: repo.dir, stdout: "pipe", stderr: "pipe" });
      await proc.exited;
      await commitFile(repo.dir, "new-file.txt", "hello world", "Add new file");

      const res = await router.handle(
        makeRequest("GET", `/api/sessions/${sessionId}/diff/files?mode=branch&branch=feature/test`),
        state,
      );
      expect(res!.status).toBe(200);
      const body = await res!.json();
      expect(body.files.length).toBeGreaterThan(0);
      expect(body.branch).toBe("feature/test");
    });

    test("with a base commit and no branch (a task without a branch of its own), gives the checkout's changes since that commit, on its current branch", async () => {
      await commitFile(repo.dir, "before.txt", "before", "Before the task");
      const started = await git(repo.dir, ["rev-parse", "HEAD"]);
      await commitFile(repo.dir, "during.txt", "during", "The task's work");

      const res = await router.handle(makeRequest("GET", `/api/sessions/${sessionId}/diff/files?mode=branch&base=${started}`), state);
      const body = await res!.json();
      expect(body.files.map((file: { path: string }) => file.path)).toEqual(["during.txt"]);
      expect(body.branch).toBe("main");
    });

    test("gives no changes and no branch for a checkout that is not a git repository", async () => {
      const plain = mkdtempSync(join(tmpdir(), "reins-test-plain-"));
      try {
        const source = upsertSource(defaultSourceOf(projectId).node_id, plain);
        insertSession("plain", null, { agentRuntimeType: "pi", sourceId: source.id, kind: "coordinator/coordinator" });

        const res = await router.handle(makeRequest("GET", "/api/sessions/plain/diff/files?mode=branch"), state);

        expect(res!.status).toBe(200);
        expect(await res!.json()).toMatchObject({ files: [], branch: null });
      } finally {
        rmSync(plain, { recursive: true, force: true });
      }
    });

    test("returns uncommitted changes in uncommitted mode", async () => {
      // Make an uncommitted change
      writeFileSync(join(repo.dir, "uncommitted.txt"), "uncommitted content");
      // Stage it
      const proc = Bun.spawn(["git", "add", "uncommitted.txt"], { cwd: repo.dir, stdout: "pipe", stderr: "pipe" });
      await proc.exited;

      const res = await router.handle(
        makeRequest("GET", `/api/sessions/${sessionId}/diff/files?mode=uncommitted`),
        state,
      );
      expect(res!.status).toBe(200);
      const body = await res!.json();
      expect(body.files.length).toBeGreaterThan(0);
    });
  });

  describe("GET /api/sessions/:sessionId/diff", () => {
    test("does not expose the retired parsed diff endpoint", async () => {
      const res = await router.handle(
        makeRequest("GET", `/api/sessions/${sessionId}/diff?mode=branch`),
        state,
      );
      expect(res).toBeNull();
    });
  });

  describe("GET /api/sessions/:sessionId/diff/patch", () => {
    test("returns raw patch text with a diff content type", async () => {
      await git(repo.dir, ["checkout", "-b", "feature/raw-patch"]);
      await commitFile(repo.dir, "patch-file.txt", "line 1\nline 2\n", "Add patch file");
      await git(repo.dir, ["checkout", "main"]);

      const res = await router.handle(
        makeRequest("GET", `/api/sessions/${sessionId}/diff/patch?mode=branch&branch=feature/raw-patch`),
        state,
      );

      expect(res!.status).toBe(200);
      expect(res!.headers.get("Content-Type")).toStartWith("text/x-diff");
      const patch = await res!.text();
      expect(patch).toContain("diff --git a/patch-file.txt b/patch-file.txt");
      expect(patch).toContain("+line 2");
    });

    test("includes untracked files as new files, their bytes intact, without staging them", async () => {
      // Latin-1 "café": not valid UTF-8, so only a byte-exact stream keeps it.
      writeFileSync(join(repo.dir, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));

      const files = await router.handle(makeRequest("GET", `/api/sessions/${sessionId}/diff/files?mode=uncommitted`), state);
      expect((await files!.json()).files.map((file: { path: string }) => file.path)).toEqual(["latin1.txt"]);

      const res = await router.handle(makeRequest("GET", `/api/sessions/${sessionId}/diff/patch?mode=uncommitted`), state);
      const patch = Buffer.from(await res!.arrayBuffer());
      expect(patch.toString("latin1")).toContain("new file mode");
      expect(patch.includes(Buffer.from([0x2b, 0x63, 0x61, 0x66, 0xe9, 0x0a]))).toBe(true);
      expect(await git(repo.dir, ["status", "--porcelain"])).toBe("?? latin1.txt");
    });
  });

  describe("with an origin", () => {
    const remoteRepo = useTestRepo({ withRemote: true });

    test("loading Changes fetches origin's base branch, in the background, which later diffs compare with", async () => {
      const source = upsertSource(defaultSourceOf(projectId).node_id, remoteRepo.dir);
      insertSession("fetching", projectId, { agentRuntimeType: "pi", sourceId: source.id });
      const upstream = await mergeUpstream(remoteRepo, ["upstream.txt"], { fetch: false });

      const res = await router.handle(makeRequest("GET", "/api/sessions/fetching/diff/files?mode=branch"), state);

      expect(res!.status).toBe(200);
      const deadline = Date.now() + 5000;
      while (await git(remoteRepo.dir, ["rev-parse", "origin/main"]) !== upstream) {
        if (Date.now() > deadline) throw new Error("origin/main was not fetched");
        await Bun.sleep(20);
      }
    });
  });
});
