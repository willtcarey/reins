# Review

Changes (beside Chat in the toolbar) lets you review the work an agent has done. It shows a syntax-highlighted diff, and the Inspector's **Changes** tab beside it shows the changed files as a navigable tree ([workspace-panes.md](workspace-panes.md) *The Inspector*). The diff always reflects the **selected session's branch** — not whatever branch happens to be checked out.

A moved or renamed file appears in the file tree at its new path, and its diff header shows the old path beside it. Paths with spaces or non-ASCII characters appear as they are.

When viewing a session of a task that has a branch of its own (see [Tasks](tasks.md#branches)), the diff shows changes on the task's branch compared to the base branch. For a task without a branch of its own, it shows what changed in the session's checkout since the task's first run started: commits since that commit, and uncommitted and new files. Before the task's first run, and for a scratch session (no task), the diff shows the live working copy against the base branch.

### What Changes is measured against

"The base branch" is the later of the local base branch (`main`) and origin's (`origin/main`): where the session's work leaves whichever of them it has most recently. So a local `main` that has fallen behind origin does not add to Changes everything that was merged on origin since: a worker that made its checkout from `origin/main` shows only its own work. When the local `main` is ahead of origin (commits not pushed yet), or the session works on `main` itself, the local one is used, as without a remote. When the two have diverged, origin's is used. A repository without a remote, or without that branch on origin, uses the local base branch.

A task without a branch of its own keeps measuring from where its first run started, unless the checkout has since taken in later work from `origin/main` (a checkout made from origin, or pulled): then Changes starts from there. The local `main` never moves that start, so the task's commits on `main` that are not pushed stay in Changes; once pushed to origin and pulled back, they leave it.

To keep `origin/main` current, Reins fetches the base branch from origin when a session's Changes is first loaded, then at most every three minutes per checkout, in the background on the session's node. The fetch updates only `origin/main`, never the local branch; with no remote or no network it is skipped. The sidebar's change counts are measured the same way.

Each file header can collapse or expand the file's diff body with a spring animation while leaving the header available, and provides actions to open the file in the file browser, copy its path, or download its current version. The animation is skipped when reduced motion is preferred. Collapsing while scrolled inside a file returns the viewport to that file's header so the spring begins visibly. Choosing a file in the tree opens Changes at that file (from Chat too) and navigates there even when the file is not currently mounted; a collapsed target expands first. The link names the file (`#/session/<id>/changes?file=<path>`), so a reload shows it again. While you scroll, the tree highlights the file at the top of the review. Long reviews stay responsive because Changes mounts only visible files and a bounded surrounding window. Binary changes retain their header and actions while showing a no-text-diff placeholder. Rich Markdown, image, and PDF previews remain available from the file browser rather than the review surface.

## Unified and split diffs

A switch of two icons above the files, beside the branch names, chooses how every file's diff is shown: **Unified** or **Split** (a tooltip names each icon). **Unified** shows old and new lines in one column. **Split** shows the old file on the left and the new file on the right, each with its own line numbers. Context lines sit side by side. In a block of changes, removed and added lines pair up row by row, and the shorter side gets empty rows, so the two sides stay aligned. A file that was added or deleted has only one side, so split shows its lines in one column. Hunk separators and the controls that expand unchanged lines go across both columns. Long lines do not wrap: each side scrolls horizontally, and the other side scrolls with it. The two icons are ordinary buttons: Tab goes to each, and Enter or Space chooses it.

Inline comments, line selection, word-level highlights and context expansion work the same in both layouts. A comment on an old line is on the left side, and a comment on a new line is on the right side.

Reins keeps the choice as a setting on the server (`diff_style`), so it is the same after a reload and on each device. Each page reads it again when it connects or comes back to the foreground.

A phone-sized window (the phone layout, narrower than 768 px) has no space for two columns. There, Changes shows unified diffs and hides the switch, but your choice does not change: in a wider window, split diffs come back. On a wider screen, Changes follows your choice even when the sidebar and the Inspector leave its pane narrow.

Other diffs, for example the edit tool's diff in the chat, are always unified.

## Diff modes

The file tree includes a dropdown at the top for switching between two diff modes. The choice is the session's: other sessions keep showing branch changes, and it goes back to branch changes once nothing shows the session.

### Branch changes (default)

Shows **all changes** on the selected session's branch compared to the base branch (for a task without a branch of its own: since its first run started). This includes both committed and uncommitted work — the full picture of what the task has changed.

### Uncommitted changes

Shows **only uncommitted working-tree changes** — edits that haven't been committed yet. Useful when a task has accumulated many commits and you want to see just what's been modified since the last commit.

## Inline comments

Changes supports inline review comments on old or new lines. Select a line number or drag a same-side line range, then use Pierre's gutter add action to open the inline composer. The selected lines remain highlighted while composing, but the now-redundant gutter add action is hidden. An anchored line remains subtly highlighted whenever its comment thread is present. Comments appear directly below their anchored code with the author and creation time; the thread does not repeat old/new line coordinates already communicated by its placement. Use **Add comment** to continue an existing thread. An open composer can be canceled.

Saved comments are synchronized to the open code review for the selected session's exact project/task scope and return after page refresh. Each saved comment can be deleted from its inline thread before the review is submitted. Unsaved composer text remains browser-local, survives file collapse/expand and virtual scrolling that remounts a file, and is discarded when its review scope or reviewed content changes. Reins saves the selected side and start line plus each selected row's context/addition/deletion kind and text as the comment anchor. The comment is placed again when those rows still match at their original coordinates or have one unambiguous contiguous match elsewhere in the rendered diff; Pierre-specific side and line placement is derived at render time. Changed, missing, or ambiguous selections stay saved but are not guessed onto a line.

A floating **Submit review** action appears in the lower-right corner once the open review has at least one saved comment; no submission action is shown for an empty review. Submission compiles saved comments into one ordinary user message. Each thread includes its path and the exact Git-native per-file patch that was displayed when the comment was saved, indented without reconstructing its lines. This retains `diff --git`, mode, index, file-marker, and hunk headers as well as the original addition/deletion markers. Comments on the same selection form one thread, with later comments marked as replies. Reins sends it to the session selected at click time as an ordinary prompt, never a steer; if that session is busy, the prompt waits in its queue like any other message. Once the message and review deletion commit atomically, the consumed review disappears; saving another comment starts a new review. Progress and submission errors appear with the floating action.

Outdated-thread navigation, reanchoring, comment editing, and collaborative synchronization are not implemented yet.

Cross-side ranges are rejected. Files blocked by the large-file safeguard do not offer line comments because their line rows are not rendered.

## Hunk expansion

Each diff shows a few lines of context around changes by default. You can expand to see more of the surrounding file:

- **Above a hunk** — a button appears if there are hidden lines above the first visible line. Click to reveal more context upward.
- **Below a hunk** — a button at the bottom of the last hunk reveals more lines below.
- **Between hunks** — when two hunks are separated by hidden lines, controls show how many lines are hidden. If the gap is small (≤ 15 lines), one **Expand** control reveals them all upward from the following hunk. For larger gaps, separate controls reveal context downward from the preceding hunk or upward from the following hunk.

When expanding closes the gap between two adjacent hunks, they automatically merge into a single hunk. In the leading hidden region before the first hunk, activating the unmodified-lines link expands only toward that hunk rather than opening both ends of the region. The complete resulting file is fetched on demand (not included in the initial diff payload), while the reviewed Git patch reconstructs its previous version in the browser. New and deleted files already carry their complete one-sided content in the patch. Expanded lines are syntax-highlighted in the background, and upward expansion keeps your scroll position anchored on the original hunk content. If content changed since the patch was loaded, retrieval fails, or the file is binary or over 1 MiB, the existing partial diff remains in place.

## Large file safeguards

A single file with more than 10,000 changed lines (additions plus removals) keeps its file header and actions available, but its diff rows are not rendered. Reins shows the changed-line count and limit in place of the body. This prevents generated files or large data snapshots from monopolizing rendering and syntax-highlighting work; other files in the review remain available normally.

## Sync status

The diff header shows how the selected session's branch relates to the base branch and the remote: the task's branch, or, for a task without one and a scratch session, the branch the checkout has checked out.

Next to the **base branch name**:

- **N ahead** — the base branch has moved ahead since the task branched. A **Rebase** button appears to rebase the task branch onto the latest base branch.

Next to the **task branch name**:

- **N ahead** — commits on the task branch since it diverged from the base branch.
- **N unpushed** — commits that haven't been pushed to origin. A **Push** button appears to push them. The Push button also appears when the branch has never been pushed.
- **N behind origin** — someone else has pushed to this branch on the remote (rare in single-developer workflows).

Remote-aware numbers (unpushed, behind origin) are refreshed periodically in the background via `git fetch`. Local numbers update more frequently since they only read local refs.
