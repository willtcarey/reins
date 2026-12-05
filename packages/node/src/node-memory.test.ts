/**
 * The node's memory limit end to end (`startNode`): commands (`pi.exec`) and processes (`process.start`)
 * under the watchdog and, where this machine has them, in systemd scopes. Every allocation here stops
 * by itself at `HOG_CAP_MB`, whatever the limit does.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEMORY_LIMIT_ENV, outputParser, type ExecRecord } from "@reins/node-protocol";
import { MemoryLimits, type System } from "./memory-limit.js";
import { startNode, type Node, type OpenStreamSource } from "./node.js";

const MB = 1024 * 1024;
const LIMIT = 150 * MB;
const HOG_CAP_MB = 400;
/** Allocates (and touches) 10 MB every 20 ms up to `HOG_CAP_MB`, then waits. */
const hog = `'${process.execPath}' -e 'const kept = []; console.log("allocating"); for (let i = 0; i < ${HOG_CAP_MB / 10}; i++) { kept.push(Buffer.alloc(10 * 1024 * 1024, 1)); await Bun.sleep(20); } console.log("done"); await Bun.sleep(5000)'`;
const parseRecord = (text: string): ExecRecord => JSON.parse(text);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (condition: () => boolean, tries = 400) => { for (let i = 0; i < tries && !condition(); i++) await Bun.sleep(10); expect(condition()).toBe(true); };

/** Runs a command on the node and reads its records; `stop()` stops its stream (the link lost). */
async function exec(node: Node, command: string, options: { timeout?: number; env?: Record<string, string> } = {}) {
  const execId = crypto.randomUUID();
  const cwd = tmpdir();
  const source = await node.piExec({ cwd, streamId: crypto.randomUUID(), execId, command, options: { env: { [MEMORY_LIMIT_ENV]: String(LIMIT), ...options.env }, ...(options.timeout ? { timeout: options.timeout } : {}) } });
  const stream = new AbortController();
  const records: ExecRecord[] = [];
  const read = (from: OpenStreamSource, signal: AbortSignal) => (async () => {
    for await (const line of from(signal)) for (const text of String(line).split("\n").filter(Boolean)) records.push(parseRecord(text));
    return records.find(record => "exit" in record);
  })();
  const ended = read(source, stream.signal);
  ended.catch(() => undefined);
  const text = () => records.flatMap(record => "update" in record ? [record.update.kind === "append" ? record.update.text : record.update.kind === "replace" ? record.update.output.text : ""] : []).join("");
  return {
    execId, text, ended,
    exit: async () => { const record = await ended; return record && "exit" in record ? record.exit : undefined; },
    stop: () => stream.abort(),
  };
}

/** Starts a process on the node and reads its output. */
async function started(node: Node, command: string, env: Record<string, string> = { [MEMORY_LIMIT_ENV]: String(LIMIT) }) {
  const { result, source } = await node.startProcess({ cwd: tmpdir(), streamId: crypto.randomUUID(), processId: crypto.randomUUID(), command, env, stdin: false });
  const output: Record<"stdout" | "stderr", string> = { stdout: "", stderr: "" };
  const parser = outputParser((channel, data) => { output[channel] += Buffer.from(data).toString("utf8"); });
  const exit = (async () => {
    const iterator = source(new AbortController().signal)[Symbol.asyncIterator]();
    for (;;) {
      const step = await iterator.next();
      if (step.done) { parser.end(); return step.value || undefined; }
      parser.push(typeof step.value === "string" ? Buffer.from(step.value) : step.value);
    }
  })();
  return { pid: result.pid, output, exit };
}

const KILLED = "Killed: the command used more than 150 MB of memory (this node's limit, Settings → Nodes)";
/** A node on this machine as it is, or as it would be without systemd, or as macOS (its `ps`, no
 * `oom_score_adj`). */
const node = (system: Partial<System> = {}) => {
  const dataDir = mkdtempSync(join(tmpdir(), "reins-node-memory-"));
  return startNode({ dataDir, limits: new MemoryLimits({ dataDir, system, watchdogIntervalMs: 50 }) });
};
const machines: Array<[string, Partial<System>]> = [
  ["systemd scopes", {}],
  ["the watchdog, as on Linux without systemd", { which: () => null }],
  ["the watchdog, as on macOS", { platform: "darwin" }],
];

for (const [name, system] of machines) {
  describe(`with ${name}`, async () => {
    const kind = (await new MemoryLimits({ dataDir: mkdtempSync(join(tmpdir(), "reins-node-memory-")), system }).confinement()).kind;
    // Scopes only where this machine has them; the watchdog anywhere.
    const confinement = name === "systemd scopes" && kind !== "scope" ? null : { kind };

    test.skipIf(!confinement)("a command over the node's limit is killed with a message saying so, keeping its output; the next command runs", async () => {
      const limited = node(system);
      try {
        const over = await exec(limited, `echo before; ${hog}`);
        expect(await over.exit()).toEqual({ ok: false, error: { code: "unknown", message: KILLED } });
        expect(over.text()).toContain("before\nallocating\n");
        expect(over.text()).not.toContain("done");

        const next = await exec(limited, "echo fine");
        expect(await next.exit()).toMatchObject({ ok: true, value: { exitCode: 0 } });
        expect(next.text()).toBe("fine\n");
      } finally { await limited.shutdown(); }
    }, 20_000);

    test.skipIf(!confinement)("a process over the node's limit is killed, and its stderr ends with the same message", async () => {
      const limited = node(system);
      try {
        const over = await started(limited, hog);
        const exit = await over.exit;
        expect(exit?.code === 0).toBe(false);
        expect(over.output.stdout).toBe("allocating\n");
        expect(over.output.stderr).toEndWith(`${KILLED}\n`);

        const next = await started(limited, "echo fine; exit 3");
        expect(await next.exit).toEqual({ code: 3, signal: null });
        expect(next.output).toEqual({ stdout: "fine\n", stderr: "" });
      } finally { await limited.shutdown(); }
    }, 20_000);

    test.skipIf(!confinement)("aborting a command and its timeout still kill its whole tree, a child in a group of its own included", async () => {
      const limited = node(system);
      try {
        const tree = "sleep 300 & echo $!; setsid sleep 300 & echo $!; sleep 300";
        const aborted = await exec(limited, tree);
        await until(() => aborted.text().split("\n").length === 3);
        const pids = aborted.text().trim().split("\n").map(Number);
        expect(await limited.piExecKill({ execId: aborted.execId })).toEqual({ killed: true });
        expect(await aborted.exit()).toMatchObject({ ok: false, error: { code: "aborted" } });
        await until(() => !alive(pids[0]!));
        // Escaped the group: only a scope reaches it.
        if (confinement!.kind === "scope") await until(() => !alive(pids[1]!));
        else process.kill(pids[1]!, "SIGKILL");

        const timedOut = await exec(limited, tree, { timeout: 1 });
        expect(await timedOut.exit()).toMatchObject({ ok: false, error: { code: "timeout" } });
        const [child, escaped] = timedOut.text().trim().split("\n").map(Number);
        await until(() => !alive(child!));
        if (confinement!.kind === "scope") await until(() => !alive(escaped!));
        else process.kill(escaped!, "SIGKILL");
      } finally { await limited.shutdown(); }
    }, 20_000);

    test.skipIf(!confinement)("a command whose stream dropped is attached to again, its output and exit intact", async () => {
      const limited = node(system);
      try {
        const command = await exec(limited, "echo one; sleep 0.5; echo two");
        await until(() => command.text() === "one\n");
        command.stop();
        await command.ended.catch(() => undefined);
        const { result, source } = await limited.piExecAttach({ streamId: crypto.randomUUID(), execId: command.execId, offset: 0 });
        expect(result.offset).toBe(0);
        const records: ExecRecord[] = [];
        for await (const line of source(new AbortController().signal)) for (const text of String(line).split("\n").filter(Boolean)) records.push(parseRecord(text));
        expect(records.at(-1)).toMatchObject({ exit: { ok: true, value: { exitCode: 0 } } });
        expect(JSON.stringify(records)).toContain("two");
      } finally { await limited.shutdown(); }
    }, 20_000);

    test.skipIf(!confinement || process.platform !== "linux" || system.platform === "darwin")("on Linux a command and a process ask the kernel to be killed first when the machine runs out of memory", async () => {
      const limited = node(system);
      try {
        const command = await exec(limited, "cat /proc/self/oom_score_adj; cat /proc/self/cgroup");
        await command.exit();
        const [score, cgroup] = command.text().trim().split("\n");
        expect(score).toBe("1000");
        if (confinement!.kind === "scope") expect(cgroup).toMatch(/\/reins-[0-9a-f-]+\.scope$/);

        const started_ = await started(limited, "cat /proc/self/oom_score_adj");
        await started_.exit;
        expect(started_.output.stdout).toBe("1000\n");
      } finally { await limited.shutdown(); }
    }, 20_000);
  });
}

test("a scope holds its command to the limit the server sent, without swap", async () => {
  const scoped = node();
  try {
    if ((await new MemoryLimits({ dataDir: mkdtempSync(join(tmpdir(), "reins-node-memory-")) }).confinement()).kind !== "scope") return;
    const command = await exec(scoped, `d=/sys/fs/cgroup$(sed -n "s/^0:://p" /proc/self/cgroup); cat $d/memory.max $d/memory.swap.max`);
    await command.exit();
    expect(command.text()).toBe(`${LIMIT}\n0\n`);
    expect(readFileSync("/proc/self/oom_score_adj", "utf8").trim()).not.toBe("1000");
  } finally { await scoped.shutdown(); }
});
