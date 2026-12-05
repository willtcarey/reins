# Session tree: edit and resend, then branches

Status: **planned** (2026-12-05). Slice 1 is ready to build; the later slices are the direction, to be detailed when they come.

## Why

The user often wants to change a message they sent and send it again: a question asked badly, a detail missing. Today the only way is a new message after the answer, which keeps the bad turn in the model's context, or a new session, which loses the rest.

A Pi session is already a tree. Each entry stores its parent, and the model sees only the **active branch**, from the current tip back to the start. Editing a message is moving the tip back to before it and sending the new text, which starts a new branch. The old branch is kept.

The UI matters most here: the user sees one ordinary conversation, and the tree shows only where it helps.

## What Reins has already

- **Storage is a tree:** `session_messages` keeps each entry's `parent_id`. Reading the transcript already follows the active branch (`pi.branch.tip/main`, `loadActiveMessages`, docs/dev/session-message-persistence.md). Older branches are kept.
- **The harness can move the tip:** `@taco-ai/pi-harness` has a `navigation` operation, `{ kind: "navigation", targetId, options?: { summarize?, label?, customInstructions? } }` (`navigateTree`). Reins never calls it today.

## Slice 1: edit and resend

**The action**
- A user message's action menu gets **Edit**. Nothing new on hover.
- **Only on the user's own messages.** Messages sent by another session, an automation or an extension cannot be edited.
- **Any earlier user message**, not only the last one: the tree handles each the same way.
- **Disabled while the session runs.** No offer to stop it: the user stops it first if they want to.

**Editing, in the composer** (not inline in the bubble: skills, file pickers, image drop and sending live in the composer)
- The composer fills with the message's text and images. Images and attachments can be removed or added as usual.
- A bar above the composer: "Editing a message · the conversation continues from here", with **Cancel**. Esc cancels too.
- **The messages after it dim** in the chat, so the user sees what the new attempt replaces before sending.
- When tool calls came after that message, the bar adds: "Files changed and commands run after this message are not undone."
- Cancel restores the composer as it was before Edit, and the chat.

**Sending**
- Reins runs `navigation` to the entry before the edited message (no summary), then sends the new text as a prompt, in one step from the user's point of view. A failure leaves the session as it was and keeps the text in the composer.
- The dimmed messages leave the chat, and the new message takes the edited one's place.
- **The new message shows "Edited"**, small and muted, where its other details are. That is all: no "earlier version kept", no count.

**Reading the active branch**
Everything that shows or reads a session's conversation must follow the active branch, so an edited session reads as an ordinary conversation:
- the chat, its paging and live updates (the conversations store, optimistic inputs)
- `sessions.entries` and search for scripts, session search in the app
- the first-message label and the session's name fallback
- unread and run records, child reports (they already follow the run's tip)
- compaction (it already works on the active branch)
- extensions that read entries (the coordinator builds its own threads, but check `entries`)

Each one is checked, and a test covers it, as part of slice 1.

**Not in slice 1:** switching between branches, a summary of the old branch, fork, and showing the tree.

## Later slices

2. **Switching branches.** On an edited message, "‹ 1 of 2 ›" moves between its versions, with `navigation`. It replaces the "Edited" label in the same place.
3. **Fork.** "Continue in a new session from here" on any message: a new session holding the branch up to that point. It fits the coordinator: try something again differently without losing the first attempt.
4. **A summary when leaving a branch.** A checkbox in the editing bar, "Bring a summary of the old attempt" (`summarize: true`).
5. **Compaction strategies per session kind.** Compaction and handoff are both tree operations:
   - Pi's compaction adds a summary entry and keeps recent messages, on the same branch.
   - A **handoff** is `navigation` to the root (`targetId: null`) with a summary: the next run starts afresh from the summary, and everything before stays in the tree.

   A session kind could choose its strategy, and both would show in the chat as a marker ("Context summarized here", "Handed off here") with the earlier part one click away.
