# Interrupts

Status: **planned** (2026-11-24). The model, the storage and the API are below. Two choices are still open (*Open*): which source to build first, and how Executor's approvals are held, which a test decides.

## Why

Some work should not go on without the user's answer:
- a risky tool call (a force push, `kubectl delete`, a Stripe write)
- an MCP server asking for input in the middle of a call
- an API key an agent needs
- a repository's MCP command waiting to be turned on (ADR-040)
- an agent that cannot decide between two approaches
- an extension's own question ("start a review session for PR #42?")

Today each feature does its own thing:
- **Executor** returns an approval link that the agent repeats in the chat. The link expires after 10 minutes, and in a coordinator's hidden workers nobody sees it.
- **Secrets** opens a form in the Inspector and wakes the session later.
- **Repo MCP commands** wait for a `/mcp` toggle.
- **Agents** write their question in the chat.

The user mostly works from a coordinator's Desk, not from sessions' chats, so a question that appears only in a chat is missed.

## The model

**An interrupt is a session waiting for the user's answer.** Reins:
- stores it
- shows it wherever the session shows: its chat, "Waiting for you" in the sidebar, and a push notification
- tells the session's parent, as a child's report reaches it
- delivers the answer back, so the work continues from it

**Only the user answers.** Nothing answers by itself:
- Agents cannot answer: no script method resolves an interrupt.
- Extensions answer only for the user's own action, such as a Desk button.

**One surface for every source.** A gate, an MCP server, Secrets and an extension all raise the same kind of record, and the user sees and answers them the same way.

## Sources

| Source | Example | How it waits |
|---|---|---|
| **A gate** on a tool call, built-in tools and every MCP server | `git push --force`, an MCP tool marked `destructiveHint` | held in place, before the call runs |
| **MCP elicitation**, from any server | a form or a choice in the middle of a call | held in place, during the call |
| **Executor** approvals | a Slack post, a Stripe write | held in place (native mode) or paused and resumed (model mode): *Open* |
| **Secrets** | an agent needs an API key | the turn ends; the answer arrives as a message |
| **Repo MCP commands** (ADR-040) | turning on a repo's `.mcp.json` server | the turn ends; the answer arrives as a message |
| **An agent's own question** | "which of these two approaches?" | held in place (an ask tool) |
| **An extension's own question** | Spoke: "start a review for PR #42?" | none: the extension acts on the answer |

The MCP spec has no approval protocol: it asks clients to keep a human in the loop and gives hints (`destructiveHint`, `readOnlyHint`). Asking before a call is therefore Reins' job, as the client (the gate). A server asks during a call only through elicitation, as Executor does, because only it knows which of the calls inside an `execute` program are writes.

## Two ways to wait

1. **Held in place.** The run stops at a tool call and continues from its result once answered. The model makes the call once, and is not told "declined, call again".
   - **A gate holds before the call is sent,** so nothing outside waits. After a reload, the run stops at the same call and asks again from the stored interrupt.
   - **Elicitation holds during the call.** The server keeps its request open, so a server reload loses it (Executor cannot resume a lost session either). The interrupt then becomes `expired`, and the call fails as "may have run".
   - **A call made inside an `execute` script** (`reins.tools.call`) holds the script. A reload ends the script, which fails the call as "may have run", even when a gate held it before anything was sent.
2. **The turn ends, and the answer arrives later as a message.** This is durable for hours and through reloads: nothing waits in memory. The source delivers the answer as a message to the session, which continues in a new run.

Both look the same to the user. They differ only in how the answer gets back.

## Storage

A table in Reins' own database: holding calls and showing "Waiting for you" are host features, and every source writes to it.

```sql
CREATE TABLE interrupts (
  id TEXT PRIMARY KEY,
  session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,   -- null: an extension's question about no session
  source TEXT NOT NULL,          -- 'gate' | 'mcp' | 'secrets' | '<extension>' …
  title TEXT NOT NULL,
  detail TEXT,                   -- Markdown: what is asked and why
  answer_schema TEXT NOT NULL,   -- JSON: approve/decline, a choice, or a form
  payload TEXT,                  -- the source's own data (the held tool call's ID, Executor's requestId)
  status TEXT NOT NULL CHECK (status IN ('open', 'answered', 'cancelled', 'expired')),
  answer TEXT,                   -- JSON
  answered_via TEXT,             -- 'chat' | 'notification' | '<extension>'
  delivered_at TEXT,             -- the answer reached its source: the call continued, or the message was sent
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE UNIQUE INDEX interrupts_one_open_per_session ON interrupts(session_id) WHERE status = 'open';
```

- **The record is kept** after the answer: what was asked, what the user answered, when and from where ("who approved this Stripe write?").
- **One open interrupt per session,** since a held call stops the run. The index enforces this, and a later change can relax it without a migration.
- **`delivered_at`** is set once the answer reached its source. If an answer is given during a reload, Reins delivers it when it starts, as automations do.
- **`expired`** is for a source with its own limit (an elicitation lost to a reload, an Executor pause gone stale). The chat then says so instead of showing a dead button.
- **Sensitive answers** (a secret's value) are not stored here: the Secrets source keeps the value in its own encrypted store and records only that it was given.

## API

**Server SDK (extensions):**
```ts
reins.interrupts.raise({ sessionId?, title, detail?, answerSchema, payload? })   // → Interrupt
reins.interrupts.resolve(id, answer, { via })   // the user's answer, from the extension's own UI; not for scripts
reins.interrupts.cancel(id)                     // its raiser no longer needs it
```

**Sessions:**
- `sessions.get(id).waiting`: the session's open interrupt (`{ id, title, detail, answerSchema }`), or null. The sidebar, the chat and the coordinator read it from here.

**Scripts:** read-only (`sessions.get(...).waiting`). No script method resolves an interrupt.

Not in the first version: `list`, `onRaised`/`onResolved` events, claims (an extension saying "I show this one"), and model resolvers. A coordinator learns of its workers' interrupts from the message its parent session receives, and reads `waiting` to see whether one is still open.

## What the user sees

- **In the chat:** the question at the held call (or at the end of the turn), with controls drawn from its answer schema: Approve and Decline, a choice, or a form.
- **In the sidebar and Recent:** "Waiting for you" on the session, stronger than unread.
- **As a notification:** "<session>: <title>", opening the session. A later notification of the same session replaces it (its tag), and answering clears it on every device.
- **On a coordinator's Desk** (coordinator-reins): the parent's message about a worker becomes an *approve* ask on that piece's card. The card's buttons call `resolve`. An answer given in the worker's chat closes the ask, since `waiting` is null.

## Open

1. **The first source.** Either the gate, which covers built-in tools and every MCP server and is the easiest to hold, or Executor's approvals, the problem the user has today. The primitive is the same either way.
2. **How Executor's approvals are held.** A test decides:
   - **Native mode:** does a held request survive half an hour to an hour (the longest the user expects an approval to wait)?
   - **Model mode** (the call returns paused with a `requestId`, and Reins would call `resume` itself with the user's answer): how long does a pause stay resumable, and can `resume` be called after Reins reconnects to Executor?

   If model-mode pauses survive both, Executor uses the turn-ends path (durable); if not, the held path. Either way, agents may not call `resume` themselves, or they could approve their own calls.
3. **Gate rules.** Where they are set (Settings, a project's config), what they match (a tool, an MCP annotation, a bash pattern), and how they apply to `reins.*` calls inside scripts as well as model tools. This is built on the `beforeCall` hook (docs/TODO.md *More session hooks*).
4. **Moving existing features onto interrupts:** Secrets requests and repo MCP commands, after the first source works.

## Related

ADR-040 (repo MCP commands, browser-only allowing), docs/features/secrets.md (a request answered later, the session woken), docs/features/notifications.md, docs/dev/mcp-servers.md, the Coordinator's Desk (`~/Workspaces/coordinator-reins/docs/design.md` *The Desk*), Executor's elicitation modes (`apps/docs/content/mcp.md` in `UsefulSoftwareCo/executor`: `automatic`, `model`, `native`, `browser`), MCP elicitation (form and URL modes), docs/TODO.md *More session hooks*.
