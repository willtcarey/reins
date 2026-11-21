/* eslint-disable typescript-eslint/consistent-type-assertions -- vendor unions require explicit boundary projection */
import {
  AgentHarness,
  BACKGROUND_CONTEXT,
  convertToLlm,
  type AgentHarness as AgentHarnessInstance,
  type AgentHarnessOptions,
  type AgentLane,
  StorageBackedSession,
  type AgentMessage,
  type Entry,
  type ExecutionEnv,
  type HarnessEvent,
  type OpenOperation,
  type Storage,
} from "@taco-ai/pi-harness";
import type { AssistantMessageEvent, Message, Models } from "@earendil-works/pi-ai";
import type { AssistantStreamEvent, ConversationEntry, PromptBlock, RuntimeMessage, AgentRuntimeEvent, RuntimeOperationError } from "./events.js";
import type { PauseGate, RunInput, SessionRuntime } from "../state.js";
import type { ProviderBlock } from "./attachments.js";
import type { ReferenceToolImages } from "./tool-images.js";
import { MAIN_LANE } from "./lane.js";
import { logger } from "../logger.js";

/**
 * A session's runtime on the server (ADR-029): AgentHarness over the session's storage. Slash expansion is
 * asynchronous (it may need the session's node), and a run may be prepared before its first model request
 * (`prepareRun`: its node waited for, the extensions' hooks, its system prompt; a pause point).
 */

type ClientPromptContent = PromptBlock[];
/** How many of the newest entries are looked through for an input just admitted (it is at the tip). */
const ADMITTED_ENTRY_WINDOW = 16;
export interface RuntimeRunOutcome {
  runId: string;
  tipId: string | null;
  status: "completed" | "failed" | "aborted";
  error?: RuntimeOperationError;
}
export interface RuntimeLifecycleSink {
  started(runId: string): void;
  /** May return the application of the run's end: the runtime is busy until it resolves. */
  settled(runtime: AgentHarnessPiRuntime, outcome: RuntimeRunOutcome): void | Promise<void>;
  /** Resolves once what it was told has been applied; closing the runtime waits for it. */
  flush?(): Promise<void>;
}
export interface RuntimePromptOptions {
  reinsId?: string;
  metadata?: Record<string, unknown>;
}
export interface RuntimePromptSubmission { messageId: string }
/** The model a session selects is not in the server's model catalog. */
export class ModelNotFoundError extends Error {
  constructor(readonly provider: string, readonly modelId: string) {
    super(`Model not found: ${provider}/${modelId}`);
    this.name = "ModelNotFoundError";
  }
}
export interface SetRuntimeModelParams { provider: string; modelId: string; thinkingLevel?: string | null }
/** Compacting was refused, and nothing was started. Recognised by its `name`: the runtime may run another
 * app's code. */
export class CompactionRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompactionRefusedError";
  }
}

/** Attachment references to provider bytes (the runtime's attachment cache in front of the store). */
type HydratePrompt = (sessionId: string, content: ClientPromptContent) => Promise<ProviderBlock[]>;
/** Rewrites submitted prompt/steer content and its metadata before admission (slash expansion of skills). */
type ExpandPrompt = (content: ClientPromptContent, metadata: Record<string, unknown>) => Promise<{ content: ClientPromptContent; metadata: Record<string, unknown> }>;
/**
 * Prepares a run: called once per run, at its first drive by this runtime (Pi's `before_drive`, before the run's
 * start is committed or its next step is taken: nothing of a request is recorded yet, a clean pause point). It
 * gets the run's input (null for a run this runtime resumes) and gives the system prompt and the input that
 * replaces it, if any. It may wait (for the session's node, for an extension's hook), calling `waiting(true)`
 * meanwhile, and stops when `signal` aborts (the run is aborted, or the runtime closes). Rejecting fails the
 * run with the error's message and code (`failureCode`).
 */
export type PrepareRun = (run: { signal: AbortSignal; waiting(waiting: boolean): void; input: RunInput | null }) => Promise<{ systemPrompt: string; input?: RunInput | null }>;

type ImageReference = Extract<ClientPromptContent[number], { type: "image" }>;
function isImageReference(block: unknown): block is ImageReference {
  return typeof block === "object" && block !== null && "type" in block && block.type === "image" && "attachmentId" in block && !("data" in block);
}

interface ReinsInputMessage {
  role: "reinsInput";
  content: ClientPromptContent;
  reinsId: string;
  metadata: Record<string, unknown>;
  timestamp: number;
}

declare module "@taco-ai/pi-harness" {
  interface CustomAgentMessages { reinsInput: ReinsInputMessage }
}

function createReinsInputMessage(content: ClientPromptContent, reinsId: string = crypto.randomUUID(), metadata: Record<string, unknown> = {}): ReinsInputMessage {
  return { role: "reinsInput", content, reinsId, metadata, timestamp: Date.now() };
}

function assertOk<T>(result: { ok: true; value: T } | { ok: false; error: { name: string; message?: string } }): T {
  if (!result.ok) throw new Error(result.error.message ?? result.error.name);
  return result.value;
}

function sourceSessionId(metadata: Record<string, unknown>): string | undefined {
  return typeof metadata.sourceSessionId === "string" && metadata.sourceSessionId.length > 0
    ? metadata.sourceSessionId
    : undefined;
}

/** Where an input's details begin (`metadata.details.start`, set by `submitToSession`). */
function detailsStart(metadata: Record<string, unknown>, content: readonly unknown[]): number | null {
  const details = metadata.details;
  if (typeof details !== "object" || details === null || !("start" in details) || typeof details.start !== "number") return null;
  return Number.isInteger(details.start) && details.start >= 1 && details.start < content.length ? details.start : null;
}

const isText = (block: unknown): block is { type: "text"; text: string } =>
  typeof block === "object" && block !== null && "type" in block && block.type === "text" && "text" in block && typeof block.text === "string";

/** The input as the model gets it: its details a blank line after its text, and a session's message labelled with its sender. */
function providerInput(message: ReinsInputMessage, hydrated: unknown[]): { role: "user"; content: unknown[]; timestamp: number } {
  let content = hydrated;
  const start = detailsStart(message.metadata, content);
  const first = start === null ? undefined : content[start];
  // A provider can join a message's text blocks with nothing between them, which would run the details on
  // from the end of the message's text. Their label is the chat's, not the model's.
  if (start !== null && isText(first)) content = content.map((block, index) => index === start ? { ...first, text: `\n\n${first.text}` } : block);
  const sourceId = sourceSessionId(message.metadata);
  if (!sourceId) return { role: "user", content, timestamp: message.timestamp };

  // Only who sent it: the model weighs what another session says as it weighs any message. Words about authority
  // let a parent set a limit but never lift it (the user's choice, 2026-11-16). The ID, not the name, so the label,
  // and so the prompt cache, does not change when the session is renamed.
  const framing = `From session ${sourceId}:`;
  const firstText = content.findIndex((block) => (
    typeof block === "object" && block !== null && "type" in block && block.type === "text"
  ));
  const framed = [...content];
  if (firstText === -1) framed.unshift({ type: "text", text: framing });
  else {
    const block = framed[firstText] as { type: "text"; text: string };
    framed[firstText] = { ...block, text: `${framing}\n\n${block.text}` };
  }
  return { role: "user", content: framed, timestamp: message.timestamp };
}

/** Why a run could not be prepared: the error's own code (a hook's `branch_deleted` or `checkout_unavailable`), else
 * `run_refused` for a hook's refusal (`BeforeRunRefused`) and `checkout_unavailable` for anything else (its node). */
function failureCode(error: unknown): string {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  if (typeof code === "string") return code;
  return error instanceof Error && error.name === "BeforeRunRefused" ? "run_refused" : "checkout_unavailable";
}

/** The inputs a run's preparation replaced (`metadata.replaces` on the replacement), by `reinsId`: the model
 * gets the replacement in their place. */
function replacedInputs(messages: readonly AgentMessage[]): Set<string> {
  return new Set(messages.flatMap(message => message.role === "reinsInput" && typeof message.metadata.replaces === "string" ? [message.metadata.replaces] : []));
}

function projectMessage(message: AgentMessage): RuntimeMessage {
  if (message.role === "reinsInput") {
    return {
      role: "user",
      content: message.content as RuntimeMessage["content"],
      timestamp: message.timestamp,
      ...(Object.keys(message.metadata).length > 0 ? { metadata: message.metadata } : {}),
    };
  }
  return { ...message } as RuntimeMessage;
}

function projectEntry(entry: Entry): ConversationEntry<RuntimeMessage> | undefined {
  const message = entry.type === "message"
    ? projectMessage(entry.message)
    : entry.type === "compaction"
      ? { role: "compactionSummary", summary: entry.summary, timestamp: entry.timestamp }
      : undefined;
  if (!message) return undefined;
  return {
    id: entry.id,
    parentId: entry.parentId,
    seq: entry.seq,
    ...(entry.type === "message" && entry.message.role === "reinsInput"
      ? { clientId: entry.message.reinsId }
      : {}),
    message,
  };
}

/** Longest a streaming message goes without a full snapshot on the wire (see `message_update`). */
export const MESSAGE_KEYFRAME_INTERVAL_MS = 1_000;
/** When `message_update` carries a keyframe: `intervalMs` (default `MESSAGE_KEYFRAME_INTERVAL_MS`) on
 * the monotonic clock `now` (default `performance.now`). Injectable for tests. */
export interface MessageKeyframes { intervalMs?: number; now?: () => number }

/** Pi's streaming step without its `partial` snapshot. Pi reports only content-block steps as
 * `message_update` (`start`, `done` and `error` become `message_start`/`message_end`). */
function streamEvent(event: AssistantMessageEvent): AssistantStreamEvent {
  switch (event.type) {
    case "text_start": case "thinking_start": case "toolcall_start": return { type: event.type, contentIndex: event.contentIndex };
    case "text_delta": case "thinking_delta": case "toolcall_delta": return { type: event.type, contentIndex: event.contentIndex, delta: event.delta };
    case "text_end": case "thinking_end": return { type: event.type, contentIndex: event.contentIndex, content: event.content };
    case "toolcall_end": return { type: event.type, contentIndex: event.contentIndex, toolCall: { ...event.toolCall } };
    default: throw new Error(`AgentHarness message_update carries a ${event.type} event`);
  }
}

type StreamBlock = Record<string, unknown>;
/** One streaming message's wire state: when its last keyframe was sent, and its content as the steps
 * sent so far define it. Pi's `partial` is the provider's live message, which can already hold steps the
 * harness has not delivered yet, so keyframe content is built from the steps; the snapshot supplies only
 * what a step does not carry: a new block's identity (a tool call's ID and name, redacted thinking) and
 * a finished block's signatures. */
interface MessageStream { keyframeAt: number | undefined; content: StreamBlock[] }

const BLOCK_STARTS: ReadonlySet<AssistantStreamEvent["type"]> = new Set(["text_start", "thinking_start", "toolcall_start"]);

function snapshotBlock(message: AgentMessage, index: number): StreamBlock {
  const block: unknown = "content" in message && Array.isArray(message.content) ? message.content[index] : undefined;
  if (typeof block !== "object" || block === null) throw new Error(`AgentHarness message_update addresses missing content block ${index}`);
  return { ...block };
}

function streamBlock(stream: MessageStream, index: number): StreamBlock {
  const block = stream.content[index];
  if (!block) throw new Error(`AgentHarness message_update addresses content block ${index} before its start`);
  return block;
}

/** Applies one step with Pi's semantics: a block is empty at its start, grows by its deltas (a tool
 * call's raw argument JSON as `partialJson`) and is authoritative at its end. */
function applyStreamStep(stream: MessageStream, step: AssistantStreamEvent, message: AgentMessage): void {
  const index = step.contentIndex;
  switch (step.type) {
    case "text_start": stream.content[index] = { ...snapshotBlock(message, index), text: "" }; return;
    case "thinking_start": stream.content[index] = { ...snapshotBlock(message, index), thinking: "" }; return;
    case "toolcall_start": stream.content[index] = { ...snapshotBlock(message, index), arguments: {}, partialJson: "" }; return;
    case "text_delta": { const block = streamBlock(stream, index); block.text = String(block.text) + step.delta; return; }
    case "thinking_delta": { const block = streamBlock(stream, index); block.thinking = String(block.thinking) + step.delta; return; }
    case "toolcall_delta": { const block = streamBlock(stream, index); block.partialJson = String(block.partialJson ?? "") + step.delta; return; }
    case "text_end": stream.content[index] = { ...snapshotBlock(message, index), text: step.content }; return;
    case "thinking_end": stream.content[index] = { ...snapshotBlock(message, index), thinking: step.content }; return;
    case "toolcall_end": stream.content[index] = { ...step.toolCall }; return;
  }
}

/** `message_update` is Pi's step without snapshots, plus the full message as a keyframe on the stream's
 * first update, on every block start, and otherwise once `intervalMs` has passed since the last one.
 * A keyframe is the message after its step. */
function messageUpdate(message: AgentMessage, event: AssistantMessageEvent, streamId: string, stream: MessageStream, keyframes: Required<MessageKeyframes>): AgentRuntimeEvent {
  const step = streamEvent(event);
  applyStreamStep(stream, step, message);
  const now = keyframes.now();
  const keyframe = stream.keyframeAt === undefined || BLOCK_STARTS.has(step.type) || now - stream.keyframeAt >= keyframes.intervalMs;
  if (!keyframe) return { type: "message_update", streamId, assistantMessageEvent: step };
  stream.keyframeAt = now;
  const content = stream.content.map(block => ({ ...block })) as RuntimeMessage["content"];
  return { type: "message_update", streamId, assistantMessageEvent: step, message: { ...projectMessage(message), content } };
}

function mapHarnessEvent(event: HarnessEvent, streamId: string | undefined): AgentRuntimeEvent | undefined {
  switch (event.type) {
    case "run_start": return { type: "agent_start" };
    case "turn_start": return { type: "turn_start" };
    case "turn_end": return { type: "turn_end", message: projectMessage(event.message), toolResults: event.toolResults.map((message) => projectMessage(message)) };
    case "message_start": {
      if (!streamId) throw new Error("AgentHarness message_start is missing a stream identity");
      return { type: "message_start", message: projectMessage(event.message), streamId };
    }
    case "message_end": {
      if (!streamId) throw new Error("AgentHarness message_end is missing a stream identity");
      return {
        type: "message_end",
        message: projectMessage(event.message),
        streamId,
        ...(event.entryId ? { entryId: event.entryId } : {}),
      };
    }
    case "entry_added": {
      const entry = projectEntry(event.entry);
      return entry ? { type: "entry_added", entry } : undefined;
    }
    case "tool_start": return { type: "tool_execution_start", toolCallId: event.toolCallId, toolName: event.toolName, args: event.args as Record<string, unknown> };
    case "tool_update": return { type: "tool_execution_update", toolCallId: event.toolCallId, toolName: event.toolName, args: {}, partialResult: event.partialResult };
    case "tool_end": return {
      type: "tool_execution_end", toolCallId: event.toolCallId, toolName: event.toolName,
      result: {
        content: event.result.content,
        ...(event.result.details && typeof event.result.details === "object"
          ? { details: event.result.details as Record<string, unknown> }
          : {}),
      },
      isError: event.isError,
    };
    case "retry_scheduled": return { type: "auto_retry_start", attempt: event.attempt, maxAttempts: event.maxAttempts, delayMs: event.delayMs, errorMessage: event.errorMessage };
    case "retry_end": return { type: "auto_retry_end", success: event.success, attempt: event.attempt, finalError: event.finalError };
    case "compaction_start": return { type: "compaction_start", reason: event.reason };
    case "compaction_end": return { type: "compaction_end", aborted: event.status !== "completed", errorMessage: event.status === "failed" ? event.error.message : undefined };
    default: return undefined;
  }
}

interface AgentHarnessPiRuntimeParams {
  harness: AgentHarnessInstance;
  lane: AgentLane;
  metadata: { model?: { provider: string; modelId: string } | null; thinkingLevel?: string | null };
  openOperations: readonly OpenOperation[];
  models: Models;
  sessionEnvironment: SessionEnvironment;
  executionEnv?: RuntimeExecutionEnv;
  lifecycle: RuntimeLifecycleSink;
  expandPrompt: ExpandPrompt;
  /** Receives this lane's events until the runtime closes. */
  emit: (event: AgentRuntimeEvent) => void;
  /** Called on each change of `isBusy`. */
  onBusy?: (busy: boolean) => void;
  messageKeyframes?: MessageKeyframes;
  /** Holds this runtime's runs at their pause points while closed (see `isPaused`). */
  pauseGate?: PauseGate;
  /** Prepares each run's system prompt (see `PrepareRun`); `systemPrompt` is the prompt otherwise. */
  prepareRun?: PrepareRun;
  systemPrompt: string;
  onError?: (message: string, error: unknown) => void;
}
type SessionEnvironment = { provider: string; modelId: string; thinkingLevel?: string | null };
/** The tools' execution environment. `detach` (a remote one's, `PiNodeEnv`) leaves the commands
 * it runs going when the runtime is suspended, for the next runtime to pick up. */
type RuntimeExecutionEnv = ExecutionEnv & { detach?(): void };

/** A run being prepared (`PrepareRun`): its system prompt once `done`, the input it started with (null for a
 * run this runtime resumes), the input replacing it, and why preparing it failed. */
interface RunPreparation {
  done: Promise<void>;
  controller: AbortController;
  systemPrompt: string;
  original: ReinsInputMessage | null;
  replacement: RunInput | null;
  failure?: RuntimeOperationError;
}

/** Registered Pi runtime backed directly by AgentHarness. */
export class AgentHarnessPiRuntime implements SessionRuntime {
  /** `harness` and `lane` are public for fault injection in tests; production code uses the methods. */
  readonly harness: AgentHarnessInstance;
  readonly lane: AgentLane;
  private readonly openOperations: readonly OpenOperation[];
  private readonly executionEnv?: RuntimeExecutionEnv;
  private readonly expandPrompt: ExpandPrompt;
  private readonly onError: (message: string, error: unknown) => void;
  private readonly models: Models;
  private readonly sessionEnvironment: SessionEnvironment;
  private readonly activeOperations = new Map<string, Promise<void>>();
  private readonly pendingAdmissions = new Set<Promise<void>>();
  private readonly submissionAdmissions = new Map<string, Promise<unknown>>();
  private readonly pendingIdleStarts = new Set<Promise<void>>();
  /** Run ends the lifecycle sink is still applying. */
  private readonly pendingEnds = new Set<Promise<void>>();
  /** `isBusy` as last reported to `onBusy` and `whenIdle`. */
  private busy = false;
  private readonly idleWaiters: (() => void)[] = [];
  private readonly onBusy?: (busy: boolean) => void;
  /** Runs waiting at a pause point: run ID → hooks held (parallel tool calls hold one each). */
  private readonly held = new Map<string, number>();
  /** Tool calls Pi recorded as started (`tool_start`, its intent committed) and not finished (`tool_end`,
   * its outcome committed), by run. A run's entry goes when its drive ends, so a call whose end never
   * came (its harness faulted) cannot outlive the run. */
  private readonly toolsInFlight = new Map<string, Set<string>>();
  private suspended = false;
  private closePromise?: Promise<void>;
  private readonly prepareRun?: PrepareRun;
  private readonly systemPrompt: string;
  /** The run driven last: the one whose system prompt Pi asks for. */
  private currentRun: string | undefined;
  /** Runs' preparations, by run, while the run is driven. */
  private readonly preparations = new Map<string, RunPreparation>();
  /** Runs this runtime admitted and has not driven yet: their input is the lane's tip when their drive begins. */
  private readonly admittedRuns = new Set<string>();
  private readonly disposers: (() => void)[];
  private readonly lifecycle: RuntimeLifecycleSink;
  private metadata: { model?: { provider: string; modelId: string } | null; thinkingLevel?: string | null };

  constructor(params: AgentHarnessPiRuntimeParams) {
    this.harness = params.harness;
    this.lane = params.lane;
    this.metadata = params.metadata;
    this.expandPrompt = params.expandPrompt;
    this.onError = params.onError ?? ((message, error) => logger.error(message, error));
    this.openOperations = params.openOperations;
    this.models = params.models;
    this.sessionEnvironment = params.sessionEnvironment;
    this.executionEnv = params.executionEnv;
    this.prepareRun = params.prepareRun;
    this.systemPrompt = params.systemPrompt;
    const lifecycle = params.lifecycle;
    this.lifecycle = lifecycle;
    this.onBusy = params.onBusy;
    this.disposers = [
      this.harness.events.on("run_start", (event) => lifecycle.started(event.runId)),
      this.harness.events.on("run_resume", (event) => lifecycle.started(event.runId)),
      this.harness.events.on("compaction_start", (event) => lifecycle.started(event.runId)),
      this.harness.events.on("run_end", (event) => this.trackEnd(lifecycle.settled(this, {
        runId: event.runId,
        tipId: event.tipId,
        ...this.runOutcome(event),
      }))),
      this.subscribe(params.emit, {
        intervalMs: params.messageKeyframes?.intervalMs ?? MESSAGE_KEYFRAME_INTERVAL_MS,
        now: params.messageKeyframes?.now ?? (() => performance.now()),
      }),
      this.harness.events.on("tool_start", (event) => {
        if (event.lane !== this.lane.name) return;
        const calls = this.toolsInFlight.get(event.runId) ?? new Set<string>();
        calls.add(event.toolCallId);
        this.toolsInFlight.set(event.runId, calls);
      }),
      this.harness.events.on("tool_end", (event) => {
        const calls = this.toolsInFlight.get(event.runId);
        calls?.delete(event.toolCallId);
        if (calls?.size === 0) this.toolsInFlight.delete(event.runId);
      }),
    ];
    if (this.prepareRun) {
      const prepareRun = this.prepareRun;
      this.disposers.push(
        this.harness.hooks.on("before_drive", async (event) => {
          if (event.lane === this.lane.name && event.operation === "run") await this.prepareOnce(event.runId, prepareRun);
        }),
        // The replacement is recorded after the input it replaces, which Pi admitted already: the model and the
        // chat get it in the input's place (`replacedInputs`).
        this.harness.hooks.on("before_run", (event) => {
          const preparation = this.preparations.get(event.runId);
          if (event.lane !== this.lane.name || !preparation?.replacement || !preparation.original) return undefined;
          const { reinsId } = preparation.original;
          return { messages: [createReinsInputMessage(preparation.replacement.content, `${reinsId}:replacement`, { ...preparation.replacement.metadata, replaces: reinsId })] };
        }),
      );
    }
    const gate = params.pauseGate;
    if (gate) {
      const hold = async (lane: string, runId: string, signal: AbortSignal | undefined) => {
        if (lane !== this.lane.name || !gate.closed) return;
        this.hold(runId);
        try { await gate.pass(signal); }
        finally { this.release(runId); }
      };
      // A compaction summary's request is not a pause point: Pi records its effect before asking.
      this.disposers.push(
        this.harness.hooks.on("before_request", async (event, context) => {
          if (event.step === "assistant") await hold(event.lane, event.runId, context.abortSignal);
          return undefined;
        }),
        this.harness.hooks.on("before_tool", async (event, context) => {
          await hold(event.lane, event.runId, context.abortSignal);
          return undefined;
        }),
      );
    }
  }

  private hold(runId: string): void {
    this.held.set(runId, (this.held.get(runId) ?? 0) + 1);
  }

  private release(runId: string): void {
    const remaining = (this.held.get(runId) ?? 1) - 1;
    if (remaining > 0) this.held.set(runId, remaining);
    else this.held.delete(runId);
  }

  /** How a run ended, as Pi committed it, except that a run whose system prompt could not be prepared
   * (which the runtime aborted) failed with why. */
  private runOutcome(event: { runId: string; status: "completed" | "failed" | "aborted"; error?: RuntimeOperationError }): Pick<RuntimeRunOutcome, "status" | "error"> {
    const failure = this.preparations.get(event.runId)?.failure;
    if (failure !== undefined) return { status: "failed", error: failure };
    return { status: event.status, ...(event.status === "failed" && event.error ? { error: event.error } : {}) };
  }

  /** The system prompt Pi asks for at an assistant request of the run driven now: its preparation's (prepared
   * at its first drive, `prepareOnce`). Never rejects: Pi faults its harness on a failure there. A run whose
   * preparation was aborted or failed gets the plain prompt, which Pi never sends: its abort was requested. */
  resolveSystemPrompt(): Promise<string> {
    const runId = this.currentRun;
    if (!this.prepareRun || runId === undefined) return Promise.resolve(this.systemPrompt);
    const preparation = this.preparations.get(runId);
    if (!preparation) return Promise.resolve(this.systemPrompt);
    return preparation.done.then(() => preparation.systemPrompt);
  }

  /** Prepares the run once while this runtime drives it, however many drives it takes (a retry's wait, a
   * deferred step): at its first. */
  private prepareOnce(runId: string, prepareRun: PrepareRun): Promise<void> {
    const existing = this.preparations.get(runId);
    if (existing) return existing.done;
    const fresh = this.admittedRuns.delete(runId);
    const preparation: RunPreparation = { done: Promise.resolve(), controller: new AbortController(), systemPrompt: this.systemPrompt, original: null, replacement: null };
    this.preparations.set(runId, preparation);
    preparation.done = this.prepare(runId, prepareRun, preparation, fresh);
    return preparation.done;
  }

  /** The input a run just admitted starts with: the lane's tip, where Pi put it (or the steering it took in). */
  private async admittedInput(): Promise<ReinsInputMessage | null> {
    const tip = await this.lane.findEntry(undefined, BACKGROUND_CONTEXT);
    return tip?.type === "message" && tip.message.role === "reinsInput" ? tip.message : null;
  }

  private async prepare(runId: string, prepareRun: PrepareRun, preparation: RunPreparation, fresh: boolean): Promise<void> {
    // Waiting (for the node, for a hook) is a pause point: nothing of the request is recorded yet.
    let holding = false;
    const waiting = (wait: boolean) => {
      if (wait === holding) return;
      holding = wait;
      if (wait) this.hold(runId); else this.release(runId);
    };
    try {
      preparation.original = fresh ? await this.admittedInput() : null;
      const { original } = preparation;
      const prepared = await prepareRun({ signal: preparation.controller.signal, waiting, input: original && { content: original.content, metadata: original.metadata } });
      preparation.systemPrompt = prepared.systemPrompt;
      preparation.replacement = prepared.input ?? null;
    } catch (error) {
      if (preparation.controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      preparation.failure = { code: failureCode(error), message };
      this.onError(`Run ${runId} could not be prepared:`, error);
      try {
        const aborted = await this.lane.requestAbort(runId, BACKGROUND_CONTEXT);
        if (!aborted.ok) this.onError(`Run ${runId} could not be aborted:`, aborted.error);
      } catch (abortError) {
        this.onError(`Run ${runId} could not be aborted:`, abortError);
      }
    } finally {
      waiting(false);
    }
  }

  /** Stops preparing the runs being driven (an abort, or the runtime closing). */
  private stopPreparations(): void {
    for (const preparation of this.preparations.values()) preparation.controller.abort();
  }

  /** Prompt images, and tool-result images the runtime stored (see `referenceToolImages`), are canonical
   * attachment references; they are hydrated to bytes only here, for the provider. */
  static async toProviderMessagesForSession(sessionId: string, messages: AgentMessage[], hydratePrompt: HydratePrompt): Promise<Message[]> {
    const superseded = replacedInputs(messages);
    const converted = await Promise.all(messages.map(async (message) => {
      if (message.role === "reinsInput" && superseded.has(message.reinsId)) return [];
      if (message.role === "reinsInput") return convertToLlm([providerInput(message, await hydratePrompt(sessionId, message.content)) as never]);
      if (message.role === "toolResult" && message.content.some(isImageReference)) {
        const content = await Promise.all(message.content.map(async block => isImageReference(block) ? (await hydratePrompt(sessionId, [block]))[0]! : block));
        return convertToLlm([{ ...message, content } as never]);
      }
      return convertToLlm([message]);
    }));
    return converted.flat();
  }

  async prompt(
    content: ClientPromptContent,
    options: RuntimePromptOptions = {},
  ): Promise<RuntimePromptSubmission> {
    const reinsId = options.reinsId ?? crypto.randomUUID();
    const expanded = await this.expandPrompt(content, options.metadata ?? {});
    return this.deduplicateAdmission(`prompt:${reinsId}`, () => (
      this.admitPrompt(expanded.content, { ...options, metadata: expanded.metadata, reinsId })
    ));
  }

  private async admitPrompt(
    content: ClientPromptContent,
    options: RuntimePromptOptions & { reinsId: string },
  ): Promise<RuntimePromptSubmission> {
    const message = createReinsInputMessage(content, options.reinsId, options.metadata);
    // A replay of an input Pi already admitted (e.g. its reply was lost, even across a node restart) is answered, not re-admitted.
    const existing = await this.findAdmitted(message.reinsId);
    if (existing?.queued) return { messageId: existing.id };
    if (existing) {
      // Its run may be the one an interruption left pending: a replay drives it.
      const reopened = await this.passivelyReopened();
      if (reopened?.kind === "run") this.resumeInBackground(reopened.operationId);
      return { messageId: existing.id };
    }

    return this.trackAdmission(async () => {
      if (await this.passivelyReopened()) return { messageId: await this.enqueueSteering(message) };

      const accepted = assertOk(await this.lane.accept({ kind: "prompt", prompt: message }, BACKGROUND_CONTEXT));
      const admitted = (entries: Entry[]) => entries.find((candidate) =>
        candidate.type === "message" && candidate.message.role === "reinsInput" && candidate.message.reinsId === message.reinsId
      );
      // Just committed, so at the tip: the newest entries are read first, the whole branch only if it is
      // not among them.
      const entry = admitted(await this.lane.findEntries({ limit: ADMITTED_ENTRY_WINDOW }, BACKGROUND_CONTEXT))
        ?? admitted(await this.lane.findEntries(undefined, BACKGROUND_CONTEXT));
      if (!entry) throw new Error(`AgentHarness accepted prompt ${message.reinsId} without a durable entry`);
      this.admittedRuns.add(accepted.operationId);
      this.driveInBackground(accepted.operationId);
      return { messageId: entry.id };
    });
  }

  /** The operation an interruption left pending, reopened passively with this runtime, while it is still
   * the lane's current one and nothing drives it. */
  private async passivelyReopened(): Promise<OpenOperation | undefined> {
    const reopened = this.openOperations.find((operation) => operation.lane === this.lane.name);
    if (!reopened) return undefined;
    const execution = await this.lane.inspectExecution(BACKGROUND_CONTEXT);
    return execution.current?.id === reopened.operationId && !this.activeOperations.has(reopened.operationId) ? reopened : undefined;
  }

  private async trackAdmission<T>(admit: () => Promise<T>): Promise<T> {
    const admission = admit();
    const settled = admission.then(() => undefined, () => undefined);
    this.pendingAdmissions.add(settled);
    this.noteBusy();
    try {
      return await admission;
    } finally {
      this.pendingAdmissions.delete(settled);
      this.noteBusy();
    }
  }

  /** The runtime is busy until the sink applied a run's end. */
  private trackEnd(applied: void | Promise<void>): void {
    if (!applied) return;
    const done = applied.then(() => undefined, () => undefined);
    this.pendingEnds.add(done);
    this.noteBusy();
    void done.then(() => { this.pendingEnds.delete(done); this.noteBusy(); });
  }

  /** Reports a change of `isBusy` (to `onBusy`, and to `whenIdle`'s waiters when it goes idle). */
  private noteBusy(): void {
    const busy = this.isBusy();
    if (busy === this.busy) return;
    this.busy = busy;
    if (!busy) for (const resolve of this.idleWaiters.splice(0)) resolve();
    try { this.onBusy?.(busy); }
    catch (error) { this.onError("Reporting the runtime's busy state failed:", error); }
  }

  /** Drives an operation this runtime did not start (reopened after an interruption). Pi emits no
   * `run_start` or `run_resume` for it, and the server may already have settled the run as interrupted,
   * so the run is reported started again before it is driven. */
  private resumeInBackground(operationId: string): void {
    this.lifecycle.started(operationId);
    this.driveInBackground(operationId);
  }

  private driveInBackground(operationId: string): void {
    this.currentRun = operationId;
    const operation = this.driveOperationToCompletion(operationId);
    const settled = operation.catch((error: unknown) => {
      // A suspended runtime's run stops at its next commit; it stays pending in storage.
      if (this.suspended || (error instanceof Error && error.name === "AbortError")) return;
      this.onError(`AgentHarness prompt operation ${operationId} failed:`, error);
    });
    this.activeOperations.set(operationId, settled);
    this.noteBusy();
    void settled.finally(() => {
      this.activeOperations.delete(operationId);
      this.toolsInFlight.delete(operationId);
      this.preparations.delete(operationId);
      this.admittedRuns.delete(operationId);
      this.noteBusy();
    });
  }

  /**
   * Drives the operation an interruption left pending (reopened passively) and returns true. Replay-safe:
   * true as well when the operation is already being driven (an input joined it first), false when there
   * is nothing to resume. Busy from its first line, so a session being resumed never reads as idle.
   */
  resumePendingOperation(): Promise<boolean> {
    return this.trackAdmission(async () => {
      const execution = await this.lane.inspectExecution(BACKGROUND_CONTEXT);
      const current = execution.current?.id;
      if (current === undefined) return false;
      if (this.activeOperations.has(current)) return true;
      if (!this.openOperations.some((operation) => operation.lane === this.lane.name && operation.operationId === current)) return false;
      this.resumeInBackground(current);
      return true;
    });
  }

  private async driveOperationToCompletion(operationId: string): Promise<void> {
    if (this.activeOperations.has(operationId)) {
      throw new Error(`AgentHarness operation is already being driven: ${operationId}`);
    }
    let result = assertOk(await this.lane.drive({ operationId, waitForRetry: true, pollDeferred: true }, BACKGROUND_CONTEXT));
    while (result.kind === "waiting") {
      result = assertOk(await this.lane.drive({ operationId, waitForRetry: true, pollDeferred: true }, BACKGROUND_CONTEXT));
    }
    if (result.outcome.status !== "completed") {
      const error = new Error(result.outcome.error?.message ?? `AgentHarness operation ${result.outcome.status}`);
      if (result.outcome.status === "aborted") error.name = "AbortError";
      throw error;
    }
  }

  async steer(content: ClientPromptContent, options: RuntimePromptOptions = {}): Promise<void> {
    const expanded = await this.expandPrompt(content, options.metadata ?? {});
    const message = createReinsInputMessage(expanded.content, options.reinsId, expanded.metadata);
    await this.deduplicateAdmission(`steer:${message.reinsId}`, () => this.admitSteering(message));
  }

  private async deduplicateAdmission<T>(key: string, admit: () => Promise<T>): Promise<T> {
    const pending = this.submissionAdmissions.get(key);
    if (pending) return pending as Promise<T>;
    const admission = admit();
    this.submissionAdmissions.set(key, admission);
    try {
      return await admission;
    } finally {
      this.submissionAdmissions.delete(key);
    }
  }

  private async admitSteering(message: ReinsInputMessage): Promise<void> {
    if (await this.findAdmitted(message.reinsId)) return;
    await this.enqueueSteering(message);
  }

  /**
   * An input Pi already admitted durably: still queued (steering) or an entry. Pi moves a queued input
   * into an entry in one commit, so checking the queue first and the entries second cannot miss an
   * input that moves in between.
   */
  private async findAdmitted(reinsId: string): Promise<{ id: string; queued: boolean } | undefined> {
    const watch = await this.lane.watch(BACKGROUND_CONTEXT);
    const queued = watch.snapshot.queues.find((item) => (
      item.type === "message" && item.message.role === "reinsInput" && item.message.reinsId === reinsId
    ));
    watch.unsubscribe();
    if (queued) return { id: queued.entryId, queued: true };
    const entry = (await this.lane.findEntries(undefined, BACKGROUND_CONTEXT)).find((candidate) => (
      candidate.type === "message" && candidate.message.role === "reinsInput" && candidate.message.reinsId === reinsId
    ));
    return entry ? { id: entry.id, queued: false } : undefined;
  }

  private enqueueSteering(message: ReinsInputMessage): Promise<string> {
    return this.trackAdmission(async () => {
      const queued = assertOk(await this.lane.steer(message, undefined, BACKGROUND_CONTEXT));
      const execution = await this.lane.inspectExecution(BACKGROUND_CONTEXT);
      if (execution.current && !this.activeOperations.has(execution.current.id)) {
        this.resumeInBackground(execution.current.id);
      }
      this.startQueuedSteeringWhenIdle();
      return queued.entryId;
    });
  }

  private startQueuedSteeringWhenIdle(): void {
    const start = (async () => {
      for (;;) {
        await this.lane.waitForIdle(BACKGROUND_CONTEXT);
        const accepted = await this.lane.accept({ kind: "prompt", prompt: [] }, BACKGROUND_CONTEXT);
        if (accepted.ok) {
          this.admittedRuns.add(accepted.value.operationId);
          this.driveInBackground(accepted.value.operationId);
          return;
        }
        if (accepted.error._tag === "InvalidMessage") return;
        if (accepted.error._tag !== "LaneBusy") throw accepted.error;
      }
    })();
    const settled = start.catch((error: unknown) => {
      this.onError("AgentHarness queued steering failed:", error);
    });
    this.pendingIdleStarts.add(settled);
    this.noteBusy();
    void settled.finally(() => { this.pendingIdleStarts.delete(settled); this.noteBusy(); });
  }

  /** Resolves once no admission, queued-steering start or run is in flight. Test support: production
   * code observes runs through lifecycle reports and events. */
  async waitForIdle(): Promise<void> {
    while (true) {
      const trackedWork = [
        ...this.pendingAdmissions,
        ...this.pendingIdleStarts,
        ...this.activeOperations.values(),
      ];
      if (trackedWork.length > 0) await Promise.all(trackedWork);
      await this.lane.waitForIdle(BACKGROUND_CONTEXT);
      if (this.pendingAdmissions.size === 0 && this.pendingIdleStarts.size === 0 && this.activeOperations.size === 0) return;
    }
  }

  async abort(): Promise<void> {
    const execution = await this.lane.inspectExecution(BACKGROUND_CONTEXT);
    if (!execution.current || !this.activeOperations.has(execution.current.id)) return;
    assertOk(await this.lane.requestAbort(execution.current.id, BACKGROUND_CONTEXT));
    // A run being prepared (waiting for its node, a hook) stops; Pi then sees the abort.
    this.preparations.get(execution.current.id)?.controller.abort();
    await this.lane.waitForIdle(BACKGROUND_CONTEXT);
  }

  /**
   * Compacts the lane's context now, `instructions` focusing its summary. Resolves once Pi accepted the
   * compaction, which is then driven in the background like a run (busy, abortable, `compaction_start`/
   * `compaction_end`, no `agent_end`); steering that arrives meanwhile starts a run once it ends.
   * Rejects with `CompactionRefusedError` while busy, while an interrupted operation is pending and when
   * Pi has nothing to compact (an empty lane, or one just compacted).
   */
  compact(options: { instructions?: string } = {}): Promise<void> {
    if (this.isBusy()) return Promise.reject(new CompactionRefusedError("The session is running; compact it once it is idle"));
    return this.trackAdmission(async () => {
      const accepted = await this.lane.accept({
        kind: "compaction",
        ...(options.instructions ? { customInstructions: options.instructions } : {}),
      }, BACKGROUND_CONTEXT);
      if (!accepted.ok) {
        if (accepted.error._tag === "NothingToCompact") throw new CompactionRefusedError("There is nothing to compact yet");
        if (accepted.error._tag === "LaneBusy" && await this.passivelyReopened()) {
          throw new CompactionRefusedError("The session was interrupted; resume it before compacting");
        }
        if (accepted.error._tag === "LaneBusy") throw new CompactionRefusedError("The session is running; compact it once it is idle");
        throw new Error(accepted.error.message ?? accepted.error._tag);
      }
      this.driveInBackground(accepted.value.operationId);
    });
  }

  async setModel(params: SetRuntimeModelParams): Promise<void> {
    if (!this.models.getModel(params.provider, params.modelId)) {
      throw new ModelNotFoundError(params.provider, params.modelId);
    }
    await this.lane.setModel({ provider: params.provider, modelId: params.modelId }, BACKGROUND_CONTEXT);
    this.metadata = { ...this.metadata, model: { provider: params.provider, modelId: params.modelId } };
    this.sessionEnvironment.provider = params.provider;
    this.sessionEnvironment.modelId = params.modelId;
    if (params.thinkingLevel !== undefined && params.thinkingLevel !== null) {
      await this.lane.setThinkingLevel(params.thinkingLevel as never, BACKGROUND_CONTEXT);
      const thinkingLevel = await this.lane.getThinkingLevel(BACKGROUND_CONTEXT);
      this.metadata = { ...this.metadata, thinkingLevel };
      this.sessionEnvironment.thinkingLevel = thinkingLevel;
    }
  }

  private subscribe(listener: (event: AgentRuntimeEvent) => void, keyframes: Required<MessageKeyframes>): () => void {
    const runMessages = new Map<string, RuntimeMessage[]>();
    const activeStreams = new Map<string, string>();
    const messageStreams = new Map<string, MessageStream>();
    let nextStream = 1;
    const disposers = (["run_start", "turn_start", "turn_end", "message_start", "message_update", "message_end", "entry_added", "tool_start", "tool_update", "tool_end", "retry_scheduled", "retry_end", "compaction_start", "compaction_end"] as const)
      .map((type) => this.harness.events.on(type, (event) => {
        if ("lane" in event && event.lane !== this.lane.name) return;
        if (event.type === "message_end" && event.runId && event.message.role !== "reinsInput") {
          const messages = runMessages.get(event.runId) ?? [];
          messages.push(projectMessage(event.message));
          runMessages.set(event.runId, messages);
        }
        let streamId: string | undefined;
        if (event.type === "message_start" || event.type === "message_update" || event.type === "message_end") {
          const streamKey = event.runId ?? "unscoped";
          streamId = activeStreams.get(streamKey);
          if (event.type === "message_start" || !streamId) {
            streamId = `${streamKey}:${nextStream++}`;
            activeStreams.set(streamKey, streamId);
          }
          if (event.type === "message_end") activeStreams.delete(streamKey);
          if (event.type === "message_start") messageStreams.set(streamId, { keyframeAt: undefined, content: [] });
          if (event.type === "message_end") messageStreams.delete(streamId);
          if (event.type === "message_update") {
            const stream = messageStreams.get(streamId) ?? { keyframeAt: undefined, content: [] };
            messageStreams.set(streamId, stream);
            listener(messageUpdate(event.message, event.event, streamId, stream, keyframes));
            return;
          }
        }
        const mapped = mapHarnessEvent(event, streamId);
        if (mapped) listener(mapped);
      }));
    disposers.push(this.harness.events.on("run_end", (event) => {
      listener({
        type: "agent_end",
        messages: runMessages.get(event.runId) ?? [],
        runId: event.runId,
        ...this.runOutcome(event),
      });
      runMessages.delete(event.runId);
    }));
    return () => {
      for (const dispose of disposers) dispose();
    };
  }

  async getMessages(): Promise<RuntimeMessage[]> {
    const watch = await this.lane.watch(BACKGROUND_CONTEXT);
    try {
      return watch.snapshot.transcript.flatMap((entry) => {
        const projected = projectEntry(entry);
        return projected ? [projected.message] : [];
      });
    } finally {
      watch.unsubscribe();
    }
  }

  getSessionMetadata() { return this.metadata; }

  isStreaming(): boolean {
    return this.pendingAdmissions.size > 0 || this.pendingIdleStarts.size > 0 || this.activeOperations.size > 0;
  }

  /** Streaming, or a run's end still being applied (`RuntimeLifecycleSink.settled`): the session is
   * running until its outcome is recorded and a child's report reached its parent. */
  isBusy(): boolean {
    return this.isStreaming() || this.pendingEnds.size > 0;
  }

  /** Resolves on the next idle edge (at once when not busy). */
  whenIdle(): Promise<void> {
    if (!this.isBusy()) return Promise.resolve();
    return new Promise(resolve => this.idleWaiters.push(resolve));
  }

  /** Whether cutting this runtime off now would lose nothing: no admission or tool call in flight, and
   * every run it drives held at a pause point (see `PauseGate`). An idle runtime is paused. */
  isPaused(): boolean {
    return this.pendingAdmissions.size === 0 && this.toolsInFlight.size === 0
      && [...this.activeOperations.keys()].every((operationId) => this.held.has(operationId));
  }

  /**
   * Closes the runtime without aborting its run: the run stays pending in the session's storage, where
   * the next runtime to open the session resumes it. A run held at a pause point loses nothing; a request
   * or tool call still in flight is cut off, and Pi recovers it on resume (ADR-021): a command bash runs
   * goes on on the node (its execution environment is detached first), and the resumed call picks it up.
   */
  suspend(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.suspended = true;
    this.executionEnv?.detach?.();
    this.stopPreparations();
    this.closePromise = (async () => {
      try { await this.harness.close(BACKGROUND_CONTEXT); }
      finally {
        for (const dispose of this.disposers) dispose();
        await this.executionEnv?.cleanup(BACKGROUND_CONTEXT);
        await this.lifecycle.flush?.();
      }
    })();
    return this.closePromise;
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async () => {
      await Promise.all(this.pendingAdmissions);
      this.stopPreparations();
      try {
        await this.abort();
        await Promise.all(this.pendingIdleStarts);
        await this.abort();
      }
      finally {
        try { await this.harness.close(BACKGROUND_CONTEXT); }
        finally {
          for (const dispose of this.disposers) dispose();
          await this.executionEnv?.cleanup(BACKGROUND_CONTEXT);
          await this.lifecycle.flush?.();
        }
      }
    })();
    return this.closePromise;
  }
}

export interface CreateAgentHarnessPiRuntimeParams {
  storage: Storage;
  sessionId: string;
  createdAt: number;
  cwd: string;
  parentSessionId?: string;
  options: Omit<AgentHarnessOptions, "session" | "toProviderMessages">;
  /** Host tools' view of the session's model, kept in step with the lane (restored on open, updated by `setModel`). */
  sessionEnvironment: SessionEnvironment;
  executionEnv?: RuntimeExecutionEnv;
  lifecycle: RuntimeLifecycleSink;
  hydratePrompt: HydratePrompt;
  expandPrompt: ExpandPrompt;
  emit: (event: AgentRuntimeEvent) => void;
  /** Called on each change of the runtime's `isBusy`. */
  onBusy?: (busy: boolean) => void;
  messageKeyframes?: MessageKeyframes;
  /** Replaces tool-result content before Pi commits it (inline images become attachment references). */
  referenceToolImages?: ReferenceToolImages;
  /** Holds the runtime's runs at their pause points while closed (the process's gate). */
  pauseGate?: PauseGate;
  /** Prepares each run's system prompt (see `PrepareRun`); `options.systemPrompt` is the prompt otherwise. */
  prepareRun?: PrepareRun;
  onError?: (message: string, error: unknown) => void;
}

/** Attach AgentHarness to a Reins session over its storage. */
export async function createAgentHarnessPiRuntime(
  params: CreateAgentHarnessPiRuntimeParams,
): Promise<AgentHarnessPiRuntime> {
  const session = new StorageBackedSession({
    id: params.sessionId,
    createdAt: params.createdAt,
    storageVersion: 1,
    cwd: params.cwd,
    ...(params.parentSessionId ? { parentSessionId: params.parentSessionId } : {}),
  }, params.storage);
  let harness: AgentHarnessInstance | undefined;
  const systemPrompt = typeof params.options.systemPrompt === "string" ? params.options.systemPrompt : "";
  // Pi asks for the system prompt at each assistant request; the runtime prepares it once per run.
  let runtime: AgentHarnessPiRuntime | undefined;
  try {
    const made = await AgentHarness.create({
      ...params.options,
      ...(params.prepareRun ? { systemPrompt: () => runtime?.resolveSystemPrompt() ?? systemPrompt } : {}),
      session,
      toProviderMessages: (messages) => AgentHarnessPiRuntime.toProviderMessagesForSession(params.sessionId, messages, params.hydratePrompt),
    }, BACKGROUND_CONTEXT);
    harness = made.harness;
    // Pi's default Anthropic TTL is 5 minutes, which users switching between sessions outlast, so most turns
    // rebuilt the whole context (the 1-hour cache used to come from the Meridian proxy's Claude Code).
    // Pi's Anthropic API-key path sends the affinity header, but its OAuth path does not.
    // Keep client-driven tool rounds on one Meridian lineage without joining standalone summaries.
    harness.hooks.on("before_request", ({ model, step, streamOptions }) => {
      if (step !== "assistant" || streamOptions.cacheRetention === "none" || model.api !== "anthropic-messages") return;
      const affinity = !!model.compat && "sendSessionAffinityHeaders" in model.compat && model.compat.sendSessionAffinityHeaders === true;
      return {
        streamOptions: {
          cacheRetention: "long",
          ...(affinity ? { headers: { "x-session-affinity": `${params.sessionId}:${MAIN_LANE}` } } : {}),
        },
      };
    });
    const referenceToolImages = params.referenceToolImages;
    if (referenceToolImages) {
      harness.hooks.on("after_tool", async (event) => {
        const content = await referenceToolImages(event.content);
        // Pi's ImageContent requires `data`: like prompt images, references reach providers only through
        // toProviderMessages hydration. Pi stores and replays tool-result content as given.
        return content ? { content: content as typeof event.content } : undefined;
      });
    }
    const lane = await harness.lane(MAIN_LANE, BACKGROUND_CONTEXT);
    // The lane offers the tools this open configures (every registered tool unless told otherwise), so
    // long-lived sessions gain new tools and drop removed ones.
    const configuredToolNames = params.options.activeToolNames
      ?? params.options.tools?.map((tool) => tool.name)
      ?? [];
    const activeToolNames = await lane.getActiveTools(BACKGROUND_CONTEXT);
    if (activeToolNames.length !== configuredToolNames.length
      || activeToolNames.some((name, index) => name !== configuredToolNames[index])) {
      await lane.setActiveTools(configuredToolNames, BACKGROUND_CONTEXT);
    }
    const restoredModel = await lane.getModel(BACKGROUND_CONTEXT);
    const restoredThinking = await lane.getThinkingLevel(BACKGROUND_CONTEXT);
    if (restoredModel) {
      params.sessionEnvironment.provider = restoredModel.provider;
      params.sessionEnvironment.modelId = restoredModel.id;
      params.sessionEnvironment.thinkingLevel = restoredThinking;
    }
    runtime = new AgentHarnessPiRuntime({
      harness: made.harness,
      lane,
      metadata: {
        model: restoredModel ? { provider: restoredModel.provider, modelId: restoredModel.id } : null,
        thinkingLevel: restoredThinking,
      },
      openOperations: made.open.filter((operation) => operation.lane === lane.name),
      models: params.options.models,
      sessionEnvironment: params.sessionEnvironment,
      executionEnv: params.executionEnv,
      lifecycle: params.lifecycle,
      expandPrompt: params.expandPrompt,
      emit: params.emit,
      ...(params.onBusy ? { onBusy: params.onBusy } : {}),
      messageKeyframes: params.messageKeyframes,
      ...(params.pauseGate ? { pauseGate: params.pauseGate } : {}),
      ...(params.prepareRun ? { prepareRun: params.prepareRun } : {}),
      systemPrompt,
      onError: params.onError,
    });
    return runtime;
  } catch (error) {
    try {
      if (harness) await harness.close(BACKGROUND_CONTEXT).catch(() => undefined);
      else await session.close(BACKGROUND_CONTEXT).catch(() => undefined);
    } finally {
      await params.executionEnv?.cleanup(BACKGROUND_CONTEXT);
    }
    throw error;
  }
}
