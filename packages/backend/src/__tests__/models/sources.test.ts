import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { useTestDb } from "../helpers/test-db.js";
import { createAppState, type TestAppState } from "../helpers/app-state.js";
import { connectLoopbackNode, loopbackLink, stopLoopbackNode } from "../helpers/loopback-node.js";
import { BASE_BRANCH_FETCH_INTERVAL_MS, CheckoutNotFoundError, ensureSource, SourceModel } from "../../models/sources.js";
import { upsertSource } from "../../node-store.js";
import { git, mergeUpstream, useTestRepo } from "../helpers/test-repo.js";
import { NodeNotFoundError } from "../../models/nodes.js";
import { Models } from "../../models/models.js";
import { getDb } from "../../app-globals.js";

const sources = () => getDb().query("SELECT node_id, path FROM sources ORDER BY id").all();

describe("ensureSource", () => {
  let state: TestAppState;
  let dir: string;

  useTestDb();

  beforeEach(() => {
    state = createAppState();
    dir = mkdtempSync(join(tmpdir(), "reins-location-"));
  });
  afterEach(async () => {
    await stopLoopbackNode(state);
    await state.nodes.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("makes a location the node confirms is a directory, once: the same node and path are the same source", async () => {
    connectLoopbackNode(state);
    await loopbackLink(state).ready();
    const nodes = new Models(state).nodes;

    const made = await ensureSource("internal", dir, nodes);
    const again = await ensureSource("internal", `${dir}/`, nodes);

    expect(made.record).toEqual({ id: made.id, node_id: "internal", path: dir });
    expect(again.id).toBe(made.id);
    expect(sources()).toEqual([{ node_id: "internal", path: dir }]);
  });

  test("a known location is returned without its node, which may be offline", async () => {
    getDb().query("INSERT INTO sources (node_id, path) VALUES ('internal', ?)").run(dir);

    expect((await ensureSource("internal", dir, new Models(state).nodes)).path).toBe(dir);
  });

  test("refuses a new location that is relative, on a removed or unknown node, or not a directory there, keeping nothing", async () => {
    getDb().exec("INSERT INTO nodes (id, name, removed_at) VALUES ('gone', 'Gone', '2026-10-11T09:00:00.000Z')");
    connectLoopbackNode(state);
    await loopbackLink(state).ready();
    const nodes = new Models(state).nodes;

    await expect(ensureSource("internal", "relative/path", nodes)).rejects.toThrow(CheckoutNotFoundError);
    await expect(ensureSource("gone", dir, nodes)).rejects.toThrow(NodeNotFoundError);
    await expect(ensureSource("nowhere", dir, nodes)).rejects.toThrow(NodeNotFoundError);
    await expect(ensureSource("internal", join(dir, "missing"), nodes)).rejects.toThrow(CheckoutNotFoundError);
    expect(sources()).toEqual([]);
  });
});

describe("fetchBaseBranchNowAndThen", () => {
  let state: TestAppState;
  const repo = useTestRepo({ withRemote: true });

  useTestDb();

  beforeEach(async () => {
    state = createAppState();
    connectLoopbackNode(state);
    await loopbackLink(state).ready();
  });
  afterEach(async () => {
    await stopLoopbackNode(state);
    await state.nodes.close();
  });

  const sourceOf = (dir: string) => new SourceModel(state.nodes, upsertSource("internal", dir));
  const originMain = () => git(repo.dir, ["rev-parse", "refs/remotes/origin/main"]);

  test("fetches origin's base branch at its first call, then at most once per interval, moving only origin's ref", async () => {
    const localMain = await git(repo.dir, ["rev-parse", "main"]);
    const first = await mergeUpstream(repo, ["one.txt"], { fetch: false });
    const at = Date.now();

    await sourceOf(repo.dir).fetchBaseBranchNowAndThen("main", at);
    expect(await originMain()).toBe(first);

    const second = await mergeUpstream(repo, ["two.txt"], { fetch: false });
    await sourceOf(repo.dir).fetchBaseBranchNowAndThen("main", at + BASE_BRANCH_FETCH_INTERVAL_MS - 1);
    expect(await originMain()).toBe(first);

    await sourceOf(repo.dir).fetchBaseBranchNowAndThen("main", at + BASE_BRANCH_FETCH_INTERVAL_MS);
    expect(await originMain()).toBe(second);
    expect(await git(repo.dir, ["rev-parse", "main"])).toBe(localMain);
  });

  test("a failed fetch (no remote) is skipped quietly", async () => {
    await git(repo.dir, ["remote", "remove", "origin"]);

    await sourceOf(repo.dir).fetchBaseBranchNowAndThen("main");
  });
});
