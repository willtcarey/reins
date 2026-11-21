import { beforeEach, describe, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@taco-ai/pi-harness";
import { NodeExecutionEnv } from "@taco-ai/pi-harness/node";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { getDb } from "../../app-globals.js";
import { PiStorageAdapter } from "../../pi-storage.js";
import { PauseGate } from "../../process-state.js";
import { storeSessionAttachment } from "../../session-attachments-store.js";
import { AttachmentCache, hydratePrompt } from "../../session-runtime/attachments.js";
import type { AgentRuntimeEvent, PromptBlock } from "../../session-runtime/events.js";
import { AgentHarnessPiRuntime, createAgentHarnessPiRuntime, type CreateAgentHarnessPiRuntimeParams, type RuntimeRunOutcome } from "../../session-runtime/pi-runtime.js";
import { SessionStorage } from "../../session-runtime/storage.js";
import { getSession } from "../../session-store.js";
import { createProject } from "../project-fixture.js";
import { createSession } from "../session-fixture.js";
import { useTestDb } from "../helpers/test-db.js";

useTestDb();
let projectId: number;
beforeEach(() => { projectId = createProject("Runtime", "/tmp/runtime").id; });

/** The session's storage in the server's database (its row created on first use). */
function storageOf(sessionId: string): PiStorageAdapter {
  if (!getSession(sessionId)) createSession(sessionId, projectId, { agentRuntimeType: "pi" });
  return new PiStorageAdapter(getDb(), sessionId);
}

type StoredEntry = { id: string; type: string; message?: { role: string } & Record<string, unknown> };
/** The stored transcript entries of the session, in order: each entry's harness ID and message. */
const storedEntries = (sessionId: string) => getDb()
  .query<{ harness_id: string; message_json: string }, [string]>("SELECT harness_id, message_json FROM session_messages WHERE session_id = ? ORDER BY seq")
  .all(sessionId)
  .map((row): StoredEntry => ({ ...JSON.parse(row.message_json), id: row.harness_id }));
/** The Reins inputs the server holds for the session, in order. */
const storedInputs = (sessionId: string) => storedEntries(sessionId).filter(entry => entry.type === "message" && entry.message?.role === "reinsInput");

const listeners = new WeakMap<AgentHarnessPiRuntime, Set<(event: AgentRuntimeEvent) => void>>();
/** Also receives `runtime`'s events (from those emitted after this call). */
function on(runtime: AgentHarnessPiRuntime, listener: (event: AgentRuntimeEvent) => void): void {
  listeners.get(runtime)!.add(listener);
}

/** Opens the session's runtime over its storage in the server's database, with inert defaults for what a test does not supply. */
async function openRuntime(sessionId: string, params: Pick<CreateAgentHarnessPiRuntimeParams, "options"> & Partial<CreateAgentHarnessPiRuntimeParams>) {
  const subscribed = new Set<(event: AgentRuntimeEvent) => void>();
  const runtime = await createAgentHarnessPiRuntime({
    storage: params.storage ?? storageOf(sessionId), sessionId, createdAt: 1, cwd: `/tmp/${sessionId}`,
    sessionEnvironment: { provider: "faux", modelId: "fake" },
    lifecycle: { started() {}, settled() {} },
    hydratePrompt: async (id, content) => hydratePrompt(new AttachmentCache(), id, content),
    expandPrompt: async (content, metadata) => ({ content, metadata }),
    emit: event => { for (const listener of subscribed) listener(event); },
    // Runs a test fails on purpose log their failure; the tests check the outcome.
    onError: () => undefined,
    ...params,
  });
  listeners.set(runtime, subscribed);
  return runtime;
}

/** The lane's last durable run outcome. */
async function lastRunOutcome(runtime: AgentHarnessPiRuntime): Promise<RuntimeRunOutcome | null> {
  const execution = await runtime.lane.inspectExecution(BACKGROUND_CONTEXT);
  const outcome = execution.lastOperationId ? await runtime.lane.getResult(execution.lastOperationId, BACKGROUND_CONTEXT) : undefined;
  if (!outcome) return null;
  return { runId: outcome.operationId, tipId: await runtime.lane.getTipId(BACKGROUND_CONTEXT), status: outcome.status === "declined" ? "failed" : outcome.status, ...(outcome.error ? { error: outcome.error } : {}) };
}

/** A Reins input as the runtime admits it into Pi. */
function reinsInput(content: PromptBlock[], reinsId: string = crypto.randomUUID(), metadata: Record<string, unknown> = {}, timestamp = Date.now()) {
  return { role: "reinsInput" as const, content, reinsId, metadata, timestamp };
}

/** Harness options over `provider`'s model, without compaction. */
const harnessOptions = (models: ReturnType<typeof createModels>, provider: ReturnType<typeof fauxProvider>, tools: CreateAgentHarnessPiRuntimeParams["options"]["tools"] = []) =>
  ({ models, model: provider.getModel(), tools, compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } });
const fauxModels = (provider: ReturnType<typeof fauxProvider>) => { const models = createModels(); models.setProvider(provider.provider); return models; };
const until = async (condition: () => boolean) => { for (let i = 0; i < 400 && !condition(); i++) await Bun.sleep(5); expect(condition()).toBe(true); };
/** A tool that counts its runs and finishes when `release` resolves (at once by default). */
const countedTool = (release: Promise<void> = Promise.resolve()) => {
  const tool = {
    name: "effect", label: "effect", description: "counts its runs", parameters: Type.Object({}), replay: "never" as const,
    runs: 0,
    async execute() { tool.runs++; await release; return { content: [{ type: "text" as const, text: `ran ${tool.runs}` }], details: undefined }; },
  };
  return tool;
};

test("Pi executes and reopens over the session's storage in the server's database", async () => {
  const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 20_000, maxTokens: 100 }] });
  provider.setResponses([fauxAssistantMessage("server result")]);
  const open = () => openRuntime("server-pi", { options: harnessOptions(fauxModels(provider), provider) });
  const runtime = await open();
  await runtime.prompt([{ type: "text", text: "hello" }]);
  await runtime.waitForIdle();
  await runtime.close();
  expect(storedEntries("server-pi").map(entry => entry.type === "message" && entry.message?.role)).toEqual(["reinsInput", "assistant"]);
  const reopened = await open();
  expect((await reopened.getMessages()).map(message => message.role)).toEqual(["user", "assistant"]);
  await reopened.close();
});

describe("AgentHarnessPiRuntime", () => {
  test("keeps a Meridian-backed Anthropic assistant on one affinity across tool results and reopen", async () => {
    const headers: Array<Record<string, string | null> | undefined> = [];
    const provider = fauxProvider({ provider: "anthropic", api: "anthropic-messages", models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    provider.setResponses([
      (_context, options) => { headers.push(options?.headers); return fauxAssistantMessage(fauxToolCall("noop", {}, { id: "call-1" }), { stopReason: "toolUse" }); },
      (_context, options) => { headers.push(options?.headers); return fauxAssistantMessage("first reply"); },
      (_context, options) => { headers.push(options?.headers); return fauxAssistantMessage("second reply"); },
    ]);
    const models = createModels();
    models.setProvider({
      ...provider.provider,
      getModels: () => provider.provider.getModels().map(model => ({
        ...model, baseUrl: "http://127.0.0.1:3456", compat: { sendSessionAffinityHeaders: true },
      })),
    });
    const model = models.getModel("anthropic", "fake")!;
    const options = {
      models, model,
      tools: [{ name: "noop", label: "noop", description: "no side effect", parameters: Type.Object({}), async execute() { return { content: [{ type: "text" as const, text: "done" }], details: undefined }; } }],
      compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 },
    };
    const runtime = await openRuntime("meridian-affinity", { options });
    await runtime.prompt([{ type: "text", text: "call noop" }]);
    await runtime.waitForIdle();
    await runtime.close();
    const reopened = await openRuntime("meridian-affinity", { options });
    await reopened.prompt([{ type: "text", text: "again" }]);
    await reopened.waitForIdle();
    expect(headers).toEqual(Array.from({ length: 3 }, () => ({ "x-session-affinity": "meridian-affinity:main" })));
    await reopened.close();
  });

  test("asks Anthropic for the 1-hour cache on assistant requests, and for none on compaction", async () => {
    const retentions: Array<string | undefined> = [];
    const provider = fauxProvider({ provider: "anthropic", api: "anthropic-messages", models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    provider.setResponses([
      (_context, options) => { retentions.push(options?.cacheRetention); return fauxAssistantMessage("first reply"); },
      (_context, options) => { retentions.push(options?.cacheRetention); return fauxAssistantMessage("summary of the chat"); },
    ]);
    const models = createModels();
    models.setProvider(provider.provider);
    const runtime = await openRuntime("long-cache", {
      options: { models, model: models.getModel("anthropic", "fake")!, tools: [], compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } },
    });
    await runtime.prompt([{ type: "text", text: "hello" }]);
    await runtime.waitForIdle();
    await runtime.lane.compact(undefined, BACKGROUND_CONTEXT);
    expect(retentions).toEqual(["long", "none"]);
    await runtime.close();
  });

  test("does not share assistant affinity with standalone compaction", async () => {
    const headers: Array<Record<string, string | null> | undefined> = [];
    const provider = fauxProvider({ provider: "anthropic", api: "anthropic-messages", models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    provider.setResponses([
      (_context, options) => { headers.push(options?.headers); return fauxAssistantMessage("first reply"); },
      (_context, options) => { headers.push(options?.headers); return fauxAssistantMessage("summary of the chat"); },
    ]);
    const models = createModels();
    models.setProvider({ ...provider.provider, getModels: () => provider.provider.getModels().map(model => ({
      ...model, baseUrl: "http://127.0.0.1:3456", compat: { sendSessionAffinityHeaders: true },
    })) });
    const runtime = await openRuntime("summary-affinity", {
      options: { models, model: models.getModel("anthropic", "fake")!, tools: [], compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } },
    });
    await runtime.prompt([{ type: "text", text: "hello" }]);
    await runtime.waitForIdle();
    await runtime.lane.compact(undefined, BACKGROUND_CONTEXT);
    expect(headers).toEqual([{ "x-session-affinity": "summary-affinity:main" }, undefined]);
    await runtime.close();
  });

  test("does not send affinity for a model without session-affinity opt-in", async () => {
    let headers: Record<string, string | null> | undefined;
    const provider = fauxProvider({ provider: "anthropic", api: "anthropic-messages", models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    provider.setResponses([(_context, options) => { headers = options?.headers; return fauxAssistantMessage("done"); }]);
    const models = createModels();
    models.setProvider(provider.provider);
    const runtime = await openRuntime("ordinary-provider", {
      options: { models, model: provider.getModel(), tools: [], compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } },
    });
    await runtime.prompt([{ type: "text", text: "hello" }]);
    await runtime.waitForIdle();
    expect(headers).toBeUndefined();
    await runtime.close();
  });

  test("labels sourced input with its sending session, with no other words, while retaining clean application content", async () => {
    const thinking = fauxAssistantMessage([{ type: "thinking", thinking: "native", thinkingSignature: "signature" }]);
    const projected = await AgentHarnessPiRuntime.toProviderMessagesForSession("unused", [
      reinsInput([{ type: "text", text: "clean update" }], "reins-only-id", { sourceSessionId: "child-1" }, 10),
      thinking,
    ], async (_sessionId, content) => content.filter(block => block.type === "text"));
    expect(projected[0]).toEqual({
      role: "user",
      content: [{
        type: "text",
        text: "From session child-1:\n\nclean update",
      }],
      timestamp: 10,
    });
    expect(projected[1]).toEqual(thinking);
    expect(JSON.stringify(projected)).not.toContain("reins-only-id");
  });

  test("persists projected input identity and continues after reopen", async () => {
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    const calls: unknown[] = [];
    provider.setResponses([
      (context) => { calls.push(structuredClone(context.messages)); return fauxAssistantMessage("first"); },
      (context) => { calls.push(structuredClone(context.messages)); return fauxAssistantMessage("second"); },
    ]);
    const models = createModels();
    models.setProvider(provider.provider);
    const lifecycle: unknown[] = [];
    let startedRunId: string | undefined;
    let settledRunId: string | undefined;
    const open = () => openRuntime("harness-session", {
      lifecycle: {
        started: (runId) => {
          startedRunId = runId;
          lifecycle.push({ type: "started", runId });
        },
        settled: (_runtime, outcome) => {
          settledRunId = outcome.runId;
          lifecycle.push({ type: "settled", outcome });
        },
      },
      options: {
        models, model: provider.getModel(), tools: [],
        compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 },
      },
    });

    const runtime = await open();
    const events: string[] = [];
    const durableEvents: AgentRuntimeEvent[] = [];
    const streamIds: string[] = [];
    const assistantStreamIds: string[] = [];
    on(runtime, (event) => {
      events.push(event.type);
      if (event.type === "entry_added") durableEvents.push(event);
      if (event.type === "message_start" || event.type === "message_update" || event.type === "message_end") {
        streamIds.push(event.streamId);
        if (event.message?.role === "assistant") assistantStreamIds.push(event.streamId);
      }
    });
    const input = reinsInput([{ type: "text", text: "hello" }], "input-1", { source: "test" }, 10);
    await runtime.prompt(input.content, { reinsId: input.reinsId, metadata: input.metadata });
    await runtime.waitForIdle();
    expect(events).toContain("agent_start");
    expect(events).toContain("message_update");
    expect(events.at(-1)).toBe("agent_end");
    expect(streamIds.length).toBeGreaterThan(0);
    expect(streamIds.every((streamId) => streamId.length > 0)).toBe(true);
    expect(new Set(assistantStreamIds)).toHaveProperty("size", 1);
    expect(lifecycle).toEqual([
      { type: "started", runId: expect.any(String) },
      { type: "settled", outcome: { runId: expect.any(String), tipId: expect.any(String), status: "completed" } },
    ]);
    expect(startedRunId).toBe(settledRunId);
    expect(await runtime.getMessages()).toEqual([
      {
        role: "user",
        content: [{ type: "text", text: "hello" }],
        metadata: { source: "test" },
        timestamp: expect.any(Number),
      },
      expect.objectContaining({ role: "assistant", content: [{ type: "text", text: "first" }] }),
    ]);
    expect(durableEvents).toContainEqual({
      type: "entry_added",
      entry: expect.objectContaining({
        id: expect.any(String),
        parentId: null,
        seq: expect.any(Number),
        clientId: "input-1",
        message: expect.objectContaining({ role: "user" }),
      }),
    });
    const [stored] = storedInputs("harness-session");
    expect(stored?.type === "message" && stored.message).toEqual({ ...input, timestamp: expect.any(Number) });
    await runtime.close();

    const reopenedRuntime = await open();
    expect(await lastRunOutcome(reopenedRuntime)).toMatchObject({
      runId: expect.any(String), status: "completed",
    });
    expect(calls).toHaveLength(1);
    const secondRunMessages: unknown[][] = [];
    on(reopenedRuntime, (event) => {
      if (event.type === "agent_end") secondRunMessages.push(event.messages);
    });
    await expect(reopenedRuntime.setModel({ provider: "missing", modelId: "missing" }))
      .rejects.toThrow("Model not found: missing/missing");
    expect(reopenedRuntime.getSessionMetadata()).toEqual({
      model: { provider: provider.provider.id, modelId: "fake" },
      thinkingLevel: "off",
    });
    await reopenedRuntime.prompt([{ type: "text", text: "again" }]);
    await reopenedRuntime.waitForIdle();
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[1])).not.toContain("input-1");
    expect(secondRunMessages).toHaveLength(1);
    expect(secondRunMessages[0]).toHaveLength(1);
    expect(JSON.stringify(secondRunMessages[0])).not.toContain("hello");
    await reopenedRuntime.close();
  });

  test("returns the durable message identity before provider execution settles", async () => {
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    provider.setResponses([async () => {
      entered.resolve();
      await release.promise;
      return fauxAssistantMessage("done");
    }]);
    const models = createModels();
    models.setProvider(provider.provider);
    const runtime = await openRuntime("prompt-submission", {
      options: { models, model: provider.getModel(), tools: [], compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } },
    });

    const [submitted, replayed] = await Promise.all([
      runtime.prompt(
        [{ type: "text", text: "review" }],
        { reinsId: "review-1:0", metadata: { source: "test" } },
      ),
      runtime.prompt(
        [{ type: "text", text: "review" }],
        { reinsId: "review-1:0", metadata: { source: "test" } },
      ),
    ]);
    const rows = storedInputs("prompt-submission");
    expect(rows).toHaveLength(1);
    expect(submitted.messageId).toBe(rows[0]!.id);
    expect(replayed).toEqual(submitted);
    expect(runtime.isStreaming()).toBe(true);
    await entered.promise;
    release.resolve();
    await runtime.waitForIdle();
    expect((await runtime.getMessages()).at(-1)).toMatchObject({ role: "assistant" });
    await runtime.close();
  });

  test("starts an idle run from native steering", async () => {
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    const contexts: unknown[] = [];
    provider.setResponses([(context) => {
      contexts.push(structuredClone(context.messages));
      return fauxAssistantMessage("handled");
    }]);
    const models = createModels();
    models.setProvider(provider.provider);
    const runtime = await openRuntime("idle-steering", {
      options: { models, model: provider.getModel(), tools: [], compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } },
    });

    await runtime.steer(
      [{ type: "text", text: "start from idle" }],
      { metadata: { sourceSessionId: "source-session" } },
    );
    await runtime.waitForIdle();

    expect(provider.state.callCount).toBe(1);
    expect(contexts).toEqual([[expect.objectContaining({
      role: "user",
      content: [{
        type: "text",
        text: "From session source-session:\n\nstart from idle",
      }],
    })]]);
    expect(await runtime.getMessages()).toEqual([
      expect.objectContaining({
        role: "user",
        content: [{ type: "text", text: "start from idle" }],
        metadata: { sourceSessionId: "source-session" },
      }),
      expect.objectContaining({ role: "assistant", content: [{ type: "text", text: "handled" }] }),
    ]);
    await runtime.close();
  });

  test("admits a replayed steering submission exactly once", async () => {
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    provider.setResponses([fauxAssistantMessage("handled once")]);
    const models = createModels();
    models.setProvider(provider.provider);
    const runtime = await openRuntime("replay-steering", {
      options: { models, model: provider.getModel(), tools: [], compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } },
    });
    const content = [{ type: "text" as const, text: "do this once" }];

    await Promise.all([
      runtime.steer(content, { reinsId: "steer-submission" }),
      runtime.steer(content, { reinsId: "steer-submission" }),
    ]);
    await runtime.steer(content, { reinsId: "steer-submission" });
    await runtime.waitForIdle();

    expect(storedInputs("replay-steering")).toHaveLength(1);
    expect(provider.state.callCount).toBe(1);
    await runtime.close();
  });

  test("consumes busy steering, rejects concurrent prompts, and waits for the owned run", async () => {
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const contexts: unknown[] = [];
    provider.setResponses([
      async (context) => {
        contexts.push(structuredClone(context.messages));
        entered.resolve();
        await release.promise;
        return fauxAssistantMessage("before steering");
      },
      (context) => {
        contexts.push(structuredClone(context.messages));
        return fauxAssistantMessage("after steering");
      },
    ]);
    const models = createModels();
    models.setProvider(provider.provider);
    const runtime = await openRuntime("busy-harness", {
      options: { models, model: provider.getModel(), tools: [], compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } },
    });

    const prompt = runtime.prompt([{ type: "text", text: "begin" }]);
    await entered.promise;
    expect(runtime.isStreaming()).toBe(true);
    await expect(runtime.prompt([{ type: "text", text: "concurrent" }])).rejects.toThrow("already has an active operation");
    await runtime.steer(
      [{ type: "text", text: "steered" }],
      { metadata: { sourceSessionId: "busy-source" } },
    );
    let idle = false;
    const waiting = runtime.waitForIdle().then(() => { idle = true; });
    await Promise.resolve();
    expect(idle).toBe(false);
    release.resolve();
    await prompt;
    await waiting;

    expect(runtime.isStreaming()).toBe(false);
    expect(contexts).toHaveLength(2);
    expect(JSON.stringify(contexts[1])).toContain("steered");
    expect((await runtime.getMessages()).filter((message) => message.role === "user")).toEqual([
      expect.objectContaining({ content: [{ type: "text", text: "begin" }] }),
      expect.objectContaining({
        content: [{ type: "text", text: "steered" }],
        metadata: { sourceSessionId: "busy-source" },
      }),
    ]);
    await runtime.close();
  });

  test("retries generation without duplicating the admitted input", async () => {
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    provider.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 unavailable" }),
      fauxAssistantMessage("recovered"),
    ]);
    const models = createModels();
    models.setProvider(provider.provider);
    const runtime = await openRuntime("retry-harness", {
      options: {
        models, model: provider.getModel(), tools: [],
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 },
        compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 },
      },
    });
    const events: string[] = [];
    on(runtime, (event) => events.push(event.type));

    await runtime.prompt([{ type: "text", text: "retry" }], {
      reinsId: "retry-input",
      metadata: { exact: true },
    });
    await runtime.waitForIdle();

    expect(provider.state.callCount).toBe(2);
    expect(events).toContain("auto_retry_start");
    expect(events).toContain("auto_retry_end");
    expect(storedInputs("retry-harness")).toHaveLength(1);
    await runtime.close();
  });

  test("preserves failed native run outcome details", async () => {
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    provider.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider exploded" })]);
    const models = createModels();
    models.setProvider(provider.provider);
    const runtime = await openRuntime("failed-harness", {
      options: {
        models, model: provider.getModel(), tools: [],
        retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
        compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 },
      },
    });
    let completion: unknown;
    on(runtime, (event) => { if (event.type === "agent_end") completion = event; });

    await runtime.prompt([{ type: "text", text: "fail" }]);
    await runtime.waitForIdle();

    expect(completion).toMatchObject({
      type: "agent_end",
      runId: expect.any(String),
      status: "failed",
      error: { message: "provider exploded" },
    });
    expect(await lastRunOutcome(runtime)).toMatchObject({
      runId: expect.any(String), status: "failed", error: { message: "provider exploded" },
    });
    await runtime.close();
  });

  test("drives deferred suspension through durable completion", async () => {
    const provider = fauxProvider({
      models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }],
      deferred: { pendingFetches: 1, pollAfterMs: 0 },
    });
    provider.setResponses([fauxAssistantMessage("finished after deferred")]);
    const models = createModels();
    models.setProvider(provider.provider);
    const runtime = await openRuntime("deferred-harness", {
      options: {
        models, model: provider.getModel(), tools: [],
        streamOptions: { deferred: true },
        compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 },
      },
    });
    const events: string[] = [];
    on(runtime, (event) => events.push(event.type));

    await runtime.prompt([{ type: "text", text: "defer" }]);
    await runtime.waitForIdle();

    expect(provider.state.callCount).toBe(1);
    expect(provider.state.deferredFetchCount).toBe(2);
    expect(events.at(-1)).toBe("agent_end");
    expect((await runtime.getMessages()).filter((message) => message.role === "user")).toHaveLength(1);
    await runtime.close();
  });

  test("ends only after automatic compaction and keeps run-local agent output", async () => {
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 100, maxTokens: 20 }] });
    provider.setResponses([fauxAssistantMessage("compact this response")]);
    const models = createModels();
    models.setProvider(provider.provider);
    const runtime = await openRuntime("compact-harness", {
      options: { models, model: provider.getModel(), tools: [], compaction: { enabled: true, reserveTokens: 99, keepRecentTokens: 1 } },
    });
    runtime.harness.hooks.on("before_compaction", ({ preparation }) => ({
      compaction: { summary: "compact summary", tokensBefore: preparation.tokensBefore, retainedTail: preparation.retainedTail },
    }));
    const events: AgentRuntimeEvent[] = [];
    let streamingAtRunEnd: boolean | undefined;
    on(runtime, (event) => {
      events.push(event);
      if (event.type === "agent_end") streamingAtRunEnd = runtime.isStreaming();
    });

    await runtime.prompt([{ type: "text", text: "a long enough prompt to compact" }]);
    await runtime.waitForIdle();

    const types = events.map((event) => event.type);
    expect(types).toContain("compaction_start");
    expect(events).toContainEqual({
      type: "entry_added",
      entry: expect.objectContaining({
        id: expect.any(String),
        parentId: expect.any(String),
        seq: expect.any(Number),
        message: expect.objectContaining({ role: "compactionSummary", summary: "compact summary" }),
      }),
    });
    expect(types.indexOf("compaction_end")).toBeLessThan(types.indexOf("agent_end"));
    expect(types.at(-1)).toBe("agent_end");
    expect(streamingAtRunEnd).toBe(true);
    expect(events.find((event) => event.type === "agent_end")).toMatchObject({
      messages: [expect.any(Object)],
      runId: expect.any(String),
      status: "completed",
    });
    expect(await lastRunOutcome(runtime)).toMatchObject({ runId: expect.any(String), status: "completed" });
    expect((await runtime.getMessages())[0]).toMatchObject({ role: "compactionSummary", summary: "compact summary" });
    await runtime.close();
  });

  describe("compact", () => {
    test("compacts the lane on request, with the caller's instructions, busy until the summary is committed and without a run", async () => {
      const summaryAsked = Promise.withResolvers<string>();
      const summaryReleased = Promise.withResolvers<void>();
      const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
      provider.setResponses([
        fauxAssistantMessage("first reply"),
        async (context) => { summaryAsked.resolve(JSON.stringify(context.messages)); await summaryReleased.promise; return fauxAssistantMessage("the summary"); },
      ]);
      const runtime = await openRuntime("manual-compaction", { options: harnessOptions(fauxModels(provider), provider) });
      await runtime.prompt([{ type: "text", text: "hello" }]);
      await runtime.waitForIdle();
      const events: AgentRuntimeEvent[] = [];
      on(runtime, event => events.push(event));

      await runtime.compact({ instructions: "Keep the API names" });
      expect(runtime.isBusy()).toBe(true);
      expect(await summaryAsked.promise).toContain("Keep the API names");
      summaryReleased.resolve();
      await runtime.waitForIdle();

      expect(runtime.isBusy()).toBe(false);
      expect(events.map(event => event.type)).toEqual(["compaction_start", "entry_added", "compaction_end"]);
      expect(events[0]).toEqual({ type: "compaction_start", reason: "manual" });
      expect(events[2]).toMatchObject({ type: "compaction_end", aborted: false });
      expect((await runtime.getMessages())[0]).toMatchObject({ role: "compactionSummary", summary: expect.stringContaining("the summary") });
      await runtime.close();
    });

    test("an abort stops a compaction and leaves the transcript as it was", async () => {
      const summaryAsked = Promise.withResolvers<void>();
      const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
      provider.setResponses([
        fauxAssistantMessage("first reply"),
        (_context, options) => new Promise(resolve => {
          summaryAsked.resolve();
          options?.signal?.addEventListener("abort", () => resolve(fauxAssistantMessage("", { stopReason: "aborted" })), { once: true });
        }),
      ]);
      const runtime = await openRuntime("aborted-compaction", { options: harnessOptions(fauxModels(provider), provider) });
      await runtime.prompt([{ type: "text", text: "hello" }]);
      await runtime.waitForIdle();

      await runtime.compact();
      await summaryAsked.promise;
      await runtime.abort();
      await runtime.waitForIdle();

      expect(runtime.isBusy()).toBe(false);
      expect((await runtime.getMessages()).map(message => message.role)).toEqual(["user", "assistant"]);
      await runtime.close();
    });

    test("refuses while a run is in progress, while an interrupted operation is pending, and with nothing to compact", async () => {
      const release = Promise.withResolvers<void>();
      const tool = countedTool(release.promise);
      const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
      provider.setResponses([fauxAssistantMessage(fauxToolCall("effect", {}, { id: "effect-call" }), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
      const models = fauxModels(provider);

      const empty = await openRuntime("nothing-to-compact", { options: harnessOptions(models, provider) });
      await expect(empty.compact()).rejects.toMatchObject({ name: "CompactionRefusedError", message: "There is nothing to compact yet" });
      expect(empty.isBusy()).toBe(false);
      await empty.close();

      const running = await openRuntime("running-compaction", { options: harnessOptions(models, provider, [tool]) });
      await running.prompt([{ type: "text", text: "run it" }]);
      await until(() => tool.runs === 1);
      await expect(running.compact()).rejects.toMatchObject({ name: "CompactionRefusedError", message: "The session is running; compact it once it is idle" });
      await running.suspend();

      const interrupted = await openRuntime("running-compaction", { options: harnessOptions(models, provider, [tool]) });
      await expect(interrupted.compact()).rejects.toMatchObject({ name: "CompactionRefusedError", message: "The session was interrupted; resume it before compacting" });
      expect((await interrupted.getMessages()).map(message => message.role)).toEqual(["user", "assistant"]);
      release.resolve();
      await interrupted.close();
    });
  });

  test("hydrates persisted attachment references only at the provider boundary", async () => {
    storageOf("image-harness");
    const attachment = storeSessionAttachment("image-harness", { data: Buffer.from("image bytes"), mimeType: "image/png", filename: "image.png" });
    let providerContext: unknown;
    const provider = fauxProvider({ models: [{ id: "fake", input: ["text", "image"], contextWindow: 2_000, maxTokens: 100 }] });
    provider.setResponses([(context) => { providerContext = structuredClone(context.messages); return fauxAssistantMessage("seen"); }]);
    const models = createModels();
    models.setProvider(provider.provider);
    const runtime = await openRuntime("image-harness", {
      options: { models, model: provider.getModel(), tools: [], compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } },
    });

    await runtime.prompt([
      { type: "text", text: "inspect" },
      { type: "image", attachmentId: attachment.id, mimeType: attachment.mimeType, filename: attachment.filename, byteSize: attachment.byteSize, sha256: attachment.sha256 },
    ]);
    await runtime.waitForIdle();

    expect(JSON.stringify(providerContext)).toContain(Buffer.from("image bytes").toString("base64"));
    expect(JSON.stringify(providerContext)).not.toContain(attachment.id);
    expect(JSON.stringify(await runtime.getMessages())).toContain(attachment.id);
    await runtime.close();
  });

  test("runs a native tool with progress and the harness cancellation context", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const tool = {
      name: "write", label: "write", description: "write a value", parameters: Type.Object({ value: Type.String() }), replay: "never" as const,
      prepareArguments: (args: unknown) => ({
        value: typeof args === "object" && args !== null && "text" in args && typeof args.text === "string" ? args.text : "",
      }),
      async execute(_id: string, params: { value: string }, onUpdate: (result: { content: { type: "text"; text: string }[]; details: { phase: string } }) => void, _toolContext: undefined, _invocation: unknown, context: typeof BACKGROUND_CONTEXT) {
        signals.push(context.abortSignal);
        onUpdate({ content: [{ type: "text", text: "working" }], details: { phase: "working" } });
        return { content: [{ type: "text" as const, text: `wrote ${params.value}` }], details: { phase: "done" } };
      },
    };
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    provider.setResponses([
      fauxAssistantMessage(fauxToolCall("write", { text: "one" }, { id: "call-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    const models = createModels();
    models.setProvider(provider.provider);
    const runtime = await openRuntime("tool-harness", {
      options: { models, model: provider.getModel(), tools: [tool], compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } },
    });
    const updates: unknown[] = [];
    on(runtime, (event) => { if (event.type === "tool_execution_update") updates.push(event.partialResult); });

    await runtime.prompt([{ type: "text", text: "use write" }]);
    await runtime.waitForIdle();

    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(updates).toEqual([{ content: [{ type: "text", text: "working" }], details: { phase: "working" } }]);
    expect((await runtime.getMessages()).some((message) => message.role === "toolResult" && message.toolCallId === "call-1" && JSON.stringify(message.content).includes("wrote one"))).toBe(true);
    await runtime.close();
  });

  test("message_update carries Pi's delta without a snapshot, except keyframes on a stream's first update, each block start and at most once per interval", async () => {
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 20_000, maxTokens: 1_000 }], tokenSize: { min: 1, max: 1 } });
    provider.setResponses([
      fauxAssistantMessage([
        { type: "thinking", thinking: "considering the request at some length" },
        { type: "text", text: "a streamed answer long enough to need a time keyframe" },
        fauxToolCall("missing_tool", { path: "a/long/enough/path.txt" }, { id: "call-1" }),
      ], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    const models = createModels();
    models.setProvider(provider.provider);
    let clock = 0;
    const runtime = await openRuntime("thin-updates", {
      options: { models, model: provider.getModel(), tools: [], compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } },
      messageKeyframes: { intervalMs: 1_000, now: () => (clock += 300) },
    });
    const updates: Array<{ at: number; event: Extract<AgentRuntimeEvent, { type: "message_update" }> }> = [];
    const ends = new Map<string, AgentRuntimeEvent>();
    on(runtime, (event) => {
      if (event.type === "message_update") updates.push({ at: clock, event });
      if (event.type === "message_end" && event.message.role === "assistant") ends.set(event.streamId, event);
    });

    await runtime.prompt([{ type: "text", text: "go" }]);
    await runtime.waitForIdle();

    expect(ends.size).toBe(2);
    expect(updates.every(({ event }) => !JSON.stringify(event).includes('"partial"'))).toBe(true);
    for (const [streamId, end] of ends) {
      const stream = updates.filter(({ event }) => event.streamId === streamId);
      expect(stream[0]!.event.message).toBeDefined();
      let lastKeyframe = -Infinity;
      let timed = 0;
      let content: Array<Record<string, unknown>> = [];
      for (const { at, event: { message, assistantMessageEvent: step } } of stream) {
        if (step.type.endsWith("_start")) expect(message).toBeDefined();
        else if (message && lastKeyframe > -Infinity) { expect(at - lastKeyframe).toBeGreaterThanOrEqual(1_000); timed++; }
        else if (!message) expect(at - lastKeyframe).toBeLessThan(1_000);
        if (message) {
          // A keyframe is the message after its step, a streaming tool call's raw argument JSON included.
          lastKeyframe = at;
          content = structuredClone(message.content ?? []);
          continue;
        }
        // Pi's semantics: deltas grow the addressed block; *_end carries its authoritative content.
        const block = content[step.contentIndex]!;
        if (step.type === "text_delta") block.text += step.delta;
        if (step.type === "thinking_delta") block.thinking += step.delta;
        if (step.type === "text_end") expect(block.text).toBe(step.content);
        if (step.type === "thinking_end") expect(block.thinking).toBe(step.content);
        if (step.type === "toolcall_delta") block.partialJson = String(block.partialJson ?? "") + step.delta;
        if (step.type === "toolcall_end") {
          expect(JSON.parse(String(block.partialJson))).toEqual(step.toolCall.arguments);
          content[step.contentIndex] = { ...step.toolCall };
        }
      }
      if (content.length === 3) expect(timed).toBeGreaterThan(0);
      expect<unknown>(end.type === "message_end" ? end.message.content : undefined).toEqual(content);
    }
    await runtime.close();
  });

  test("reopens an in-process effect_pending operation without repeating its side effect", async () => {
    let sideEffects = 0;
    const effectReached = Promise.withResolvers<void>();
    const originalTool = {
      name: "effect", label: "effect", description: "mutates once", parameters: Type.Object({}), replay: "never" as const,
      async execute() {
        sideEffects++;
        effectReached.resolve();
        await new Promise<void>(() => undefined);
        return { content: [{ type: "text" as const, text: "unreachable" }], details: undefined };
      },
    };
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    provider.setResponses([fauxAssistantMessage(fauxToolCall("effect", {}, { id: "effect-call" }), { stopReason: "toolUse" })]);
    const models = createModels();
    models.setProvider(provider.provider);
    const first = await openRuntime("effect-recovery", {
      options: { models, model: provider.getModel(), tools: [originalTool], compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } },
    });
    // Intentionally leave the original run blocked after its side effect to model an interrupted process.
    void first.prompt([{ type: "text", text: "perform effect" }]).catch(() => undefined);
    await effectReached.promise;
    expect(sideEffects).toBe(1);

    const replacementTool = {
      name: "effect", label: "effect", description: "must not replay", parameters: Type.Object({}), replay: "never" as const,
      async execute() {
        sideEffects++;
        throw new Error("duplicate side effect");
      },
    };
    provider.setResponses([fauxAssistantMessage("recovered without replay")]);
    const reopened = await openRuntime("effect-recovery", {
      options: { models, model: provider.getModel(), tools: [replacementTool], compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } },
    });
    await reopened.resumePendingOperation();
    await reopened.waitForIdle();

    expect(sideEffects).toBe(1);
    expect((await reopened.getMessages()).some((message) => message.role === "toolResult" && message.isError && JSON.stringify(message.content).includes("interrupted"))).toBe(true);
    await reopened.close();
  });

  test("a replay-safe tool cut off mid-run runs again on resume, instead of coming back as outcome unknown", async () => {
    let runs = 0;
    const reached = Promise.withResolvers<void>();
    const tool = (finish: boolean) => ({
      name: "lookup", label: "lookup", description: "reads", parameters: Type.Object({}), replay: "safe" as const,
      async execute() {
        runs++;
        reached.resolve();
        if (!finish) await new Promise<void>(() => undefined);
        return { content: [{ type: "text" as const, text: `looked up (${runs})` }], details: undefined };
      },
    });
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    provider.setResponses([fauxAssistantMessage(fauxToolCall("lookup", {}, { id: "lookup-call" }), { stopReason: "toolUse" })]);
    const models = fauxModels(provider);
    const first = await openRuntime("safe-replay", { options: harnessOptions(models, provider, [tool(false)]) });
    // The first run is left blocked mid-tool, as by a process cut off.
    void first.prompt([{ type: "text", text: "look it up" }]).catch(() => undefined);
    await reached.promise;

    provider.setResponses([fauxAssistantMessage("found it")]);
    const reopened = await openRuntime("safe-replay", { options: harnessOptions(models, provider, [tool(true)]) });
    expect(await reopened.resumePendingOperation()).toBe(true);
    await reopened.waitForIdle();
    expect(runs).toBe(2);
    const result = (await reopened.getMessages()).find(message => message.role === "toolResult");
    expect(result).toMatchObject({ isError: false, content: [{ type: "text", text: "looked up (2)" }] });
    await reopened.close();
  });

  test("a new prompt resumes a passively reopened operation instead of reporting the lane busy", async () => {
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    provider.setResponses([fauxAssistantMessage("continued after recovery")]);
    const models = createModels();
    models.setProvider(provider.provider);
    const options = { models, model: provider.getModel(), tools: [], compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } };
    const original = await openRuntime("prompt-recovery", {
      options,
    });
    const accepted = await original.lane.accept(
      { kind: "prompt", prompt: reinsInput([{ type: "text", text: "original" }]) },
      BACKGROUND_CONTEXT,
    );
    if (!accepted.ok) throw accepted.error;

    const reopened = await openRuntime("prompt-recovery", {
      options,
    });
    expect(reopened.isStreaming()).toBe(false);

    const submission = await reopened.prompt([{ type: "text", text: "continue" }]);
    await reopened.waitForIdle();

    const persisted = storedInputs("prompt-recovery").find(entry => JSON.stringify(entry).includes("continue"));
    expect(persisted?.id).toBe(submission.messageId);
    expect(provider.state.callCount).toBe(1);
    expect((await reopened.getMessages()).filter((message) => message.role === "user")).toHaveLength(2);
    await reopened.close();
    await original.harness.close(BACKGROUND_CONTEXT);
  });

  test("a replayed prompt Pi already admitted drives its reopened run; once that run ended, a replay drives nothing", async () => {
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    provider.setResponses([fauxAssistantMessage("recovered")]);
    const options = harnessOptions(fauxModels(provider), provider);
    const original = await openRuntime("prompt-replay", { options });
    const accepted = await original.lane.accept({ kind: "prompt", prompt: reinsInput([{ type: "text", text: "original" }], "replayed") }, BACKGROUND_CONTEXT);
    if (!accepted.ok) throw accepted.error;

    const reports: string[] = [];
    const reopened = await openRuntime("prompt-replay", {
      options,
      lifecycle: { started: runId => reports.push(`started ${runId}`), settled: (_runtime, outcome) => { reports.push(`settled ${outcome.runId}`); } },
    });
    const admitted = storedInputs("prompt-replay")[0]!.id;
    // The submission's reply was lost and it is sent again: it is answered, and its run driven.
    expect(await reopened.prompt([{ type: "text", text: "original" }], { reinsId: "replayed" })).toEqual({ messageId: admitted });
    await reopened.waitForIdle();
    expect(provider.state.callCount).toBe(1);
    expect(reports).toEqual([`started ${accepted.value.operationId}`, `settled ${accepted.value.operationId}`]);

    expect(await reopened.prompt([{ type: "text", text: "original" }], { reinsId: "replayed" })).toEqual({ messageId: admitted });
    await reopened.waitForIdle();
    expect(provider.state.callCount).toBe(1);
    expect(reports).toHaveLength(2);
    expect(storedInputs("prompt-replay")).toHaveLength(1);
    await reopened.close();
    await original.harness.close(BACKGROUND_CONTEXT);
  });

  test("is busy from an admission until its run's end is applied, with one busy edge each way; whenIdle resolves on the idle edge", async () => {
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    provider.setResponses([fauxAssistantMessage("done")]);
    const applied = Promise.withResolvers<void>();
    let ended = false;
    const edges: boolean[] = [];
    const runtime = await openRuntime("busy-edges", {
      options: harnessOptions(fauxModels(provider), provider),
      // The run's end is applied (its record, a child's report) once the test says so.
      lifecycle: { started() {}, settled: () => { ended = true; return applied.promise; } },
      onBusy: busy => edges.push(busy),
    });
    expect(runtime.isBusy()).toBe(false);
    await runtime.whenIdle();

    await runtime.prompt([{ type: "text", text: "work" }]);
    expect(runtime.isBusy()).toBe(true);
    expect(edges).toEqual([true]);
    let idle = false;
    const waiting = runtime.whenIdle().then(() => { idle = true; });
    await until(() => ended && !runtime.isStreaming());
    // Pi's run is over, its end not applied yet.
    expect(runtime.isBusy()).toBe(true);
    await Bun.sleep(5);
    expect(idle).toBe(false);
    applied.resolve();
    await waiting;
    expect(runtime.isBusy()).toBe(false);
    expect(edges).toEqual([true, false]);
    await runtime.close();
  });

  test("a resume is busy from its first line, before it finds what to drive", async () => {
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    provider.setResponses([fauxAssistantMessage("resumed")]);
    const options = harnessOptions(fauxModels(provider), provider);
    const original = await openRuntime("busy-resume", { options });
    const accepted = await original.lane.accept({ kind: "prompt", prompt: reinsInput([{ type: "text", text: "interrupted" }]) }, BACKGROUND_CONTEXT);
    if (!accepted.ok) throw accepted.error;
    const edges: boolean[] = [];
    const reopened = await openRuntime("busy-resume", { options, onBusy: busy => edges.push(busy) });

    const resumed = reopened.resumePendingOperation();
    expect(reopened.isBusy()).toBe(true);
    expect(await resumed).toBe(true);
    await reopened.whenIdle();
    expect(edges).toEqual([true, false]);
    expect(provider.state.callCount).toBe(1);
    await reopened.close();
    await original.harness.close(BACKGROUND_CONTEXT);
  });

  test("wait and close include a submission blocked before execution tracking", async () => {
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    provider.setResponses([fauxAssistantMessage("too late")]);
    const models = createModels();
    models.setProvider(provider.provider);
    const runtime = await openRuntime("admission-gate", {
      options: { models, model: provider.getModel(), tools: [], compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } },
    });
    const nativeAccept = runtime.lane.accept.bind(runtime.lane);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    Object.defineProperty(runtime.lane, "accept", { value: async (...args: Parameters<typeof nativeAccept>) => {
      entered.resolve();
      await release.promise;
      return nativeAccept(...args);
    } });

    const prompt = runtime.prompt([{ type: "text", text: "gated" }]);
    await entered.promise;
    expect(runtime.isStreaming()).toBe(true);
    let waited = false;
    const waiting = runtime.waitForIdle().then(() => { waited = true; });
    const closing = runtime.close();
    await Promise.resolve();
    expect(waited).toBe(false);
    release.resolve();
    await prompt;
    await waiting;
    await closing;
    expect(runtime.isStreaming()).toBe(false);
  });

  test("wait includes steering while native admission is still pending", async () => {
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    provider.setResponses([fauxAssistantMessage("handled")]);
    const models = createModels();
    models.setProvider(provider.provider);
    const runtime = await openRuntime("steering-gate", {
      options: { models, model: provider.getModel(), tools: [], compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } },
    });
    const nativeSteer = runtime.lane.steer.bind(runtime.lane);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    Object.defineProperty(runtime.lane, "steer", { value: async (...args: Parameters<typeof nativeSteer>) => {
      entered.resolve();
      await release.promise;
      return nativeSteer(...args);
    } });

    const steering = runtime.steer([{ type: "text", text: "gated" }]);
    await entered.promise;
    let waited = false;
    const waiting = runtime.waitForIdle().then(() => { waited = true; });
    await Promise.resolve();
    expect(waited).toBe(false);
    expect(runtime.isStreaming()).toBe(true);

    release.resolve();
    await steering;
    await waiting;
    expect((await runtime.getMessages()).at(-1)).toMatchObject({ role: "assistant" });
    await runtime.close();
  });

  test("nonterminal drive rejection emits no terminal event or stale outcome", async () => {
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    const models = createModels();
    models.setProvider(provider.provider);
    const runtime = await openRuntime("drive-failure", {
      options: { models, model: provider.getModel(), tools: [], compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } },
    });
    Object.defineProperty(runtime.lane, "drive", { value: async () => { throw new Error("injected nonterminal drive failure"); } });
    const events: string[] = [];
    on(runtime, (event) => events.push(event.type));

    await runtime.prompt([{ type: "text", text: "fail drive" }]);
    await Bun.sleep(0);

    expect(events).not.toContain("agent_end");
    expect(runtime.isStreaming()).toBe(false);
    expect((await runtime.getMessages()).filter((message) => message.role === "assistant")).toEqual([]);
    await runtime.harness.close(BACKGROUND_CONTEXT);
  });

  test("driving a reopened operation reports its run started, since Pi emits no run_start for it", async () => {
    for (const resume of [
      (runtime: AgentHarnessPiRuntime) => runtime.resumePendingOperation(),
      (runtime: AgentHarnessPiRuntime) => runtime.steer([{ type: "text", text: "carry on" }]),
    ]) {
        const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
      provider.setResponses([fauxAssistantMessage("resumed")]);
      const models = createModels();
      models.setProvider(provider.provider);
      const options = { models, model: provider.getModel(), tools: [], compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } };
      const original = await openRuntime("reopened-started", { options });
      const accepted = await original.lane.accept({ kind: "prompt", prompt: reinsInput([{ type: "text", text: "interrupted" }]) }, BACKGROUND_CONTEXT);
      if (!accepted.ok) throw accepted.error;

      const reports: string[] = [];
      const reopened = await openRuntime("reopened-started", {
        options,
        lifecycle: { started: runId => reports.push(`started ${runId}`), settled: (_runtime, outcome) => { reports.push(`settled ${outcome.runId}`); } },
      });
      await resume(reopened);
      await reopened.waitForIdle();

      expect(reports[0]).toBe(`started ${accepted.value.operationId}`);
      expect(reports).toContain(`settled ${accepted.value.operationId}`);
      await reopened.close();
      await original.harness.close(BACKGROUND_CONTEXT);
    }
  });

  test("keeps reopened operations passive until explicit recovery", async () => {
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    const recoveryStarted = Promise.withResolvers<void>();
    const finishRecovery = Promise.withResolvers<void>();
    provider.setResponses([async () => {
      recoveryStarted.resolve();
      await finishRecovery.promise;
      return fauxAssistantMessage("recovered");
    }]);
    const models = createModels();
    models.setProvider(provider.provider);
    const options = { models, model: provider.getModel(), tools: [], compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } };
    const originalRuntime = await openRuntime("recovery-harness", {
      options,
    });
    const acceptResult = await originalRuntime.lane.accept({ kind: "prompt", prompt: reinsInput([{ type: "text", text: "recover me" }]) }, BACKGROUND_CONTEXT);
    if (!acceptResult.ok) throw acceptResult.error;

    const reopened = await openRuntime("recovery-harness", {
      options,
    });
    expect(reopened.isStreaming()).toBe(false);
    expect(provider.state.callCount).toBe(0);
    let completions = 0;
    on(reopened, (event) => { if (event.type === "agent_end") completions++; });

    expect(await reopened.resumePendingOperation()).toBe(true);
    await recoveryStarted.promise;
    // A replay finds the operation already driven.
    expect(await reopened.resumePendingOperation()).toBe(true);
    await expect(reopened.prompt([{ type: "text", text: "competing" }]))
      .rejects.toThrow("already has an active operation");
    finishRecovery.resolve();
    await reopened.waitForIdle();

    expect(provider.state.callCount).toBe(1);
    expect(completions).toBe(1);
    expect((await reopened.getMessages()).at(-1)).toMatchObject({ role: "assistant", content: [{ type: "text", text: "recovered" }] });
    // Nothing is left to resume.
    expect(await reopened.resumePendingOperation()).toBe(false);
    await reopened.close();
    await originalRuntime.harness.close(BACKGROUND_CONTEXT);
  });

  test("cancels a blocked native tool through the harness context", async () => {
    const executing = Promise.withResolvers<void>();
    let observedAbort = false;
    const tool = {
      name: "plugin_effect", label: "effect", description: "blocks", parameters: Type.Object({}), replay: "never" as const,
      async execute(_id: string, _params: unknown, _onUpdate: unknown, _toolContext: unknown, _invocation: unknown, context: typeof BACKGROUND_CONTEXT) {
        executing.resolve();
        await new Promise<void>((_resolve, reject) => context.abortSignal?.addEventListener("abort", () => {
          observedAbort = true;
          reject(context.abortSignal?.reason);
        }, { once: true }));
        return { content: [{ type: "text" as const, text: "unreachable" }], details: undefined };
      },
    };
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    provider.setResponses([fauxAssistantMessage(fauxToolCall("plugin_effect", {}, { id: "blocked-call" }), { stopReason: "toolUse" })]);
    const models = createModels();
    models.setProvider(provider.provider);
    const runtime = await openRuntime("cancel-tool-harness", {
      options: { models, model: provider.getModel(), tools: [tool], compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } },
    });

    await runtime.prompt([{ type: "text", text: "run effect" }]);
    await executing.promise;
    await runtime.abort();
    await runtime.waitForIdle();

    expect(observedAbort).toBe(true);
    expect(runtime.isStreaming()).toBe(false);
    await runtime.close();
  });

  test("closes the harness once even when abort cleanup fails", async () => {
    const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
    const models = createModels();
    models.setProvider(provider.provider);
    let executionEnvCleanups = 0;
    const executionEnv = new NodeExecutionEnv({ cwd: "/tmp/close-harness" });
    executionEnv.cleanup = async () => { executionEnvCleanups++; };
    const runtime = await openRuntime("close-harness", {
      options: { models, model: provider.getModel(), tools: [], compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } },
      executionEnv,
    });
    let harnessCloses = 0;
    const nativeClose = runtime.harness.close.bind(runtime.harness);
    Object.defineProperty(runtime, "abort", { value: async () => { throw new Error("abort cleanup failed"); } });
    Object.defineProperty(runtime.harness, "close", { value: async (context: typeof BACKGROUND_CONTEXT) => { harnessCloses++; await nativeClose(context); } });

    const closing = runtime.close();
    await expect(closing).rejects.toThrow("abort cleanup failed");
    await expect(runtime.close()).rejects.toThrow("abort cleanup failed");
    expect(harnessCloses).toBe(1);
    expect(executionEnvCleanups).toBe(1);
  });

  test("aborts owned streaming work, clears steering, and lets wait observe settlement", async () => {
    const provider = fauxProvider({
      models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }],
      tokensPerSecond: 5,
      tokenSize: { min: 1, max: 1 },
    });
    provider.setResponses([fauxAssistantMessage("a deliberately long streaming response")]);
    const models = createModels();
    models.setProvider(provider.provider);
    const runtime = await openRuntime("abort-harness", {
      options: { models, model: provider.getModel(), tools: [], compaction: { enabled: false, reserveTokens: 20, keepRecentTokens: 20 } },
    });
    const started = Promise.withResolvers<void>();
    let completion: unknown;
    on(runtime, (event) => {
      if (event.type === "message_update") started.resolve();
      if (event.type === "agent_end") completion = event;
    });

    await runtime.prompt([{ type: "text", text: "begin" }]);
    await started.promise;
    await runtime.steer([{ type: "text", text: "discard me" }]);
    const waiting = runtime.waitForIdle();
    await runtime.abort();
    await waiting;

    expect(runtime.isStreaming()).toBe(false);
    expect(completion).toMatchObject({
      type: "agent_end",
      runId: expect.any(String),
      status: "aborted",
    });
    expect(await lastRunOutcome(runtime)).toMatchObject({ runId: expect.any(String), status: "aborted" });
    const watch = await runtime.lane.watch(BACKGROUND_CONTEXT);
    expect(watch.snapshot.queues).toEqual([]);
    watch.unsubscribe();
    await runtime.close();
  });

  describe("pause points", () => {
    test("a run held at its next request and suspended is resumed by a new runtime with one request, no retry and no interrupted message", async () => {
        const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
      provider.setResponses([fauxAssistantMessage("after the pause")]);
      const models = fauxModels(provider);
      const gate = new PauseGate();
      gate.close();
      const first = await openRuntime("held-request", { options: harnessOptions(models, provider), pauseGate: gate });
      expect(first.isPaused()).toBe(true);
      await first.prompt([{ type: "text", text: "hello" }]);
      await until(() => first.isPaused() && first.isStreaming());
      expect(provider.state.callCount).toBe(0);
      await first.suspend();

      const reopened = await openRuntime("held-request", { options: harnessOptions(models, provider) });
      const events: string[] = [];
      on(reopened, event => events.push(event.type));
      expect(await reopened.resumePendingOperation()).toBe(true);
      await reopened.waitForIdle();
      expect(provider.state.callCount).toBe(1);
      expect(events).not.toContain("auto_retry_start");
      expect(await reopened.getMessages()).toMatchObject([{ role: "user" }, { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "after the pause" }] }]);
      expect(await lastRunOutcome(reopened)).toMatchObject({ status: "completed" });
      await reopened.close();
    });

    test("a tool call held before it runs and suspended runs once, normally, in the runtime that resumes it", async () => {
        const gate = new PauseGate();
      const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
      // The pause starts while the model answers with a tool call, so the run is held at the call.
      provider.setResponses([() => { gate.close(); return fauxAssistantMessage(fauxToolCall("effect", {}, { id: "effect-call" }), { stopReason: "toolUse" }); }, fauxAssistantMessage("done")]);
      const models = fauxModels(provider);
      const tool = countedTool();
      const first = await openRuntime("held-tool", { options: harnessOptions(models, provider, [tool]), pauseGate: gate });
      await first.prompt([{ type: "text", text: "run it" }]);
      await until(() => gate.closed && first.isPaused() && first.isStreaming());
      expect(tool.runs).toBe(0);
      await first.suspend();

      const reopened = await openRuntime("held-tool", { options: harnessOptions(models, provider, [tool]) });
      expect(await reopened.resumePendingOperation()).toBe(true);
      await reopened.waitForIdle();
      expect(tool.runs).toBe(1);
      expect(provider.state.callCount).toBe(2);
      const messages = await reopened.getMessages();
      expect(messages.find(message => message.role === "toolResult")).toMatchObject({ isError: false, content: [{ type: "text", text: "ran 1" }] });
      expect(messages.at(-1)).toMatchObject({ role: "assistant", content: [{ type: "text", text: "done" }] });
      await reopened.close();
    });

    test("a run is not paused while a tool call is in flight; it is held at the request after it, and released when the gate opens", async () => {
        const gate = new PauseGate();
      const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
      provider.setResponses([fauxAssistantMessage(fauxToolCall("effect", {}, { id: "slow-call" }), { stopReason: "toolUse" }), fauxAssistantMessage("finished")]);
      const models = fauxModels(provider);
      const finishTool = Promise.withResolvers<void>();
      const tool = countedTool(finishTool.promise);
      const runtime = await openRuntime("tool-in-flight", { options: harnessOptions(models, provider, [tool]), pauseGate: gate });
      await runtime.prompt([{ type: "text", text: "run it" }]);
      await until(() => tool.runs === 1);
      gate.close();
      await Bun.sleep(20);
      expect(runtime.isPaused()).toBe(false);
      finishTool.resolve();
      await until(() => runtime.isPaused());
      expect(provider.state.callCount).toBe(1);
      gate.open();
      await runtime.waitForIdle();
      expect(provider.state.callCount).toBe(2);
      expect((await runtime.getMessages()).at(-1)).toMatchObject({ role: "assistant", content: [{ type: "text", text: "finished" }] });
      await runtime.close();
    });

    test("a tool call Pi recorded as started but never finished (its harness faulted) does not keep the runtime from pausing", async () => {
        let failCommits = false;
      const storage = new SessionStorage(storageOf("faulted-tool"),
        async writes => { if (failCommits) throw new Error("storage gone"); return writes; }, () => undefined);
      const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
      provider.setResponses([fauxAssistantMessage(fauxToolCall("effect", {}, { id: "faulted-call" }), { stopReason: "toolUse" })]);
      const models = fauxModels(provider);
      // The tool's outcome cannot be committed, so Pi faults the harness and never reports the call ended.
      const tool = { ...countedTool(), async execute() { failCommits = true; return { content: [{ type: "text" as const, text: "lost" }], details: undefined }; } };
      const runtime = await openRuntime("faulted-tool", { storage, options: harnessOptions(models, provider, [tool]), pauseGate: new PauseGate(), onError: () => {} });
      await runtime.prompt([{ type: "text", text: "run it" }]);
      await until(() => failCommits && !runtime.isStreaming());
      expect(runtime.isPaused()).toBe(true);
      await runtime.close().catch(() => undefined);
    });

    test("an abort releases a held run, which ends aborted without a request", async () => {
        const provider = fauxProvider({ models: [{ id: "fake", contextWindow: 2_000, maxTokens: 100 }] });
      provider.setResponses([fauxAssistantMessage("never asked")]);
      const models = fauxModels(provider);
      const gate = new PauseGate();
      gate.close();
      const runtime = await openRuntime("held-abort", { options: harnessOptions(models, provider), pauseGate: gate });
      await runtime.prompt([{ type: "text", text: "hello" }]);
      await until(() => runtime.isPaused() && runtime.isStreaming());
      await runtime.abort();
      await runtime.waitForIdle();
      expect(provider.state.callCount).toBe(0);
      expect(await lastRunOutcome(runtime)).toMatchObject({ status: "aborted" });
      await runtime.close();
    });
  });
});
