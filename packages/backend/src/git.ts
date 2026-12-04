/**
 * Git Operations
 *
 * `Git` is one checkout's git: which commands to run and how to read their output. It runs each command
 * through the `Spawn` it is given: a source's checkout through its node (`NodeDirClient.spawner`).
 */

import { timed } from "./request-timing.js";

export interface SpawnOptions {
  /** Added to the process's environment, not replacing it. */
  env?: Record<string, string>;
}

/** How a process ended: its exit code, or the signal that ended it, and its stderr (or the tail of it). */
export interface SpawnExit { code: number | null; signal: string | null; stderr: string }

/** Cancelling `stdout` kills the process. `exited` carries its stderr, or the tail of it. */
export interface SpawnedProcess {
  stdout: ReadableStream<Uint8Array>;
  exited: Promise<SpawnExit>;
}

/** `argv` runs without a shell. */
export type Spawn = (argv: string[], options?: SpawnOptions) => Promise<SpawnedProcess>;

export interface Spread {
  aheadBase: number;
  behindBase: number;
  aheadRemote: number | null;
  behindRemote: number | null;
}

export interface DiffStats {
  additions: number;
  removals: number;
}

export interface GitBlobInfo {
  objectId: string;
  size: number;
}

// Reins consumes Git output as machine-readable data. Repository-configured
// drivers may require unavailable tools, expose transformed secrets, or emit
// output that cannot be parsed as a native patch.
const MACHINE_DIFF_FLAGS = ["--no-ext-diff", "--no-textconv"] as const;

/** Parse newline-delimited git output into a list of non-empty strings. */
function parseLines(output: string): string[] {
  const lines: string[] = [];
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (trimmed) lines.push(trimmed);
  }
  return lines;
}

/**
 * `sh -c` script running `git "$@"` with every readable untracked, non-ignored file marked intent-to-add
 * (`git add -N`) in a temporary copy of the index, so a diff shows untracked files as Git-native new
 * files without touching the real index. It runs as one process in the checkout, so the temporary index
 * lives beside it (on its node) and costs one round trip. Untracked entries Git cannot represent
 * (unreadable files, which would fail the whole diff, and nested repositories) are skipped. The index is
 * removed when the script ends or is stopped: git runs in the background so a `TERM` (a cancelled
 * stream) interrupts the `wait`, stops git and still runs the `EXIT` trap.
 */
const WITH_UNTRACKED_AS_INTENT_TO_ADD = `set -e
index=$(git rev-parse --git-path index)
tmp=$(mktemp -d "\${TMPDIR:-/tmp}/reins-git-index-XXXXXX")
trap 'rm -rf "$tmp"' EXIT
trap 'kill "$pid" 2>/dev/null; exit 143' TERM INT HUP
if [ -f "$index" ]; then cp "$index" "$tmp/index"; fi
export GIT_INDEX_FILE="$tmp/index"
git ls-files -z --others --exclude-standard | xargs -0 sh -c 'for f; do if [ -r "$f" ]; then git add -N -- "$f" 2>/dev/null || :; fi; done' sh
git "$@" &
pid=$!
wait "$pid"`;

interface CommandOptions {
  /** Run with untracked files as intent-to-add (`WITH_UNTRACKED_AS_INTENT_TO_ADD`). */
  untracked?: boolean;
}

/** A git command's phase in its request's timing (request-timing.ts): `git diff`, `git diff (untracked)`. */
function phaseName(args: string[], { untracked = false }: CommandOptions = {}): string {
  return `git ${args[0]}${untracked ? " (untracked)" : ""}`;
}

/** A git command that ran and exited non-zero (not a failure to run it, such as an unreachable node). */
class GitCommandError extends Error {}

function failure(args: string[], exit: SpawnExit): Error {
  return new GitCommandError(`git ${args[0]} failed (exit ${exit.code ?? exit.signal}): ${exit.stderr.trim()}`);
}

export class Git {
  constructor(private readonly spawn: Spawn) {}


  /** Spawns `git <args>`, wrapped in the intent-to-add script when `untracked` is set. */
  private spawnGit(args: string[], { untracked = false }: CommandOptions = {}) {
    const argv = untracked ? ["sh", "-c", WITH_UNTRACKED_AS_INTENT_TO_ADD, "reins-git", ...args] : ["git", ...args];
    return this.spawn(argv);
  }

  /** `git <args>`: resolves with its stdout; a non-zero exit rejects with git's stderr. */
  private run(args: string[], options?: CommandOptions): Promise<string> {
    return timed(phaseName(args, options), async () => {
      const proc = await this.spawnGit(args, options);
      const [stdout, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      if (exit.code !== 0) throw failure(args, exit);
      return stdout;
    });
  }

  /** Whether `git <args>` exits 0. */
  private succeeds(args: string[]): Promise<boolean> {
    return timed(phaseName(args), async () => {
      const proc = await this.spawnGit(args);
      await new Response(proc.stdout).arrayBuffer();
      return (await proc.exited).code === 0;
    });
  }

  /** `git <args>`'s stdout as it arrives; a non-zero exit fails the stream with git's stderr. */
  private async *stream(args: string[], options?: CommandOptions): AsyncGenerator<Uint8Array> {
    const proc = await this.spawnGit(args, options);
    const reader = proc.stdout.getReader();
    let stdoutDone = false;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        yield next.value;
      }
      stdoutDone = true;
      const exit = await proc.exited;
      if (exit.code !== 0) throw failure(args, exit);
    } finally {
      if (!stdoutDone) await reader.cancel().catch(() => undefined);
    }
  }

  /**
   * Detect the default branch for a repo (checks for main, master, develop).
   * Returns "main" if none exists; rejects when git fails (e.g. not a repo).
   */
  async detectDefaultBranch(): Promise<string> {
    const candidates = ["main", "master", "develop"];
    const branches = await this.run(["branch", "--list", ...candidates]);
    for (const candidate of candidates) {
      // `git branch --list` output has "  branch" or "* branch" format
      if (branches.split("\n").some((l) => l.trim().replace(/^\* /, "") === candidate)) {
        return candidate;
      }
    }
    return "main";
  }

  // ---- Branch operations -----------------------------------------------------

  /**
   * Fetch the latest refs from origin for a given branch.
   * Returns true if the fetch succeeded, false if the remote doesn't exist.
   */
  async fetchOrigin(branch: string): Promise<boolean> {
    try {
      await this.run(["fetch", "origin", branch]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Update `origin/<baseBranch>` from origin, and nothing else: no local branch, tag or `FETCH_HEAD`.
   * Rejects when it fails (no remote, no network).
   */
  async fetchUpstreamBase(baseBranch: string): Promise<void> {
    await this.run(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`]);
  }

  /**
   * Fast-forward the local base branch to match origin without checking it out.
   * This keeps the local branch up to date so diffs against it are accurate.
   * Silently skips if there's no remote or the fast-forward fails (e.g. the
   * local branch has diverged).
   */
  async pullBaseBranch(baseBranch: string): Promise<void> {
    const fetched = await this.fetchOrigin(baseBranch);
    if (!fetched) return;
    await this.fastForwardBaseBranch(baseBranch);
  }

  /**
   * Fast-forward the local base branch ref to match origin/<baseBranch>
   * without checking it out. Assumes remote refs are already up to date
   * (i.e. a fetch has already been done). Silently skips if the
   * fast-forward fails (e.g. the local branch has diverged).
   */
  async fastForwardBaseBranch(baseBranch: string): Promise<void> {
    await this.run(["fetch", ".", `origin/${baseBranch}:${baseBranch}`]).catch(() => undefined);
  }

  /**
   * Create a branch from the base branch without checking it out.
   * Pulls the local base branch to match origin first so the new branch
   * (and subsequent diffs against the local base) start from the latest
   * upstream commit. Falls back gracefully for repos without a remote or
   * when the local branch has diverged.
   * Throws if the branch already exists.
   */
  async createBranch(branchName: string, baseBranch: string): Promise<void> {
    await this.pullBaseBranch(baseBranch);
    await this.run(["branch", branchName, baseBranch]);
  }

  /**
   * Makes the local branch exist, without checking it out: as it is (`existing`), else tracking origin's
   * (`tracked`: someone pushed it, from this checkout or another), else new from the base branch
   * (`created`, as `createBranch`). With `create: false` a branch neither has is left `missing`.
   */
  async ensureBranch(branchName: string, baseBranch: string, { create = true }: { create?: boolean } = {}): Promise<"existing" | "tracked" | "created" | "missing"> {
    if (await this.branchExists(branchName)) return "existing";
    if (await this.fetchOrigin(branchName) && await this.remoteBranchExists(branchName)) {
      await this.trackBranch(branchName);
      return "tracked";
    }
    if (!create) return "missing";
    await this.createBranch(branchName, baseBranch);
    return "created";
  }

  /**
   * Check whether a local branch exists.
   */
  async branchExists(branchName: string): Promise<boolean> {
    return this.succeeds(["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`]);
  }

  /**
   * Check whether a remote tracking branch exists (i.e. origin/<branchName>).
   */
  async remoteBranchExists(branchName: string): Promise<boolean> {
    return this.succeeds(["show-ref", "--verify", "--quiet", `refs/remotes/origin/${branchName}`]);
  }

  /**
   * Get the current branch name (HEAD).
   */
  async getCurrentBranch(): Promise<string> {
    const result = await this.run(["rev-parse", "--abbrev-ref", "HEAD"]);
    return result.trim() || "HEAD";
  }

  /**
   * Check out a branch.
   */
  async checkoutBranch(branchName: string): Promise<void> {
    await this.run(["checkout", branchName]);
  }

  /**
   * Delete a local branch. Uses -D (force) so it works even if unmerged.
   * Throws if the branch is currently checked out.
   */
  async deleteBranch(branchName: string): Promise<void> {
    await this.run(["branch", "-D", branchName]);
  }

  // ---- Remote sync operations ------------------------------------------------

  /**
   * Fetch all remote refs from origin.
   * Returns true if the fetch succeeded, false if there's no remote.
   */
  async fetchAll(): Promise<boolean> {
    try {
      await this.run(["fetch", "origin"]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Return commit counts for a branch relative to its base and remote tracking branch.
   * Uses local refs only — always instant. Remote fields are null if no remote tracking
   * branch exists.
   */
  async getSpread(branch: string, baseBranch: string): Promise<Spread> {
    const count = (range: string) => this.run(["rev-list", "--count", range]).then((s) => parseInt(s.trim(), 10) || 0);
    const [aheadBase, behindBase, aheadRemote, behindRemote] = await Promise.all([
      count(`${baseBranch}..${branch}`),
      count(`${branch}..${baseBranch}`),
      count(`origin/${branch}..${branch}`).catch(() => null),
      count(`${branch}..origin/${branch}`).catch(() => null),
    ]);

    return { aheadBase, behindBase, aheadRemote, behindRemote };
  }

  /** Return raw NUL-separated numstat output (`--numstat -z`) for a diff of the working tree against
   * a base or range expression; `untracked` includes untracked files as new files. */
  async getDiffNumstat(baseOrRange: string, { untracked = false }: { untracked?: boolean } = {}): Promise<string> {
    return await this.run(["diff", ...MACHINE_DIFF_FLAGS, "--numstat", "-z", baseOrRange], { untracked });
  }

  /** Stream raw unified diff output (its exact bytes) for a diff against a base or range expression;
   * `untracked` includes untracked files as new files. */
  streamDiffPatch(baseOrRange: string, contextLines = 3, { untracked = false }: { untracked?: boolean } = {}): AsyncGenerator<Uint8Array> {
    return this.stream(["diff", ...MACHINE_DIFF_FLAGS, `-U${contextLines}`, baseOrRange], { untracked });
  }

  /** Total line additions/removals of a branch since its `diffBase`. Local refs only. */
  async getDiffStats(branch: string, baseBranch: string): Promise<DiffStats> {
    const start = await this.diffBase(branch, baseBranch);
    return this.numstatTotals(["diff", "--numstat", start ? `${start}..${branch}` : `${baseBranch}...${branch}`]);
  }

  /** Total line additions/removals of the working tree's tracked files since `commit`. */
  async getDiffStatsSince(commit: string): Promise<DiffStats> {
    return this.numstatTotals(["diff", "--numstat", commit]);
  }

  private async numstatTotals(args: string[]): Promise<DiffStats> {
    const raw = await this.run(args);
    let additions = 0;
    let removals = 0;
    for (const line of raw.trim().split("\n").filter(Boolean)) {
      const [add, rem] = line.split("\t");
      additions += add === "-" ? 0 : parseInt(add, 10) || 0;
      removals += rem === "-" ? 0 : parseInt(rem, 10) || 0;
    }
    return { additions, removals };
  }

  /**
   * Push a branch to origin. Throws on failure.
   */
  async pushBranch(branch: string): Promise<void> {
    await this.run(["push", "origin", branch]);
  }

  /**
   * Rebase a branch onto the base branch.
   * On conflict, aborts and throws. (Agentic conflict resolution is handled at a higher layer.)
   * Restores the previously checked-out branch after the rebase completes.
   */
  async rebaseBranch(branch: string, baseBranch: string): Promise<void> {
    const previousBranch = await this.getCurrentBranch();
    const needsRestore = previousBranch !== branch;

    // Ensure we're on the target branch
    await this.run(["checkout", branch]);
    try {
      await this.run(["rebase", baseBranch]);
    } catch (err) {
      // Abort the in-progress rebase so the repo isn't left in a broken state
      await this.run(["rebase", "--abort"]);
      if (needsRestore) {
        await this.run(["checkout", previousBranch]).catch(() => {});
      }
      throw err;
    }

    // Restore the previously checked-out branch
    if (needsRestore) {
      await this.run(["checkout", previousBranch]).catch(() => {});
    }
  }

  /**
   * Get the commit SHA at the tip of a ref (branch name, HEAD, etc.).
   * Does not check existence — use for refs known to exist (e.g. base branch).
   */
  async revParse(ref: string): Promise<string> {
    const sha = await this.run(["rev-parse", ref]);
    return sha.trim();
  }

  // ---- Merge base ------------------------------------------------------------

  /**
   * Return the best common ancestor (merge-base) of two refs.
   */
  async mergeBase(ref1: string, ref2: string): Promise<string> {
    const sha = await this.run(["merge-base", ref1, ref2]);
    return sha.trim();
  }

  /**
   * Where a diff of `ref` with the base branch starts: the later of its merge bases with the local base
   * branch and with origin's, so a local base branch behind origin does not add what was merged since.
   * Null when it has neither.
   */
  async diffBase(ref: string, baseBranch: string): Promise<string | null> {
    const [local, upstream] = await Promise.all([
      this.findMergeBase(ref, baseBranch),
      this.findMergeBase(ref, this.upstream(baseBranch)),
    ]);
    return this.later(upstream, local);
  }

  /**
   * Where a diff of the working tree since `baseCommit` (a task without a branch of its own) starts: the
   * later of `baseCommit` and HEAD's merge base with origin's base branch. Never the local base branch's:
   * commits on it that are not pushed are the task's work.
   */
  async taskBase(baseCommit: string, baseBranch: string): Promise<string> {
    const upstream = await this.findMergeBase("HEAD", this.upstream(baseBranch));
    return await this.later(baseCommit, upstream) ?? baseCommit;
  }

  /** The later of two commits (the one the other is an ancestor of); `preferred` when neither is. A null
   * one is left out. */
  private async later(preferred: string | null, other: string | null): Promise<string | null> {
    if (!preferred || !other || preferred === other) return preferred ?? other;
    return await this.succeeds(["merge-base", "--is-ancestor", preferred, other]) ? other : preferred;
  }

  /** `ref`'s merge base with `branch`; null when there is none (no such branch, no common history). */
  private async findMergeBase(ref: string, branch: string | null): Promise<string | null> {
    if (!branch) return null;
    return await this.mergeBase(branch, ref).catch((error: unknown) => {
      if (error instanceof GitCommandError) return null;
      throw error;
    }) || null;
  }

  /** Origin's `baseBranch` ref. Null for `HEAD` (a session of no project): no branch, though `origin/HEAD`
   * may exist. */
  private upstream(baseBranch: string): string | null {
    return baseBranch === "HEAD" ? null : `refs/remotes/origin/${baseBranch}`;
  }

  // ---- Tracking branches -----------------------------------------------------

  /**
   * Create a local branch that tracks `origin/<branchName>`.
   */
  async trackBranch(branchName: string): Promise<void> {
    await this.run([
      "branch",
      "--track",
      branchName,
      `origin/${branchName}`,
    ]);
  }

  // ---- Blobs -----------------------------------------------------------------

  /** Resolve a file at a git ref to a blob object and size without reading it. */
  async getGitBlobInfo(ref: string, filePath: string): Promise<GitBlobInfo> {
    const objectId = (await this.run(["rev-parse", "--verify", `${ref}:${filePath}`])).trim();
    const type = (await this.run(["cat-file", "-t", objectId])).trim();
    if (type !== "blob") {
      throw new Error(`Not a file blob: ${ref}:${filePath}`);
    }

    const sizeText = (await this.run(["cat-file", "-s", objectId])).trim();
    return { objectId, size: Number.parseInt(sizeText, 10) || 0 };
  }

  /** Read only the leading bytes from a git blob for MIME sniffing. */
  async readGitBlobPrefix(objectId: string, maxBytes = 8192): Promise<Uint8Array> {
    const proc = await this.spawn(["git", "cat-file", "blob", objectId]);
    const reader = proc.stdout.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;

    try {
      while (total < maxBytes) {
        const next = await reader.read();
        if (next.done) break;

        const bytes = next.value;
        const take = Math.min(bytes.byteLength, maxBytes - total);
        chunks.push(bytes.slice(0, take));
        total += take;

        if (take < bytes.byteLength) break;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }

    const result = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return result;
  }

  /** Stream a git blob without buffering the full content in memory. */
  streamGitBlob(objectId: string): ReadableStream<Uint8Array> {
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    return new ReadableStream<Uint8Array>({
      start: async () => {
        reader = (await this.spawn(["git", "cat-file", "blob", objectId])).stdout.getReader();
      },
      async pull(controller) {
        const next = await reader!.read();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      async cancel() {
        await reader?.cancel().catch(() => undefined);
      },
    });
  }

  // ---- File index/listing commands ---------------------------------------------

  /**
   * List tracked files (`git ls-files`).
   * Returns relative paths for all files in the index.
   */
  async listTrackedFiles(): Promise<string[]> {
    return parseLines(await this.run(["ls-files"]));
  }

  /**
   * List untracked files that are not ignored
   * (`git ls-files --others --exclude-standard`).
   * Returns relative paths for files on disk but not in the index.
   */
  async listUntrackedFiles(): Promise<string[]> {
    return parseLines(await this.run(["ls-files", "--others", "--exclude-standard"]));
  }
}
