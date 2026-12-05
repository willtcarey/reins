import { expect, test } from "bun:test";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { Watchdog, type ProcessEntry, type ProcessTable } from "./watchdog.js";

const MB = 1024 * 1024;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (condition: () => boolean) => { for (let i = 0; i < 300 && !condition(); i++) await Bun.sleep(10); expect(condition()).toBe(true); };

/** A command as a node runs one: a shell leading a group of its own, with a child in its group and a
 * grandchild that started a group of its own; `pids` once it printed them. */
async function command(program = "/bin/sh", args = ["-c", "sleep 60 & echo $!; setsid sleep 60 & echo $!; sleep 60"]) {
  const child = spawn(program, args, { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  child.stdout.on("data", data => { out += data; });
  if (program === "/bin/sh") await until(() => out.trim().split("\n").length === 2);
  const pids = [child.pid!, ...out.trim().split("\n").filter(Boolean).map(Number)];
  return { leader: child.pid!, pids, kill: () => { for (const pid of pids) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } } } };
}

const tables: ProcessTable[] = process.platform === "linux" ? ["proc", "ps"] : ["ps"];
for (const table of tables) {
  test(`with ${table}, a tree over its limit is killed whole, its descendants in other groups included; one under its limit runs on`, async () => {
    const watchdog = new Watchdog({ intervalMs: 20, table });
    const over = await command();
    const under = await command();
    try {
      const used: number[] = [];
      const stopOver = watchdog.watch(() => over.leader, 1, bytes => used.push(bytes));
      const stopUnder = watchdog.watch(() => under.leader, 1024 ** 4, () => { throw new Error("under its limit"); });

      await until(() => over.pids.every(pid => !alive(pid)));
      await Bun.sleep(60);
      stopOver();
      stopUnder();
      expect(used).toHaveLength(1);
      expect(used[0]).toBeGreaterThan(MB);
      expect(under.pids.every(alive)).toBe(true);
    } finally { over.kill(); under.kill(); }
  });
}

test.skipIf(process.platform !== "linux")("from /proc, a process whose name holds spaces and parentheses is read", async () => {
  const program = join(mkdtempSync(join(tmpdir(), "reins-watchdog-")), "a (weird) name");
  copyFileSync("/bin/sleep", program);
  const weird = await command(program, ["60"]);
  try {
    let killed = false;
    new Watchdog({ intervalMs: 20, table: "proc" }).watch(() => weird.leader, 1, () => { killed = true; });
    await until(() => killed && !alive(weird.leader));
  } finally { weird.kill(); }
});

test("one read of the process table per tick serves every command, and none is made once nothing is watched; a command is skipped until its pid is known", async () => {
  const [big, small] = [await command(), await command()];
  try {
    let reads = 0;
    // What the table says each uses; their pids are real, so a kill reaches only them.
    const stand: ProcessTable = async () => {
      reads++;
      return [...big.pids.map(pid => ({ pid, ppid: big.leader, pgid: big.leader, rssBytes: 100 * MB })), ...small.pids.map(pid => ({ pid, ppid: small.leader, pgid: small.leader, rssBytes: MB }))] satisfies ProcessEntry[];
    };
    const watchdog = new Watchdog({ intervalMs: 10, table: stand });
    let bigPid: number | undefined;
    const used: number[] = [];
    const stopBig = watchdog.watch(() => bigPid, 200 * MB, bytes => used.push(bytes));
    const stopSmall = watchdog.watch(() => small.leader, 200 * MB, () => { throw new Error("under its limit"); });

    await until(() => reads >= 3);
    expect(used).toEqual([]);
    bigPid = big.leader;
    await until(() => used.length === 1);
    expect(used).toEqual([300 * MB]);
    await until(() => !big.pids.some(alive));

    stopBig();
    stopSmall();
    const afterStop = reads;
    await Bun.sleep(50);
    expect(reads).toBe(afterStop);
    expect(small.pids.every(alive)).toBe(true);
  } finally { big.kill(); small.kill(); }
});
