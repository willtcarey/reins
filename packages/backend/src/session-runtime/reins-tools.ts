/**
 * Reins application tools (`create_task`, `search`, `execute`), for a session running on the server.
 *
 * Each tool forwards to one server operation through `ReinsToolCalls`, which the runtime delivers at
 * each call to the current app (`App.executeScript`, …), bound to the calling session
 * (the app derives project/task scope from its row).
 */

import { Type } from "typebox";
import type { AgentHarnessTool } from "@taco-ai/pi-harness";
import type { HostToolContext } from "./tools.js";
import type { ReinsToolCalls } from "../tools/index.js";
import type { ScriptExecuteResult } from "../tools/execute.js";

/** The Reins tools' model-visible names (the system prompt names `execute`). */
export const reinsToolNames = { createTask: "create_task", search: "search", execute: "execute" } as const;

/* A call failing with an `outcome` (`App.executeScript`: an object
 * property, not a class, since the app that throws it may run other code than this runtime) classifies
 * a failure: "unknown" may have run (the app stopped under it), "not_run" did not. */
const outcomeOf = (error: unknown) => typeof error === "object" && error !== null && "outcome" in error ? error.outcome : undefined;

export type ReinsTool = AgentHarnessTool<HostToolContext | undefined>;

const text = (value: string) => [{ type: "text" as const, text: value }];
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Failure text for side-effecting calls: an unknown outcome is stated, never retried here. */
function failure(error: unknown, unknownOutcome: string, notRun: string): string {
  if (outcomeOf(error) === "unknown") return `Error: ${message(error)}. ${unknownOutcome}`;
  if (outcomeOf(error) === "not_run") return `Error: ${message(error)}. ${notRun}`;
  return `Error: ${message(error)}`;
}

const createTaskParameters = Type.Object({
  title: Type.String({ description: "Concise task title (imperative mood, e.g. \"Add dark mode support\")" }),
  description: Type.String({ description: "Brief description with actionable detail (1-3 sentences)" }),
  branch_name: Type.Optional(
    Type.String({ description: "Give the task a branch of its own, in task/<slug> format: its sessions' checkout is put on it before each run (made if missing). For a source that is a worktree made on its own branch, give that branch. Omit it for a task whose sessions work on whatever is checked out." }),
  ),
  source: Type.Optional(
    Type.Object({
      path: Type.String({ description: "An absolute path (no ~)." }),
      node_id: Type.Optional(Type.String({ description: "The node it is on; left out, this session's node." })),
    }, {
      description: "A git worktree or other checkout of this project for the task to work in; its sessions start there " +
        "(their Changes, files and tools use it). Omit it to work in the project's checkout.",
    }),
  ),
  prompt: Type.Optional(
    Type.String({
      description:
        "Optional initial prompt to kick off a session on the new task. " +
        "The session starts in the background (fire-and-forget) — the tool returns immediately. " +
        "Use this to start work on the task right away.",
    }),
  ),
});

const searchParameters = Type.Object({
  query: Type.String({
    description:
      "What you're looking for — a category, function name, or description. " +
      "Use an empty string to inspect the full API surface.",
  }),
});

const executeParameters = Type.Object({
  code: Type.String({
    description:
      "Async JavaScript function body. Has access to the existing `reins` object " +
      "for Reins-managed data or UI state. Use `return` to produce a result. " +
      "Use the `search` tool for functions not already documented in the system prompt.",
  }),
});

function createTaskTool(calls: ReinsToolCalls): AgentHarnessTool<HostToolContext | undefined, typeof createTaskParameters> {
  return {
    name: reinsToolNames.createTask,
    label: "Create Task",
    description:
      "Create a new task for the current project. " +
      "Only use this when the user explicitly asks you to create a task — do not proactively create tasks.",
    parameters: createTaskParameters,
    replay: "never",
    async execute(_toolCallId, params, _onUpdate, _toolContext, _invocation, context) {
      try {
        const { task, sessionStarting } = await calls.createTask({
          title: params.title, description: params.description,
          ...(params.branch_name !== undefined ? { branchName: params.branch_name } : {}),
          ...(params.source === undefined ? {} : {
            source: { path: params.source.path, ...(params.source.node_id === undefined ? {} : { nodeId: params.source.node_id }) },
          }),
          ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
        }, context.abortSignal);
        const result: Record<string, unknown> & { _note?: string } = { ...task };
        if (params.prompt) {
          result._note = sessionStarting
            ? "Session started in background — watch for progress via WebSocket events."
            : "Prompt was provided but session creation is not available in this context.";
        }
        return { content: text(JSON.stringify(result, null, 2)), details: task };
      } catch (error) {
        return {
          content: text(failure(error,
            "The outcome is unknown: the task may have been created. Check the project's tasks before retrying.",
            "The task was not created.")),
          details: null,
        };
      }
    },
  };
}

function searchTool(calls: ReinsToolCalls): AgentHarnessTool<HostToolContext | undefined, typeof searchParameters> {
  return {
    name: reinsToolNames.search,
    label: "Search API",
    description:
      "Discover Reins internal API functions available to the `execute` tool. " +
      "Returns documentation-only TypeScript interfaces for the existing `reins` object " +
      "and referenced domain types, filtered by query. " +
      "Use this before writing `execute` scripts for Reins-managed data or UI state. " +
      "Use an empty query to inspect the full API surface. " +
      "In `execute` scripts, call methods on the provided `reins` object; " +
      "these interfaces are documentation only.",
    parameters: searchParameters,
    // Read-only on the server: a call an interruption cut off is run again.
    replay: "safe",
    async execute(_toolCallId, params, _onUpdate, _toolContext, _invocation, context) {
      try {
        const result = await calls.searchScript(params.query, context.abortSignal);
        return { content: text(result.text), details: { matchCount: result.matchCount } };
      } catch (error) {
        return { content: text(`Error: ${message(error)}`), details: { matchCount: 0 } };
      }
    },
  };
}

function executeTool(calls: ReinsToolCalls): AgentHarnessTool<HostToolContext | undefined, typeof executeParameters> {
  return {
    name: reinsToolNames.execute,
    label: "Execute",
    description:
      "Run async JavaScript against Reins internals. " +
      "Write a function body using the existing `reins` object, the server SDK bound to your session. " +
      "Use the `search` tool to discover functions not already documented in the system prompt. " +
      "Use `return` to produce a result; `text(value)` and `image(...images)` add content blocks before it, in call order. " +
      "`image()` takes `{ data, mimeType }` (data base64 or bytes) and results of `reins.tools.call` and `reins.images.generate`.",
    parameters: executeParameters,
    replay: "never",
    async execute(_toolCallId, params, _onUpdate, _toolContext, _invocation, context) {
      let result: ScriptExecuteResult;
      try {
        result = await calls.executeScript(params.code, context.abortSignal);
      } catch (error) {
        const reason = message(error);
        return {
          content: text(failure(error,
            "The script's outcome is unknown: it may have run, with side effects. Check before re-running it.",
            "The script did not run.")),
          details: { success: false, error: reason },
        };
      }
      // `content` is absent from an app of older code.
      return result.ok
        ? { content: result.content ?? text(result.text), details: { success: true } }
        : { content: text(`Error: ${result.error}`), details: { success: false, error: result.error } };
    },
  };
}

/** The model-visible surface (names, descriptions, parameters) and order are part of the product contract. */
export function createReinsTools(calls: ReinsToolCalls): ReinsTool[] {
  return [createTaskTool(calls), searchTool(calls), executeTool(calls)];
}
