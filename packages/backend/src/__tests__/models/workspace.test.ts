import { describe, test, expect } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { readdir } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { asyncIterableToText } from "../../async-iterable.js";
import type { DiffFileSummary } from "../../models/diff-parser.js";
import type { ReadFile } from "../../models/file-system.js";
import { taskDiffTarget, Workspace } from "../../models/workspace.js";
import { dedent } from "../helpers/text.js";
import { useTestRepo, commitFile, git, mergeUpstream } from "../helpers/test-repo.js";
import { localGit } from "../helpers/local-git.js";

/** Diffs read no working-tree files (file reads are covered through a node by the file routes). */
const noFileReads: ReadFile = async () => { throw new Error("Unexpected working-tree read"); };

/** The workspace of a checkout on this machine (the diff script runs in it as it would on a node). */
function workspaceOf(dir: string): Workspace {
  return new Workspace(dir, "main", localGit(dir), noFileReads);
}

async function listTempDiffIndexes(): Promise<Set<string>> {
  const entries = await readdir(tmpdir());
  return new Set(entries.filter((entry) => entry.startsWith("reins-git-index-")));
}

async function expectNoNewTempDiffIndexes(before: Set<string>) {
  const after = await listTempDiffIndexes();
  expect([...after].filter((entry) => !before.has(entry))).toEqual([]);
}

// ---------------------------------------------------------------------------
// getDiffPatchStream
// ---------------------------------------------------------------------------

describe("getDiffPatchStream", () => {
  const repo = useTestRepo();

  test("returns raw patch text for a branch diff", async () => {
    await localGit(repo.dir).createBranch("feature/raw-patch", "main");
    await localGit(repo.dir).checkoutBranch("feature/raw-patch");
    await commitFile(repo.dir, "patch-file.txt", "line 1\nline 2\n", "Add patch file");
    await localGit(repo.dir).checkoutBranch("main");

    const patch = await asyncIterableToText(
      workspaceOf(repo.dir).getDiffPatchStream(3, "branch", { branch: "feature/raw-patch" }),
    );

    expect(patch).toBe(dedent`
      diff --git a/patch-file.txt b/patch-file.txt
      new file mode 100644
      index 0000000..7bba8c8
      --- /dev/null
      +++ b/patch-file.txt
      @@ -0,0 +1,2 @@
      +line 1
      +line 2
    `);
  });

  test("includes parent and child changes for an unchecked-out stacked branch", async () => {
    await localGit(repo.dir).createBranch("feature/parent", "main");
    await localGit(repo.dir).checkoutBranch("feature/parent");
    mkdirSync(join(repo.dir, "nested", "parent-dir"), { recursive: true });
    await commitFile(repo.dir, "nested/parent-dir/a.txt", "from parent a\n", "Add parent directory file A");

    await localGit(repo.dir).createBranch("feature/child", "feature/parent");
    await localGit(repo.dir).checkoutBranch("feature/child");
    await commitFile(repo.dir, "child.txt", "from child\n", "Add child file");
    await localGit(repo.dir).checkoutBranch("main");

    const patch = await asyncIterableToText(
      workspaceOf(repo.dir).getDiffPatchStream(3, "branch", { branch: "feature/child" }),
    );

    expect(patch).toBe(dedent`
      diff --git a/child.txt b/child.txt
      new file mode 100644
      index 0000000..63bcb0c
      --- /dev/null
      +++ b/child.txt
      @@ -0,0 +1 @@
      +from child
      diff --git a/nested/parent-dir/a.txt b/nested/parent-dir/a.txt
      new file mode 100644
      index 0000000..70ebf70
      --- /dev/null
      +++ b/nested/parent-dir/a.txt
      @@ -0,0 +1 @@
      +from parent a
    `);
  });

  test("returns uncommitted working-tree changes in uncommitted mode", async () => {
    writeFileSync(join(repo.dir, "README.md"), "# Test Repo\nuncommitted line\n");

    const patch = await asyncIterableToText(
      workspaceOf(repo.dir).getDiffPatchStream(3, "uncommitted"),
    );

    expect(patch).toBe(dedent`
      diff --git a/README.md b/README.md
      index a8cdb91..beb0913 100644
      --- a/README.md
      +++ b/README.md
      @@ -1 +1,2 @@
       # Test Repo
      +uncommitted line
    `);
  });

  test("respects context line count", async () => {
    await commitFile(repo.dir, "context.txt", "line 1\nline 2\nline 3\nline 4\nline 5\n", "Add context file");
    await localGit(repo.dir).createBranch("feature/context-patch", "main");
    await localGit(repo.dir).checkoutBranch("feature/context-patch");
    writeFileSync(join(repo.dir, "context.txt"), "line 1\nline 2\nline THREE\nline 4\nline 5\n");
    await git(repo.dir, ["add", "context.txt"]);
    await git(repo.dir, ["commit", "-m", "Edit context file"]);

    const patch = await asyncIterableToText(
      workspaceOf(repo.dir).getDiffPatchStream(0, "branch", { branch: "feature/context-patch" }),
    );

    expect(patch).toBe(dedent`
      diff --git a/context.txt b/context.txt
      index 94c99a3..ddf7aa5 100644
      --- a/context.txt
      +++ b/context.txt
      @@ -3 +3 @@ line 2
      -line 3
      +line THREE
    `);
  });

  test("includes untracked files as Git new-file diffs without staging them", async () => {
    writeFileSync(join(repo.dir, "untracked.txt"), "first\nsecond\n");

    const patch = await asyncIterableToText(
      workspaceOf(repo.dir).getDiffPatchStream(3, "uncommitted"),
    );

    expect(patch).toBe(dedent`
      diff --git a/untracked.txt b/untracked.txt
      new file mode 100644
      index 0000000..66a52ee
      --- /dev/null
      +++ b/untracked.txt
      @@ -0,0 +1,2 @@
      +first
      +second
    `);
    expect(await git(repo.dir, ["ls-files", "--stage", "--", "untracked.txt"])).toBe("");
    expect(await git(repo.dir, ["status", "--short", "--", "untracked.txt"])).toBe("?? untracked.txt");
  });

  test("does not execute repository diff drivers when generating patches", async () => {
    await commitFile(repo.dir, ".gitattributes", "*.external diff=external\n*.secret diff=secret\n", "Configure diff drivers");
    await commitFile(repo.dir, "a.external", "old external\n", "Add external-driver fixture");
    await commitFile(repo.dir, "b.secret", "old secret\n", "Add textconv fixture");
    await commitFile(repo.dir, "z-after.txt", "old after\n", "Add trailing fixture");
    await git(repo.dir, ["config", "diff.external.command", "false"]);
    await git(repo.dir, ["config", "diff.secret.textconv", "false"]);

    writeFileSync(join(repo.dir, "a.external"), "new external\n");
    writeFileSync(join(repo.dir, "b.secret"), "new secret\n");
    writeFileSync(join(repo.dir, "z-after.txt"), "new after\n");

    const patch = await asyncIterableToText(
      workspaceOf(repo.dir).getDiffPatchStream(3, "uncommitted"),
    );

    expect(patch).toContain("diff --git a/a.external b/a.external");
    expect(patch).toContain("diff --git a/b.secret b/b.secret");
    expect(patch).toContain("diff --git a/z-after.txt b/z-after.txt");
  });

  test("streams untracked files in Git's normal path order with tracked changes", async () => {
    await commitFile(repo.dir, "z-file.txt", "old\n", "Add z file");
    writeFileSync(join(repo.dir, "z-file.txt"), "old\nnew\n");
    writeFileSync(join(repo.dir, "a-file.txt"), "added\n");

    const patch = await asyncIterableToText(
      workspaceOf(repo.dir).getDiffPatchStream(3, "uncommitted"),
    );

    expect(patch.indexOf("diff --git a/a-file.txt b/a-file.txt")).toBeLessThan(
      patch.indexOf("diff --git a/z-file.txt b/z-file.txt"),
    );
  });

  test("keeps ignored untracked files out of raw patches", async () => {
    await commitFile(repo.dir, ".gitignore", "ignored.txt\n", "Ignore file");
    writeFileSync(join(repo.dir, "ignored.txt"), "ignored\n");
    writeFileSync(join(repo.dir, "included.txt"), "included\n");

    const patch = await asyncIterableToText(
      workspaceOf(repo.dir).getDiffPatchStream(3, "uncommitted"),
    );

    expect(patch).toContain("diff --git a/included.txt b/included.txt");
    expect(patch).not.toContain("ignored.txt");
    expect(await git(repo.dir, ["ls-files", "--stage", "--", "ignored.txt"])).toBe("");
    expect(await git(repo.dir, ["status", "--short", "--", "ignored.txt"])).toBe("");
  });

  test("cleans up temporary intent-to-add indexes after the patch stream is consumed", async () => {
    writeFileSync(join(repo.dir, "untracked.txt"), "first\nsecond\n");
    const before = await listTempDiffIndexes();

    await asyncIterableToText(workspaceOf(repo.dir).getDiffPatchStream(3, "uncommitted"));

    await expectNoNewTempDiffIndexes(before);
  });

  test("cleans up temporary intent-to-add indexes when patch streaming stops early", async () => {
    writeFileSync(join(repo.dir, "untracked.txt"), "first\nsecond\n");
    const before = await listTempDiffIndexes();
    const stream = workspaceOf(repo.dir).getDiffPatchStream(3, "uncommitted");
    const iterator = stream[Symbol.asyncIterator]();

    expect(await iterator.next()).toMatchObject({ done: false });
    await iterator.return(undefined);

    await expectNoNewTempDiffIndexes(before);
  });
});

// ---------------------------------------------------------------------------
// getDiff
// ---------------------------------------------------------------------------

describe("getChangedFiles", () => {
  const repo = useTestRepo();

  test("returns empty array for identical branches", async () => {
    await localGit(repo.dir).createBranch("feat", "main");
    const files = await workspaceOf(repo.dir).getChangedFiles("branch", { branch: "feat" });
    expect(files).toEqual([]);
  });

  test("a task without a branch of its own: the checkout's changes since the commit it started on, committed, uncommitted and untracked, not the base branch's", async () => {
    await commitFile(repo.dir, "before.txt", "before\n", "before the task");
    const started = await git(repo.dir, ["rev-parse", "HEAD"]);
    await commitFile(repo.dir, "committed.txt", "one\n", "the task's commit");
    writeFileSync(join(repo.dir, "untracked.txt"), "a\nb\n");

    const files = await workspaceOf(repo.dir).getChangedFiles("branch", taskDiffTarget({ branch_name: null, base_commit: started }));

    expect(files.map((file) => [file.path, file.additions]).toSorted()).toEqual([["committed.txt", 1], ["untracked.txt", 2]]);
    expect(taskDiffTarget({ branch_name: null, base_commit: null })).toEqual({});
    expect(taskDiffTarget({ branch_name: "task/x", base_commit: started })).toEqual({ branch: "task/x" });
  });

  test("returns file summaries with addition counts", async () => {
    await localGit(repo.dir).createBranch("feat", "main");
    await localGit(repo.dir).checkoutBranch("feat");
    await commitFile(repo.dir, "new.txt", "one\ntwo\n", "add new");
    const files = await workspaceOf(repo.dir).getChangedFiles("branch", { branch: "feat" });

    expect(files.length).toBeGreaterThanOrEqual(1);
    const file = files.find((f) => f.path === "new.txt");
    expect(file).toBeDefined();
    expect(file!.additions).toBe(2);
    expect(file!.removals).toBe(0);
  });

  test("reports a moved file at its new path with its old path", async () => {
    mkdirSync(join(repo.dir, "src/models"), { recursive: true });
    await commitFile(repo.dir, "src/models/store.ts", "one\ntwo\nthree\nfour\n", "add store");
    await localGit(repo.dir).createBranch("feat", "main");
    await localGit(repo.dir).checkoutBranch("feat");
    mkdirSync(join(repo.dir, "src/components"), { recursive: true });
    await git(repo.dir, ["mv", "src/models/store.ts", "src/components/store.ts"]);
    await git(repo.dir, ["mv", "README.md", "GUIDE.md"]);
    writeFileSync(join(repo.dir, "src/components/store.ts"), "one\ntwo\nthree\nfour\nfive\n");

    const files = await workspaceOf(repo.dir).getChangedFiles("branch");

    expect(files).toEqual([
      { path: "GUIDE.md", oldPath: "README.md", additions: 0, removals: 0 },
      { path: "src/components/store.ts", oldPath: "src/models/store.ts", additions: 1, removals: 0 },
    ]);
  });

  test("reports paths with spaces and non-ASCII characters as they are", async () => {
    writeFileSync(join(repo.dir, "notes café.md"), "bonjour\n");

    const files = await workspaceOf(repo.dir).getChangedFiles("uncommitted");

    expect(files).toEqual([{ path: "notes café.md", additions: 1, removals: 0 }]);
  });
});

// ---------------------------------------------------------------------------
// getChangedFiles — measured against the later of the local and upstream base
// ---------------------------------------------------------------------------

const paths = (files: DiffFileSummary[]) => files.map((file) => file.path).toSorted();
const lines = (output: string) => output.split("\n").filter(Boolean);

describe("getChangedFiles — against the later of the local and upstream base", () => {
  const repo = useTestRepo({ withRemote: true });

  test("local main behind origin: a branch session's diff is only its work", async () => {
    await mergeUpstream(repo, ["upstream.txt"]);
    await git(repo.dir, ["checkout", "-q", "-b", "task/x", "origin/main"]);
    await commitFile(repo.dir, "work.txt", "work\n", "The session's work");
    writeFileSync(join(repo.dir, "new.txt"), "new\n");

    expect(paths(await workspaceOf(repo.dir).getChangedFiles("branch", { branch: "task/x" }))).toEqual(["new.txt", "work.txt"]);
    // A session with no task: the checkout's HEAD.
    expect(paths(await workspaceOf(repo.dir).getChangedFiles("branch"))).toEqual(["new.txt", "work.txt"]);
  });

  test("local main behind origin: a branch not checked out is measured the same way", async () => {
    await mergeUpstream(repo, ["upstream.txt"]);
    await git(repo.dir, ["branch", "task/x", "origin/main"]);
    await git(repo.dir, ["checkout", "-q", "task/x"]);
    await commitFile(repo.dir, "work.txt", "work\n", "The session's work");
    await git(repo.dir, ["checkout", "-q", "main"]);

    expect(paths(await workspaceOf(repo.dir).getChangedFiles("branch", { branch: "task/x" }))).toEqual(["work.txt"]);
    const patch = await asyncIterableToText(workspaceOf(repo.dir).getDiffPatchStream(3, "branch", { branch: "task/x" }));
    expect(patch).toContain("b/work.txt");
    expect(patch).not.toContain("upstream.txt");
  });

  test("local main behind origin: a task without a branch, recorded on the stale main, in a worktree from origin, shows only its work", async () => {
    const started = await git(repo.dir, ["rev-parse", "main"]);
    await mergeUpstream(repo, ["upstream-1.txt", "upstream-2.txt"]);
    const worktree = join(mkdtempSync(join(tmpdir(), "reins-test-wt-")), "wt");
    try {
      await git(repo.dir, ["worktree", "add", "-q", "--detach", worktree, "origin/main"]);
      await commitFile(worktree, "work.txt", "work\n", "The task's work");
      writeFileSync(join(worktree, "new.txt"), "new\n");

      const files = await workspaceOf(worktree).getChangedFiles("branch", taskDiffTarget({ branch_name: null, base_commit: started }));

      expect(paths(files)).toEqual(["new.txt", "work.txt"]);
    } finally {
      rmSync(join(worktree, ".."), { recursive: true, force: true });
    }
  });

  test("local main ahead of origin (unpushed commits): unchanged, for a branch from local main and a session on main", async () => {
    await commitFile(repo.dir, "unpushed.txt", "unpushed\n", "Unpushed on main");
    await git(repo.dir, ["checkout", "-q", "-b", "feat"]);
    await commitFile(repo.dir, "feat.txt", "feat\n", "Feature");

    expect(paths(await workspaceOf(repo.dir).getChangedFiles("branch", { branch: "feat" }))).toEqual(["feat.txt"]);

    await git(repo.dir, ["checkout", "-q", "main"]);
    writeFileSync(join(repo.dir, "uncommitted.txt"), "u\n");
    expect(paths(await workspaceOf(repo.dir).getChangedFiles("branch"))).toEqual(["uncommitted.txt"]);
  });

  test("a task without a branch keeps its unpushed commits on local main, whatever origin did since", async () => {
    const started = await git(repo.dir, ["rev-parse", "main"]);
    await commitFile(repo.dir, "unpushed.txt", "unpushed\n", "The task's commit on main");
    await mergeUpstream(repo, ["upstream.txt"]);

    const files = await workspaceOf(repo.dir).getChangedFiles("branch", taskDiffTarget({ branch_name: null, base_commit: started }));

    expect(paths(files)).toEqual(["unpushed.txt"]);
  });

  test("local main and origin diverged: measured from origin's merge base", async () => {
    await commitFile(repo.dir, "unpushed.txt", "unpushed\n", "Unpushed on main");
    await mergeUpstream(repo, ["upstream.txt"]);
    await git(repo.dir, ["checkout", "-q", "-b", "task/x", "origin/main"]);
    await git(repo.dir, ["merge", "-q", "--no-edit", "main"]);
    await commitFile(repo.dir, "work.txt", "work\n", "The session's work");

    expect(paths(await workspaceOf(repo.dir).getChangedFiles("branch", { branch: "task/x" }))).toEqual(["unpushed.txt", "work.txt"]);
  });

  // With local main and origin diverged, origin's merge base is not later, so this does not hold there (the
  // diverged test above).
  /** The diff of the checkout's HEAD, against the local main alone (as before) and now: now has no file
   * the local measure lacks, and each file it drops changed between the local base and origin's. */
  async function expectOnlyBaseFilesRemoved() {
    const localBase = await git(repo.dir, ["merge-base", "main", "HEAD"]);
    const before = lines(await git(repo.dir, ["diff", "--name-only", localBase]));
    const fromBase = lines(await git(repo.dir, ["diff", "--name-only", localBase, "origin/main"]));
    const now = paths(await workspaceOf(repo.dir).getChangedFiles("branch"));

    expect(now.filter((path) => !before.includes(path))).toEqual([]);
    expect(before.filter((path) => !now.includes(path)).filter((path) => !fromBase.includes(path))).toEqual([]);
    return { before, now };
  }

  test("local main behind origin: only removes files that came from the base branch", async () => {
    await mergeUpstream(repo, ["upstream-1.txt", "upstream-2.txt"]);
    await git(repo.dir, ["checkout", "-q", "-b", "task/x", "origin/main"]);
    await commitFile(repo.dir, "upstream-1.txt", "edited by the session\n", "Edit an upstream file");
    await commitFile(repo.dir, "work.txt", "work\n", "Work");

    const { before, now } = await expectOnlyBaseFilesRemoved();

    expect(before).toEqual(["upstream-1.txt", "upstream-2.txt", "work.txt"]);
    expect(now).toEqual(["upstream-1.txt", "work.txt"]);
  });

  test("local main ahead of origin: removes nothing", async () => {
    await commitFile(repo.dir, "unpushed.txt", "u\n", "Unpushed");
    await git(repo.dir, ["checkout", "-q", "-b", "feat"]);
    await commitFile(repo.dir, "work.txt", "work\n", "Work");

    const { before, now } = await expectOnlyBaseFilesRemoved();

    expect(now).toEqual(before);
  });
});

describe("getChangedFiles — no remote", () => {
  const repo = useTestRepo();

  test("measures against the local base branch, as without an upstream", async () => {
    await git(repo.dir, ["checkout", "-q", "-b", "feat"]);
    await commitFile(repo.dir, "feat.txt", "feat\n", "Feature");
    await git(repo.dir, ["checkout", "-q", "main"]);
    await commitFile(repo.dir, "later.txt", "later\n", "Later on main");
    await git(repo.dir, ["checkout", "-q", "feat"]);

    expect(paths(await workspaceOf(repo.dir).getChangedFiles("branch", { branch: "feat" }))).toEqual(["feat.txt"]);
    await git(repo.dir, ["checkout", "-q", "main"]);
    expect(paths(await workspaceOf(repo.dir).getChangedFiles("branch", { branch: "feat" }))).toEqual(["feat.txt"]);
  });
});

// ---------------------------------------------------------------------------
// getDiff / getChangedFiles — committed + uncommitted overlap
// ---------------------------------------------------------------------------

describe("getChangedFiles — committed + uncommitted overlap", () => {
  const repo = useTestRepo();

  test("does not inflate counts when a file has both committed and uncommitted changes", async () => {
    await localGit(repo.dir).createBranch("feat", "main");
    await localGit(repo.dir).checkoutBranch("feat");
    // Base has "# Test Repo\n" in README.md. Commit replaces content.
    await commitFile(repo.dir, "README.md", "committed line 1\ncommitted line 2\n", "edit");

    // Uncommitted: modify one of the committed lines
    writeFileSync(join(repo.dir, "README.md"), "committed line 1\nmodified\n");

    const files = await workspaceOf(repo.dir).getChangedFiles("branch");

    const file = files.find((f) => f.path === "README.md");
    expect(file).toBeDefined();
    // Working tree vs base: removed "# Test Repo\n", added "committed line 1\nmodified\n"
    // = 2 additions, 1 removal. NOT the sum of committed (2 add, 1 rem) + uncommitted (1 add, 1 rem)
    expect(file!.additions).toBe(2);
    expect(file!.removals).toBe(1);
  });

});

// ---------------------------------------------------------------------------
// workspace diff — untracked files through temporary intent-to-add index
// ---------------------------------------------------------------------------

describe("workspace diff — untracked files through temporary intent-to-add index", () => {
  const repo = useTestRepo();

  test("reports Git numstat additions for text untracked files", async () => {
    writeFileSync(join(repo.dir, "small.txt"), "line1\nline2\nline3\n");

    const files = await workspaceOf(repo.dir).getChangedFiles("uncommitted");
    const file = files.find((f) => f.path === "small.txt");
    expect(file).toBeDefined();
    expect(file!.additions).toBe(3);
    expect(file!.removals).toBe(0);
  });

  test("uses Git's numstat ordering for untracked intent-to-add files", async () => {
    await commitFile(repo.dir, "z-file.txt", "old\n", "Add z file");
    writeFileSync(join(repo.dir, "z-file.txt"), "old\nnew\n");
    writeFileSync(join(repo.dir, "a-file.txt"), "added\n");

    const files = await workspaceOf(repo.dir).getChangedFiles("uncommitted");

    expect(files.map((file) => file.path)).toEqual(["a-file.txt", "z-file.txt"]);
    expect(await git(repo.dir, ["ls-files", "--stage", "--", "a-file.txt"])).toBe("");
  });

  test("reports Git binary numstat as zero additions/removals", async () => {
    const buf = Buffer.alloc(100);
    buf[50] = 0;
    writeFileSync(join(repo.dir, "image.bin"), buf);

    const files = await workspaceOf(repo.dir).getChangedFiles("uncommitted");
    const file = files.find((f) => f.path === "image.bin");
    expect(file).toBeDefined();
    expect(file!.additions).toBe(0);
    expect(file!.removals).toBe(0);
  });

  test("skips unreadable untracked files without hiding readable changes", async () => {
    writeFileSync(join(repo.dir, "readable.txt"), "visible\n");
    writeFileSync(join(repo.dir, "unreadable.key"), "secret\n");
    chmodSync(join(repo.dir, "unreadable.key"), 0o000);

    const files = await workspaceOf(repo.dir).getChangedFiles("uncommitted");

    expect(files.find((file) => file.path === "readable.txt")).toBeDefined();
    expect(files.find((file) => file.path === "unreadable.key")).toBeUndefined();
  });

  test("omits untracked nested repositories that Git cannot represent as intent-to-add", async () => {
    const nestedRepo = join(repo.dir, "repo");
    mkdirSync(nestedRepo, { recursive: true });
    await git(nestedRepo, ["init", "-b", "main"]);
    writeFileSync(join(nestedRepo, "README.md"), "nested repo\n");

    const workspace = workspaceOf(repo.dir);
    const files = await workspace.getChangedFiles("uncommitted");
    const patch = await asyncIterableToText(workspace.getDiffPatchStream(3, "uncommitted"));

    expect(files.find((f) => f.path === "repo/")).toBeUndefined();
    expect(patch).not.toContain("diff --git a/repo/");
  });
});
