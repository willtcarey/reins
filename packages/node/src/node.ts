import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NodeRejection, type FsInfo, type FsInfoResult, type FsList, type FsListResult, type FsPath, type FsPathResult, type FsRead, type FsReadResult, type FsWrite,
  type FsWriteResult, type NodeReload, type PiExec, type PiExecAttach, type PiExecAttachResult, type PiExecKill, type PiExecKillResult, type ProcessExit,
  type ProcessAttach, type ProcessAttachResult, type ProcessStart, type ProcessStartResult, type ProcessStop, type ProcessStopResult, type ProcessWrite,
} from "@reins/node-protocol";
import { createProcesses } from "./processes.js";
import { createFiles, partialWrites } from "./files.js";
import { createPiExec } from "./pi-exec.js";
import { MemoryLimits } from "./memory-limit.js";

/** A stream's content. In a text stream, text or bytes decoded as UTF-8 (invalid sequences become
 * U+FFFD); in a binary stream, bytes (text is sent as its UTF-8) crossing as base64. Each item is sent as
 * one chunk, or several when it is over `STREAM_CHUNK_BYTES`. A `ReadableStream` is one. What the
 * iteration returns, if anything, is the stream's `exit` (a process stream). */
export type StreamSource = AsyncIterable<string | Uint8Array, ProcessExit | void>;
/** Starts a stream's source. `signal` aborts when the stream is cancelled or its connection closes:
 * stop producing for it then (a file read stops; a command's or process's output is kept for an attach). The connection also finishes the iteration (`return()`:
 * a generator runs its `finally`, a `ReadableStream` is cancelled). See node-transport.md *Streams*. */
export type OpenStreamSource = (signal: AbortSignal) => StreamSource;

/** The node's commands: one method per server→node wire method, taking its params and returning its wire
 * result. `connectNode` serves each. A definite rejection throws `NodeRejection`; any other exception is
 * sent as `internal`. */
export interface NodeCommands {
  /** `process.start`: starts the process and returns its pid and the source of its output stream (binary:
   * stdout and stderr as frames), which the connection serves under the request's `streamId`. Stopping that
   * source leaves the process running, for an attach within the grace period. */
  startProcess(input: ProcessStart): Promise<{ result: ProcessStartResult; source: OpenStreamSource }>;
  /** `process.attach`: where its output stream starts again, what was lost, and the source of it (binary). */
  attachProcess(input: ProcessAttach): Promise<{ result: ProcessAttachResult; source: OpenStreamSource }>;
  /** `process.write`: answered once the process's stdin has taken the bytes. */
  writeProcess(input: ProcessWrite): Promise<Record<string, never>>;
  /** `process.stop`. */
  stopProcess(input: ProcessStop): Promise<ProcessStopResult>;
  /** `fs.info`. */
  fileInfo(input: FsInfo): Promise<FsInfoResult>;
  /** `fs.list`. */
  listDirectory(input: FsList): Promise<FsListResult>;
  /** `fs.read`: the result and the source of its (binary) stream, the file's bytes. */
  readFile(input: FsRead): Promise<{ result: FsReadResult; source: OpenStreamSource }>;
  /** `fs.write`. */
  writeFile(input: FsWrite): Promise<FsWriteResult>;
  /** `fs.absolutePath`. */
  absolutePath(input: FsPath): Promise<FsPathResult>;
  /** `fs.canonicalPath`. */
  canonicalPath(input: FsPath): Promise<FsPathResult>;
  /** `node.reload`: answers before the reload happens (see `nodeReloadParams`). */
  reload(input: NodeReload): Promise<{ scheduled: true }>;
  /** `pi.exec`: starts the command and returns the source of its output stream (text). */
  piExec(input: PiExec): Promise<OpenStreamSource>;
  /** `pi.execAttach`: where its output stream starts and the source of it (text). */
  piExecAttach(input: PiExecAttach): Promise<{ result: PiExecAttachResult; source: OpenStreamSource }>;
  /** `pi.execKill`. */
  piExecKill(input: PiExecKill): Promise<PiExecKillResult>;
}

/**
 * One node (ADR-029): a process, file and command host for the sources on its machine. Each command is its own method,
 * taking and returning its wire params/result (`connectNode` serves them as-is). A definite rejection
 * throws `NodeRejection` (`invalid_request`; `not_found`; `unavailable`, retryable); any other exception
 * is a node failure, sent as `internal`. It holds nothing durable: only the shell commands and processes it runs.
 */
export interface Node extends NodeCommands {
  /**
   * Resolves `paused` once cutting the node off would lose nothing: no shell command (`pi.exec`) running
   * or with output still to send. Meanwhile a new `pi.exec` is refused `unavailable`
   * (retryable); other commands are served. At `timeoutMs` it resolves anyway with `force`; without, it
   * accepts commands again and resolves not paused. `blocking` names the commands it was still waiting for.
   */
  pause(options: { timeoutMs: number; force?: boolean }): Promise<{ paused: boolean; blocking: string[] }>;
  /** The one teardown (process shutdown on SIGTERM/SIGINT, a reload, or a test): refuses new commands,
   * kills its shell commands and stops its processes, resolving once they have ended. Pause first, so no
   * shell command is cut off. */
  shutdown(): Promise<void>;
}

/** What restarts the node for `node.reload` (its process owner, under the supervisor). */
export interface NodeReloader {
  /** Throws when the node's new code does not build. */
  check(): Promise<void>;
  /** Ends the node once it is paused; something else starts it again on its new code. */
  restart(): void;
  /** How long the reload waits for the node to pause: `RELOAD_DRAIN_TIMEOUT_MS` by default. */
  drainTimeoutMs?: number;
}

export interface NodeOptions {
  /** Serves `node.reload`; a node without it refuses (nothing would restart it). */
  reload?: NodeReloader;
  /** How long a command (`pi.exec`) with no stream open is kept before it is killed and forgotten:
   * `EXEC_GRACE_MS` by default. */
  execGraceMs?: number;
  /** How much of a command's output the node keeps for a server picking it up again: `EXEC_TAIL_BYTES`
   * by default. */
  execTailBytes?: number;
  /** How long a process (`process.start`) with no stream open runs on before it is stopped: `PROCESS_GRACE_MS`
   * by default. */
  processGraceMs?: number;
  /** How much of a process's output the node keeps for a server attaching again: `PROCESS_TAIL_BYTES` by
   * default. */
  processTailBytes?: number;
  /** How many processes (`process.start`) may run at once: `MAX_NODE_PROCESSES` by default. */
  maxProcesses?: number;
  /** How long a stopped process has between SIGTERM and SIGKILL: `PROCESS_STOP_GRACE_MS` by default. */
  processStopGraceMs?: number;
  /** How its commands and processes are held to their memory limit: a new `MemoryLimits` in `dataDir`
   * by default. */
  limits?: MemoryLimits;
  /** The node's own files, none of them durable: the chunks of `fs.write`s not finished yet and the shell its
   * commands run in. A new
   * temporary directory by default, which `shutdown` removes (the node process passes `~/.reins` or
   * `REINS_NODE_DATA_DIR`). */
  dataDir?: string;
}
/** How long a reload waits for the shell commands to exit before it is cancelled (or, forced, cuts
 * off what is still in flight). */
export const RELOAD_DRAIN_TIMEOUT_MS = 60_000;
/** How often a pause checks whether anything is still in flight. */
const PAUSE_POLL_MS = 10;

/** Starts a node. Every call is a new node. Takes no in-process server dependency. */
export function startNode({ dataDir: givenDataDir, reload: reloader, execGraceMs, execTailBytes, maxProcesses, processStopGraceMs, processGraceMs, processTailBytes, limits: givenLimits }: NodeOptions = {}): Node {
  const dataDir = givenDataDir ?? mkdtempSync(join(tmpdir(), "reins-node-"));
  const partials = partialWrites(dataDir);
  // Writes a previous run of the node left unfinished.
  partials.clear();
  const files = createFiles(partials);
  const limits = givenLimits ?? new MemoryLimits({ dataDir });
  const host = createPiExec({ limits, graceMs: execGraceMs, tailBytes: execTailBytes });
  const processes = createProcesses({
    limits,
    ...(maxProcesses === undefined ? {} : { maxProcesses }), ...(processStopGraceMs === undefined ? {} : { stopGraceMs: processStopGraceMs }),
    ...(processGraceMs === undefined ? {} : { graceMs: processGraceMs }), ...(processTailBytes === undefined ? {} : { tailBytes: processTailBytes }),
  });
  let running = true;
  // While the node pauses (a reload or shutdown), new shell commands are refused.
  let pausing = false;
  let reloading = false;
  const started = () => { if (!running) throw new Error("Node stopped"); };
  const node: Node = {
    // Not refused while the node pauses, unlike a shell command: a pause does not wait for processes,
    // and a reload stops them.
    async startProcess(input) { started(); return processes.start(input); },
    async attachProcess(input) { started(); return processes.attach(input); },
    async writeProcess(input) { started(); return processes.write(input); },
    async stopProcess(input) { started(); return processes.stop(input); },
    async fileInfo(input) { started(); return files.info(input); },
    async listDirectory(input) { started(); return files.list(input); },
    async readFile(input) { started(); return files.read(input); },
    async writeFile(input) { started(); return files.write(input); },
    async absolutePath(input) { started(); return files.absolutePath(input); },
    async canonicalPath(input) { started(); return files.canonicalPath(input); },
    async piExec(input) {
      started();
      // Refused rather than held while the node pauses, so new commands cannot keep a reload from
      // draining; the server sends it again (it was not run), to this node once the pause ends or to the
      // next one.
      if (pausing) throw new NodeRejection("unavailable", "The node is pausing to restart: the command was not started", true);
      return host.exec(input);
    },
    async piExecAttach(input) { started(); return host.attach(input); },
    async piExecKill(input) { started(); return host.kill(input); },
    async pause({ timeoutMs, force = false }) {
      pausing = true;
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const blocking = host.busy();
        if (blocking.length === 0) return { paused: true, blocking };
        if (Date.now() >= deadline) {
          if (!force) pausing = false;
          return { paused: force, blocking };
        }
        await new Promise(resolve => setTimeout(resolve, PAUSE_POLL_MS));
      }
    },
    async reload({ force }) {
      started();
      if (!reloader) throw new NodeRejection("unavailable", "Nothing would restart this node (it is not supervised): restart it to load new code");
      if (reloading) return { scheduled: true };
      try { await reloader.check(); }
      catch (error) { throw new NodeRejection("invalid_request", `The node's new code does not build: ${error instanceof Error ? error.message : String(error)}`); }
      if (reloading) return { scheduled: true };
      reloading = true;
      const timeoutMs = reloader.drainTimeoutMs ?? RELOAD_DRAIN_TIMEOUT_MS;
      // Answered before the reload: the caller's own tool call is one of the things it waits for. With
      // nothing in flight it pauses at once; the restart waits a turn so the answer goes out first.
      void node.pause({ timeoutMs, ...(force ? { force } : {}) }).then(({ paused, blocking }) => {
        if (paused) { setTimeout(() => reloader.restart(), 0); return; }
        reloading = false;
        console.warn(`[node] reload cancelled: still busy after ${timeoutMs}ms: ${blocking.join(", ")}`);
      });
      return { scheduled: true };
    },
    async shutdown(): Promise<void> {
      running = false;
      // Its commands run in process groups of their own: nothing else would stop them.
      host.close();
      await processes.close();
      if (givenDataDir === undefined) rmSync(dataDir, { recursive: true, force: true });
    },
  };
  return node;
}
