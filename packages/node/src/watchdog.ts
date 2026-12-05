/**
 * The memory watchdog (node-contract.md *Memory limit*): where no systemd scope holds a command to the
 * node's limit, it sums the resident memory of each running command's process tree every tick and kills a
 * tree over its limit. One read of the process table per tick serves every command.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export interface ProcessEntry { pid: number; ppid: number; pgid: number; rssBytes: number }

/** Where the process table is read: `/proc` (Linux, read in this process), `ps` (one for every process;
 * macOS, which has no `/proc`), or a stand-in. */
export type ProcessTable = "proc" | "ps" | (() => Promise<ProcessEntry[]>);

interface Watched { pid: () => number | undefined; limitBytes: number; onKill: (usedBytes: number) => void }

export class Watchdog {
  readonly #watched = new Set<Watched>();
  readonly #intervalMs: number;
  readonly #read: () => Promise<ProcessEntry[]>;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #ticking = false;

  /** `intervalMs`: 500 by default. `table`: `/proc` on Linux, `ps` elsewhere by default. */
  constructor({ intervalMs = 500, table = process.platform === "linux" ? "proc" : "ps" }: { intervalMs?: number; table?: ProcessTable } = {}) {
    this.#intervalMs = intervalMs;
    this.#read = table === "proc" ? Watchdog.#procTable() : table === "ps" ? Watchdog.#psTable : table;
  }

  /**
   * Watches the tree of the command whose leader's pid `pid` answers (undefined: not known yet), until the
   * returned function is called. Its tree is its process group (a command leads one) and every descendant
   * of its leader, which a child that started a group of its own still is. Over `limitBytes` of resident
   * memory, every process of the tree gets SIGKILL, and `onKill` hears what the tree used.
   */
  watch(pid: () => number | undefined, limitBytes: number, onKill: (usedBytes: number) => void): () => void {
    const command: Watched = { pid, limitBytes, onKill };
    this.#watched.add(command);
    this.#schedule();
    return () => {
      this.#watched.delete(command);
      if (this.#watched.size === 0) { clearTimeout(this.#timer); this.#timer = undefined; }
    };
  }

  #schedule(): void {
    if (this.#timer === undefined && !this.#ticking && this.#watched.size > 0) this.#timer = setTimeout(() => void this.#tick(), this.#intervalMs);
  }

  async #tick(): Promise<void> {
    this.#timer = undefined;
    this.#ticking = true;
    try {
      const table = await this.#read();
      for (const command of this.#watched) {
        const root = command.pid();
        if (root === undefined) continue;
        const tree = Watchdog.#treeOf(table, root);
        const used = tree.reduce((sum, entry) => sum + entry.rssBytes, 0);
        if (used <= command.limitBytes) continue;
        this.#watched.delete(command);
        for (const target of [-root, ...tree.map(entry => entry.pid)]) {
          try { process.kill(target, "SIGKILL"); } catch { /* already gone */ }
        }
        command.onKill(used);
      }
    } catch (error) {
      console.warn(`[node] memory watchdog: cannot read the process table: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.#ticking = false;
    this.#schedule();
  }

  static #treeOf(table: readonly ProcessEntry[], root: number): ProcessEntry[] {
    const children = new Map<number, ProcessEntry[]>();
    for (const entry of table) children.set(entry.ppid, [...children.get(entry.ppid) ?? [], entry]);
    const tree = new Map<number, ProcessEntry>();
    const pending = table.filter(entry => entry.pid === root || entry.pgid === root);
    while (pending.length > 0) {
      const entry = pending.pop()!;
      if (tree.has(entry.pid)) continue;
      tree.set(entry.pid, entry);
      pending.push(...children.get(entry.pid) ?? []);
    }
    return [...tree.values()];
  }

  /** `/proc/<pid>/stat` of every process. After the command's name, which may hold spaces and parentheses:
   * state, ppid, pgrp, … rss (in pages) is the 22nd field. */
  static #procTable(): () => Promise<ProcessEntry[]> {
    let pageSize: number | undefined;
    return async () => {
      pageSize ??= Watchdog.#pageSize();
      const pids = (await readdir("/proc")).filter(name => /^\d+$/.test(name));
      const entries = await Promise.all(pids.map(async pid => {
        try {
          const line = await readFile(join("/proc", pid, "stat"), "utf8");
          const fields = line.slice(line.lastIndexOf(")") + 2).split(" ");
          const [ppid, pgid, rss] = [fields[1], fields[2], fields[21]].map(field => Number.parseInt(field ?? "", 10));
          return [ppid, pgid, rss].every(Number.isInteger) ? { pid: Number(pid), ppid: ppid!, pgid: pgid!, rssBytes: rss! * pageSize! } : null;
        } catch {
          return null;
        }
      }));
      return entries.filter(entry => entry !== null);
    };
  }

  static #pageSize(): number {
    const size = Number.parseInt(Bun.spawnSync(["getconf", "PAGESIZE"], { stdout: "pipe", stderr: "ignore" }).stdout.toString(), 10);
    return Number.isInteger(size) && size > 0 ? size : 4096;
  }

  /** Its RSS, in KiB: macOS's physical footprint, which Activity Monitor shows, has no command-line reader
   * cheap enough to run per tick. */
  static async #psTable(): Promise<ProcessEntry[]> {
    const child = Bun.spawn(["ps", "-A", "-o", "pid=,ppid=,pgid=,rss="], { stdout: "pipe", stderr: "ignore" });
    const text = await new Response(child.stdout).text();
    await child.exited;
    return text.split("\n").flatMap(line => {
      const [pid, ppid, pgid, rss] = line.trim().split(/\s+/).map(field => Number.parseInt(field, 10));
      return [pid, ppid, pgid, rss].every(Number.isInteger) ? [{ pid: pid!, ppid: ppid!, pgid: pgid!, rssBytes: rss! * 1024 }] : [];
    });
  }
}
