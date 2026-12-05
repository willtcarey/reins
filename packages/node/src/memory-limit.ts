/**
 * How the node holds each command (`pi.exec`) and process (`process.start`) to its memory limit
 * (node-contract.md *Memory limit*). On Linux with the user's systemd, each runs in a transient scope of
 * its own whose memory the kernel caps (`MemoryMax`, no swap); elsewhere the watchdog (`watchdog.ts`) kills
 * a tree over the limit. On Linux each also gets the highest `oom_score_adj`, so a machine out of memory
 * loses a command before the node or the server.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import { MEMORY_LIMIT_ENV } from "@reins/node-protocol";
import { Watchdog } from "./watchdog.js";

/** The machine, as the limits see it. */
export interface System {
  platform: NodeJS.Platform;
  /** Its memory in bytes: a command's limit is half of it when the server sends none. */
  memoryBytes: number;
  /** A program's path on `PATH`, or null. */
  which(program: string): string | null;
  /** Runs `argv` to its end (systemd's commands). */
  run(argv: string[], options: { timeoutMs: number }): Promise<{ code: number | null; stdout: string }>;
}

/** What one command or process is run with, and how it ends. */
export interface LimitedCommand {
  limitBytes: number;
  /** The environment to run it with: the call's without the limit (and, for a shell, with what the command
   * shell reads). */
  env: Record<string, string>;
  /** It started: the watchdog watches it (`pid`, its leader's; a shell's comes from its pid file). */
  watch(pid?: number): void;
  /** Kills what is left of its scope (an abort); its process group is the caller's to kill. */
  kill(): void;
  /** It exited (`exitCode` as a shell reports it, 128 + a signal's number; null when it did not exit by
   * itself): the message saying it was killed for its memory, or null. */
  ended(exitCode: number | null): Promise<string | null>;
}

/** How long after its command ended by a signal or a kill its scope is cleared: once its result was read
 * and systemd is surely done with it. */
export const SCOPE_CLEAR_DELAY_MS = 1_000;

/** How the limits are held, found once. */
type Found =
  | { kind: "scope"; systemdRun: string; systemctl: string }
  | { kind: "watchdog"; oomScoreAdj: boolean };

const OOM_SCORE_ADJ = "{ echo 1000 > /proc/self/oom_score_adj; } 2>/dev/null";
/** Environment variables the command shell reads and removes (the node sets them; they are its own). */
const UNIT_ENV = "REINS_COMMAND_UNIT";
const LIMIT_ENV = "REINS_COMMAND_MEMORY_MAX";
const PID_FILE_ENV = "REINS_COMMAND_PID_FILE";
const SYSTEMD_TIMEOUT_MS = 5_000;

const hostSystem: System = {
  platform: process.platform,
  memoryBytes: totalmem(),
  which: program => Bun.which(program),
  async run(argv, { timeoutMs }) {
    const child = Bun.spawn(argv, { stdout: "pipe", stderr: "ignore", stdin: "ignore", timeout: timeoutMs, killSignal: "SIGKILL" });
    const stdout = await new Response(child.stdout).text();
    return { code: await child.exited, stdout };
  },
};

/** The node's memory limits: `shell` for a `pi.exec`, `process` for a `process.start`. */
export class MemoryLimits {
  readonly #system: System;
  readonly #commands: string;
  readonly #shellPath: string;
  readonly #watchdogIntervalMs: number | undefined;
  /** Found as it is made; the command shell is written once it is. */
  readonly #found: Promise<Found>;
  #watchdog: Watchdog | undefined;

  /** `dataDir`: where the command shell and the commands' pid files go. `system`: this machine's, in part
   * or whole. `watchdogIntervalMs`: the watchdog's tick, 500 ms by default. */
  constructor({ dataDir, system, watchdogIntervalMs }: { dataDir: string; system?: Partial<System>; watchdogIntervalMs?: number }) {
    this.#system = { ...hostSystem, ...system };
    this.#commands = join(dataDir, "commands");
    this.#shellPath = join(dataDir, "command-shell");
    this.#watchdogIntervalMs = watchdogIntervalMs;
    this.#found = this.#detect().then(found => { this.#writeShell(found); return found; });
    this.#found.catch(() => undefined);
  }

  /** How commands are held to their limit here, `description` for the node's log. */
  async confinement(): Promise<{ kind: Found["kind"]; description: string }> {
    const found = await this.#found;
    const how = found.kind === "scope" ? "each command in a systemd scope (MemoryMax, no swap), oom_score_adj 1000"
      : found.oomScoreAdj ? "the watchdog (systemd scopes unavailable), oom_score_adj 1000" : "the watchdog";
    return { kind: found.kind, description: `${how}; the default limit is ${MemoryLimits.#format(this.#defaultLimit)}` };
  }

  /** A `pi.exec`: its command runs in the command shell (`shellPath`, which Pi runs as `<it> -c <command>`). */
  async shell(env: Readonly<Record<string, string>> | undefined): Promise<LimitedCommand & { shellPath: string }> {
    const pidFile = join(this.#commands, `${crypto.randomUUID()}.pid`);
    const { found, unit, command } = await this.#limited(env, pidFile);
    const read: Record<string, string> = found.kind === "scope" ? { [UNIT_ENV]: unit, [LIMIT_ENV]: String(command.limitBytes) } : { [PID_FILE_ENV]: pidFile };
    return { ...command, env: { ...command.env, ...read }, shellPath: this.#shellPath };
  }

  /** A `process.start`: `argv` with what limits it in front. */
  async process(argv: readonly string[], env: Readonly<Record<string, string>> | undefined): Promise<LimitedCommand & { argv: string[] }> {
    const { found, unit, command } = await this.#limited(env, undefined);
    const prefix = found.kind === "scope" || found.oomScoreAdj ? ["/bin/sh", "-c", `${OOM_SCORE_ADJ}; exec "$@"`, "sh"] : [];
    const scope = found.kind === "scope" ? MemoryLimits.#scopeArgs(found.systemdRun, { unit, limit: String(command.limitBytes) }) : [];
    return { ...command, argv: [...prefix, ...scope, ...argv] };
  }

  get #defaultLimit(): number {
    return Math.floor(this.#system.memoryBytes / 2);
  }

  /**
   * Scopes when this is Linux, `systemd-run` and `systemctl` are there, and a scope started with a memory
   * limit sees it in its own cgroup (the user's systemd is reachable and its memory controller delegated);
   * otherwise the watchdog, with `oom_score_adj` on Linux.
   */
  async #detect(): Promise<Found> {
    const { platform, which, run } = this.#system;
    if (platform !== "linux") return { kind: "watchdog", oomScoreAdj: false };
    const [systemdRun, systemctl] = [which("systemd-run"), which("systemctl")];
    const watchdog: Found = { kind: "watchdog", oomScoreAdj: true };
    if (!systemdRun || !systemctl) return watchdog;
    const limit = String(64 * 1024 * 1024);
    const probe = 'cat "/sys/fs/cgroup$(sed -n "s/^0:://p" /proc/self/cgroup)/memory.max"';
    try {
      const { code, stdout } = await run([...MemoryLimits.#scopeArgs(systemdRun, { unit: `reins-probe-${crypto.randomUUID()}.scope`, limit }), "/bin/sh", "-c", probe], { timeoutMs: SYSTEMD_TIMEOUT_MS });
      return code === 0 && stdout.trim() === limit ? { kind: "scope", systemdRun, systemctl } : watchdog;
    } catch {
      return watchdog;
    }
  }

  /** The command shell: it limits itself as `found` says, then becomes `bash`, so the command keeps its pid
   * (and its process group) throughout. With the watchdog it writes its pid where the node reads it. Written
   * atomically, as another node may share the data directory. */
  #writeShell(found: Found): void {
    const bash = existsSync("/bin/bash") ? "/bin/bash" : Bun.which("bash") ?? "sh";
    const lines = ["#!/bin/sh", "# Reins runs the agent's commands through this file (docs/dev/node-contract.md *Memory limit*)."];
    if (found.kind === "scope" || found.oomScoreAdj) lines.push(OOM_SCORE_ADJ);
    lines.push(`[ -z "$${PID_FILE_ENV}" ] || echo $$ > "$${PID_FILE_ENV}"`);
    lines.push(`unit=$${UNIT_ENV} limit=$${LIMIT_ENV}`, `unset ${UNIT_ENV} ${LIMIT_ENV} ${PID_FILE_ENV}`);
    const scope = found.kind === "scope"
      ? MemoryLimits.#scopeArgs(found.systemdRun, { unit: "\0unit", limit: "\0limit" }).map(arg => MemoryLimits.#quote(arg).replace("\0unit", `'"$unit"'`).replace("\0limit", `'"$limit"'`))
      : [];
    lines.push(`exec ${[...scope, MemoryLimits.#quote(bash)].join(" ")} "$@"`);
    mkdirSync(this.#commands, { recursive: true });
    const temporary = `${this.#shellPath}.${process.pid}`;
    writeFileSync(temporary, `${lines.join("\n")}\n`, { mode: 0o755 });
    renameSync(temporary, this.#shellPath);
  }

  async #limited(env: Readonly<Record<string, string>> | undefined, pidFile: string | undefined): Promise<{ found: Found; unit: string; command: LimitedCommand }> {
    const found = await this.#found;
    const { [MEMORY_LIMIT_ENV]: sent, ...rest } = env ?? {};
    const given = Number(sent);
    const limitBytes = sent !== undefined && Number.isSafeInteger(given) && given > 0 ? given : this.#defaultLimit;
    const unit = `reins-${crypto.randomUUID()}.scope`;
    const systemctl = (...args: string[]) => found.kind === "scope" ? this.#system.run([found.systemctl, "--user", ...args], { timeoutMs: SYSTEMD_TIMEOUT_MS }) : undefined;
    /** A scope ended by the OOM killer or a kill stays failed until cleared, and one whose command died as
     * it started (before systemd moved it in) stays active, empty. Its processes left are left alone. */
    const clearScope = async () => {
      const shown = (await systemctl("show", unit, "-p", "ActiveState", "-p", "TasksCurrent"))?.stdout ?? "";
      const state = Object.fromEntries(shown.trim().split("\n").map(line => line.split("=", 2)));
      if (state.ActiveState === "failed") await systemctl("reset-failed", unit);
      else if (state.ActiveState === "active" && state.TasksCurrent === "0") await systemctl("stop", unit);
    };
    const killed = `Killed: the command used more than ${MemoryLimits.#format(limitBytes)} of memory (this node's limit, Settings → Nodes)`;
    let killedForMemory = false;
    let unwatch: (() => void) | undefined;
    const command: LimitedCommand = {
      limitBytes,
      env: rest,
      watch: pid => {
        if (found.kind === "scope") return;
        this.#watchdog ??= new Watchdog({ table: this.#system.platform === "linux" ? "proc" : "ps", ...(this.#watchdogIntervalMs ? { intervalMs: this.#watchdogIntervalMs } : {}) });
        let known = pid;
        const leader = () => known ??= MemoryLimits.#readPid(pidFile);
        unwatch = this.#watchdog.watch(leader, limitBytes, () => { killedForMemory = true; });
      },
      kill: () => { void systemctl("kill", "--signal=SIGKILL", unit)?.catch(() => undefined); },
      ended: async exitCode => {
        unwatch?.();
        if (pidFile) rmSync(pidFile, { force: true });
        if (killedForMemory) return killed;
        if (found.kind !== "scope" || (exitCode !== null && exitCode <= 128)) return null;
        setTimeout(() => void clearScope().catch(() => undefined), SCOPE_CLEAR_DELAY_MS).unref();
        // An OOM kill ends a scope's processes by a signal: SIGKILL for its victim, SIGTERM for the rest.
        if (exitCode === null) return null;
        try {
          return (await systemctl("show", unit, "-p", "Result", "--value"))!.stdout.trim() === "oom-kill" ? killed : null;
        } catch {
          return null;
        }
      },
    };
    return { found, unit, command };
  }

  /** `systemd-run` and its arguments up to the command: a transient scope named `unit`, capped at `limit`
   * bytes with no swap, and enough tasks for a parallel build, not for a fork bomb. No `--collect`: a scope
   * the kernel's OOM killer ended stays failed, so the node can read why (`Result=oom-kill`), then clears
   * it; one that ends otherwise is unloaded by itself. */
  static #scopeArgs(systemdRun: string, { unit, limit }: { unit: string; limit: string }): string[] {
    return [systemdRun, "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", `MemoryMax=${limit}`, "-p", "MemorySwapMax=0", "-p", "TasksMax=4096", "--"];
  }

  static #quote(text: string): string {
    return `'${text.replaceAll("'", "'\\''")}'`;
  }

  /** "15.5 GB", "300 MB" (powers of 1024, as the machine's memory is counted). */
  static #format(bytes: number): string {
    const gb = bytes / 1024 ** 3;
    return gb >= 1 ? `${Number(gb.toFixed(1))} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
  }

  static #readPid(pidFile: string | undefined): number | undefined {
    if (!pidFile) return undefined;
    try {
      const pid = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
      return Number.isInteger(pid) && pid > 0 ? pid : undefined;
    } catch {
      return undefined;
    }
  }
}
