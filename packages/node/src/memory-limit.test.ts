import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEMORY_LIMIT_ENV } from "@reins/node-protocol";
import { MemoryLimits, SCOPE_CLEAR_DELAY_MS, type System } from "./memory-limit.js";

const GB = 1024 ** 3;
const dataDir = () => mkdtempSync(join(tmpdir(), "reins-limits-"));
const OOM_PREFIX = ["/bin/sh", "-c", "{ echo 1000 > /proc/self/oom_score_adj; } 2>/dev/null; exec \"$@\"", "sh"];

/**
 * A Linux machine whose user systemd gives scopes: `systemd-run` is a script that records its arguments
 * (in `recorded`) and runs the command after `--`, as `systemd-run --scope` does; `systemctl`'s calls are
 * kept in `calls` and answered from `result` (a unit's `Result`) and `state` (its `ActiveState` and tasks).
 * `answer` is what the detection's probe scope reports.
 */
function systemd({ answer = "67108864\n", probeCode = 0, result = "success", state = (_unit: string): string => "ActiveState=failed\nTasksCurrent=0" } = {}) {
  const dir = dataDir();
  const systemdRun = join(dir, "systemd-run");
  const recorded = join(dir, "recorded");
  writeFileSync(systemdRun, `#!/bin/sh\nprintf '%s\\n' "$@" > '${recorded}'\nwhile [ "$1" != "--" ]; do shift; done; shift\nexec "$@"\n`, { mode: 0o755 });
  const calls: string[][] = [];
  const fake = { result };
  const programs: Record<string, string> = { "systemd-run": systemdRun, systemctl: "/usr/bin/systemctl" };
  const system: Partial<System> = {
    platform: "linux",
    memoryBytes: 31 * GB,
    which: program => programs[program] ?? null,
    run: async argv => {
      if (argv[0] === systemdRun) return { code: probeCode, stdout: answer };
      calls.push(argv.slice(1));
      if (argv.includes("Result")) return { code: 0, stdout: `${fake.result}\n` };
      if (argv.includes("ActiveState")) return { code: 0, stdout: `${state(argv[3]!)}\n` };
      return { code: 0, stdout: "" };
    },
  };
  return { system, systemdRun, calls, fake, recorded: () => readFileSync(recorded, "utf8").trim().split("\n") };
}

const unitOf = (shell: { env: Record<string, string> }) => shell.env.REINS_COMMAND_UNIT!;
const scopeArgs = (systemdRun: string, unit: string, limit: number) =>
  [systemdRun, "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", `MemoryMax=${limit}`, "-p", "MemorySwapMax=0", "-p", "TasksMax=4096", "--"];

test("a command's limit is the one the server sent, else half the machine's memory; the command does not see it", async () => {
  const limits = new MemoryLimits({ dataDir: dataDir(), system: { platform: "darwin", memoryBytes: 31 * GB } });

  expect(await limits.process(["git", "status"], { [MEMORY_LIMIT_ENV]: String(300 * 1024 * 1024), API_KEY: "x" })).toMatchObject({ limitBytes: 300 * 1024 * 1024, env: { API_KEY: "x" } });
  expect(await limits.process(["git", "status"], { API_KEY: "x" })).toMatchObject({ limitBytes: 15.5 * GB, env: { API_KEY: "x" } });
  expect(await limits.process(["git", "status"], { [MEMORY_LIMIT_ENV]: "lots" })).toMatchObject({ limitBytes: 15.5 * GB, env: {} });
  expect(await limits.confinement()).toEqual({ kind: "watchdog", description: "the watchdog; the default limit is 15.5 GB" });
});

test("on Linux, a process runs in a scope capped at its limit when a probe scope sees its memory limit, with oom_score_adj; otherwise oom_score_adj only; elsewhere as it is", async () => {
  const { system, systemdRun } = systemd();
  const scoped = await new MemoryLimits({ dataDir: dataDir(), system }).process(["git", "status"], { [MEMORY_LIMIT_ENV]: String(2 * GB) });
  const unit = scoped.argv[8]!.replace("--unit=", "");
  expect(unit).toMatch(/^reins-[0-9a-f-]+\.scope$/);
  expect(scoped.argv).toEqual([...OOM_PREFIX, ...scopeArgs(systemdRun, unit, 2 * GB), "git", "status"]);

  const unscoped = [
    systemd({ answer: "max\n" }).system, // the memory controller is not delegated: the scope runs, unlimited
    systemd({ probeCode: 1 }).system, // no user manager to talk to
    { ...systemd().system, which: () => null },
  ];
  for (const fallback of unscoped) {
    const limits = new MemoryLimits({ dataDir: dataDir(), system: fallback });
    expect((await limits.process(["git", "status"], undefined)).argv).toEqual([...OOM_PREFIX, "git", "status"]);
    expect((await limits.confinement()).kind).toBe("watchdog");
  }

  const mac = new MemoryLimits({ dataDir: dataDir(), system: { ...systemd().system, platform: "darwin" } });
  expect((await mac.process(["git", "status"], undefined)).argv).toEqual(["git", "status"]);
});

test("the command shell becomes bash inside its scope, keeping its pid, without the node's variables", async () => {
  const { system, systemdRun, recorded } = systemd();
  const limits = new MemoryLimits({ dataDir: dataDir(), system });
  const shell = await limits.shell({ [MEMORY_LIMIT_ENV]: String(GB), KEPT: "yes" });

  const child = Bun.spawn([shell.shellPath, "-c", "echo $$ $BASH_VERSION $KEPT; env | grep -cE '^(REINS_COMMAND_|REINS_MEMORY)' || true"], { env: { ...process.env, ...shell.env }, stdout: "pipe" });
  const [pid, bashVersion, kept, nodeVariables] = (await new Response(child.stdout).text()).trim().split(/\s+/);
  expect(Number(pid)).toBe(child.pid);
  expect(bashVersion).toBeTruthy();
  expect(kept).toBe("yes");
  expect(nodeVariables).toBe("0");
  expect(recorded()).toEqual([...scopeArgs(systemdRun, shell.env.REINS_COMMAND_UNIT!, GB), "/bin/bash", "-c", expect.stringContaining("echo $$")].slice(1));
});

test("with the watchdog, the command shell writes its pid for the node and becomes bash", async () => {
  const limits = new MemoryLimits({ dataDir: dataDir(), system: { platform: "darwin" } });
  const shell = await limits.shell({ KEPT: "yes" });

  const child = Bun.spawn([shell.shellPath, "-c", "echo $$ $KEPT; env | grep -c '^REINS_COMMAND_' || true"], { env: { ...process.env, ...shell.env }, stdout: "pipe" });
  expect((await new Response(child.stdout).text()).trim().split(/\s+/)).toEqual([String(child.pid), "yes", "0"]);
  expect(readFileSync(shell.env.REINS_COMMAND_PID_FILE!, "utf8").trim()).toBe(String(child.pid));
  expect(await shell.ended(0)).toBeNull();
});

test("a scope the OOM killer ended is a memory kill, in words saying the limit and where to change it", async () => {
  const { system, fake } = systemd({ result: "oom-kill" });
  const limits = new MemoryLimits({ dataDir: dataDir(), system });
  const killed = async (limit: number) => (await limits.shell({ [MEMORY_LIMIT_ENV]: String(limit) })).ended(143);

  expect(await killed(15.5 * GB)).toBe("Killed: the command used more than 15.5 GB of memory (this node's limit, Settings → Nodes)");
  expect(await killed(16 * GB)).toBe("Killed: the command used more than 16 GB of memory (this node's limit, Settings → Nodes)");
  expect(await killed(300 * 1024 * 1024)).toBe("Killed: the command used more than 300 MB of memory (this node's limit, Settings → Nodes)");
  fake.result = "success";
  expect(await killed(GB)).toBeNull();
});

test("a scope ended by a signal or a kill is cleared a moment later, reset when failed and stopped when left empty; an exit of its own is not looked into", async () => {
  let stuck = "";
  const { system, calls } = systemd({ state: unit => unit === stuck ? "ActiveState=active\nTasksCurrent=0" : "ActiveState=failed\nTasksCurrent=0" });
  const limits = new MemoryLimits({ dataDir: dataDir(), system });

  const signalled = await limits.shell(undefined);
  expect(await signalled.ended(137)).toBeNull();
  const aborted = await limits.shell(undefined);
  stuck = unitOf(aborted);
  expect(await aborted.ended(null)).toBeNull();
  const exited = await limits.shell(undefined);
  expect(await exited.ended(1)).toBeNull();

  await Bun.sleep(SCOPE_CLEAR_DELAY_MS + 100);
  expect(calls.filter(call => call[1] === "reset-failed")).toEqual([["--user", "reset-failed", unitOf(signalled)]]);
  // Its command died before systemd moved it into its scope, which never saw a process.
  expect(calls.filter(call => call[1] === "stop")).toEqual([["--user", "stop", stuck]]);
  expect(calls.some(call => call.includes(unitOf(exited)))).toBe(false);
});
