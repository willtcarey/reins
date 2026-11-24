import { expect, test } from "bun:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@taco-ai/pi-harness";
import type { ReinsToolCalls } from "../../tools/index.js";
import { createReinsTools, type ReinsTool } from "../../session-runtime/reins-tools.js";

/** Snapshot of the tool definitions as the model has always seen them: the model-visible surface
 * (names, labels, descriptions, parameter JSON schema, order) must not change. */
const MODEL_VISIBLE_SURFACE: unknown = [
  {
    "name": "create_task",
    "label": "Create Task",
    "description": "Create a new task for the current project. Only use this when the user explicitly asks you to create a task — do not proactively create tasks.",
    "parameters": {
      "type": "object",
      "required": [
        "title",
        "description"
      ],
      "properties": {
        "title": {
          "description": "Concise task title (imperative mood, e.g. \"Add dark mode support\")",
          "type": "string"
        },
        "description": {
          "description": "Brief description with actionable detail (1-3 sentences)",
          "type": "string"
        },
        "branch_name": {
          "description": "Give the task a branch of its own, in task/<slug> format: its sessions' checkout is put on it before each run (made if missing). For a source that is a worktree made on its own branch, give that branch. Omit it for a task whose sessions work on whatever is checked out.",
          "type": "string"
        },
        "source": {
          "type": "object",
          "required": ["path"],
          "properties": {
            "path": { "description": "An absolute path (no ~).", "type": "string" },
            "node_id": { "description": "The node it is on; left out, this session's node.", "type": "string" }
          },
          "description": "A git worktree or other checkout of this project for the task to work in; its sessions start there (their Changes, files and tools use it). Omit it to work in the project's checkout."
        },
        "prompt": {
          "description": "Optional initial prompt to kick off a session on the new task. The session starts in the background (fire-and-forget) — the tool returns immediately. Use this to start work on the task right away.",
          "type": "string"
        }
      }
    },
    "replay": "never"
  },
  {
    "name": "search",
    "label": "Search API",
    "description": "Discover Reins internal API functions available to the `execute` tool. Returns documentation-only TypeScript interfaces for the existing `reins` object and referenced domain types, filtered by query. Use this before writing `execute` scripts for Reins-managed data or UI state. Use an empty query to inspect the full API surface. In `execute` scripts, call methods on the provided `reins` object; these interfaces are documentation only.",
    "parameters": {
      "type": "object",
      "required": [
        "query"
      ],
      "properties": {
        "query": {
          "description": "What you're looking for — a category, function name, or description. Use an empty string to inspect the full API surface.",
          "type": "string"
        }
      }
    },
    "replay": "safe"
  },
  {
    "name": "execute",
    "label": "Execute",
    "description": "Run async JavaScript against Reins internals. Write a function body using the existing `reins` object, the server SDK bound to your session. Use the `search` tool to discover functions not already documented in the system prompt. Use `return` to produce a result; `text(value)` and `image(...images)` add content blocks before it, in call order. `image()` takes `{ data, mimeType }` (data base64 or bytes) and results of `reins.tools.call` and `reins.images.generate`.",
    "parameters": {
      "type": "object",
      "required": [
        "code"
      ],
      "properties": {
        "code": {
          "description": "Async JavaScript function body. Has access to the existing `reins` object for Reins-managed data or UI state. Use `return` to produce a result. Use the `search` tool for functions not already documented in the system prompt.",
          "type": "string"
        }
      }
    },
    "replay": "never"
  }
];

const unexpected = async (): Promise<never> => { throw new Error("unexpected call"); };
const calls = (overrides: Partial<ReinsToolCalls> = {}): ReinsToolCalls => ({
  executeScript: unexpected, searchScript: unexpected, createTask: unexpected, ...overrides,
});
const tool = (name: string, overrides: Partial<ReinsToolCalls>) => createReinsTools(calls(overrides)).find(item => item.name === name)!;
function run(item: ReinsTool, params: Record<string, unknown>, signal?: AbortSignal) {
  const context = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
  const invocation = { invocationId: "call", operationId: "call", turnId: "turn", async getMemo() { return undefined; }, async setMemo() {} };
  return item.execute("call", params, () => undefined, undefined, invocation, context);
}
/** A failed call as an app reports it: its outcome is a property, since the app may run other code. */
const failed = (message: string, outcome: "unknown" | "not_run") => Object.assign(new Error(message), { outcome });
const textOf = (result: { content: Array<{ type: string; text?: string }> }) => result.content.map(item => item.text).join("");

test("the model-visible tool surface is unchanged", () => {
  const surface: unknown = createReinsTools(calls()).map(item => ({
    name: item.name, label: item.label, description: item.description,
    parameters: JSON.parse(JSON.stringify(item.parameters)), replay: item.replay,
  }));
  expect(surface).toEqual(MODEL_VISIBLE_SURFACE);
});

test("execute returns the script's text, and a script error reaches the model unchanged", async () => {
  const seen: Array<{ code: string; signal?: AbortSignal }> = [];
  const execute = tool("execute", { executeScript: async (code, signal) => { seen.push({ code, signal }); return code === "ok" ? { ok: true, text: "42" } : { ok: false, error: "boom" }; } });
  expect(await run(execute, { code: "ok" })).toEqual({ content: [{ type: "text", text: "42" }], details: { success: true } });
  expect(await run(execute, { code: "fail" })).toEqual({ content: [{ type: "text", text: "Error: boom" }], details: { success: false, error: "boom" } });
  const controller = new AbortController();
  await run(execute, { code: "ok" }, controller.signal);
  expect(seen[2]!.signal?.aborted).toBe(false);
  controller.abort();
  expect(seen[2]!.signal?.aborted).toBe(true);
});

test("execute gives the model the script's content blocks when the app sends them, else its text (an app of older code)", async () => {
  const image = { type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" };
  const content = [{ type: "text" as const, text: "before" }, image, { type: "text" as const, text: "42" }];
  const withContent = tool("execute", { executeScript: async () => ({ ok: true, text: "before\n42", content }) });
  expect(await run(withContent, { code: "x" })).toEqual({ content, details: { success: true } });
  const textOnly = tool("execute", { executeScript: async () => ({ ok: true, text: "42" }) });
  expect(await run(textOnly, { code: "x" })).toEqual({ content: [{ type: "text", text: "42" }], details: { success: true } });
});

test("an unknown outcome is stated for side-effecting tools and each call is attempted once", async () => {
  let attempts = 0;
  const unknown = async (): Promise<never> => { attempts++; throw failed("The server is reloading", "unknown"); };
  const execute = await run(tool("execute", { executeScript: unknown }), { code: "return 1" });
  expect(textOf(execute)).toBe("Error: The server is reloading. The script's outcome is unknown: it may have run, with side effects. Check before re-running it.");
  expect(execute.details).toEqual({ success: false, error: "The server is reloading" });
  const created = await run(tool("create_task", { createTask: unknown }), { title: "T", description: "D" });
  expect(textOf(created)).toContain("The outcome is unknown: the task may have been created.");
  expect(created.details).toBeNull();
  expect(attempts).toBe(2);

  const notRun = async (): Promise<never> => { throw failed("The server is reloading", "not_run"); };
  expect(textOf(await run(tool("execute", { executeScript: notRun }), { code: "x" }))).toBe("Error: The server is reloading. The script did not run.");
  expect(textOf(await run(tool("create_task", { createTask: notRun }), { title: "T", description: "D" }))).toBe("Error: The server is reloading. The task was not created.");
  expect(await run(tool("search", { searchScript: notRun }), { query: "" })).toEqual({ content: [{ type: "text", text: "Error: The server is reloading" }], details: { matchCount: 0 } });
  // A definitive rejection reaches the model as it is.
  expect(textOf(await run(tool("create_task", { createTask: async () => { throw new Error("Project not found"); } }), { title: "T", description: "D" }))).toBe("Error: Project not found");
});

test("create_task forwards the model's parameters and reports whether a session is starting", async () => {
  const inputs: unknown[] = [];
  const task = { id: 7, title: "T", branch_name: "task/t" };
  const create = tool("create_task", { createTask: async input => { inputs.push(input); return { task, sessionStarting: input.prompt !== undefined }; } });
  expect(await run(create, { title: "T", description: "D" })).toEqual({ content: [{ type: "text", text: JSON.stringify(task, null, 2) }], details: task });
  const started = await run(create, { title: "T", description: "D", branch_name: "task/x", prompt: "Go" });
  expect(JSON.parse(textOf(started))).toEqual({ ...task, _note: "Session started in background — watch for progress via WebSocket events." });
  expect(inputs).toEqual([{ title: "T", description: "D" }, { title: "T", description: "D", branchName: "task/x", prompt: "Go" }]);
});

test("search returns the server's documentation text and match count", async () => {
  const search = tool("search", { searchScript: async query => ({ text: `docs for ${query}`, matchCount: 3 }) });
  expect(await run(search, { query: "tasks" })).toEqual({ content: [{ type: "text", text: "docs for tasks" }], details: { matchCount: 3 } });
});
