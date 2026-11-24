# File Browser

A file browser overlay for viewing the files of a directory on a node, and uploading files into it: usually the checkout of the session you are viewing, or the directory of a file an agent opened for you on any node (`reins.ui.openFile`, [scripting.md](scripting.md)). The header shows the directory's name; its tooltip gives the whole path and the node it is on (for example "/srv/scratch on Internal").

## How to Open

| Action | Result |
|---|---|
| `Cmd+P` / `Ctrl+P` | Opens fuzzy file search |
| Folder button in the toolbar | Opens the browser |
| Click file path in read/edit/write tool result | Opens file in the browser |
| 👁 button in diff file card header | Opens file in the browser |
| Folder button in an Inspector file tab | Opens that file in the browser, with the tab's lines and the Code/Preview tab you are on |
| An agent calls `reins.ui.openFile` | Opens that file, on whichever node it is, with any lines it names |
| Mobile: search icon in file browser header | Opens fuzzy file search |
| Mobile: hamburger in file browser header | Toggles tree sidebar |

Files named in messages open in the Inspector instead ([workspace-panes.md](workspace-panes.md) *File references in messages*).

## Closing

- `Escape` — closes the overlay
- Click backdrop (outside the overlay) — closes the overlay

Closing keeps what the browser had loaded: reopening it shows the tree and file as you left them (with its scroll position), without reading the file or every directory again. Opening a file reads it again, so the viewer shows the checkout as it is now. While a session working in the same checkout changes files (a write, edit or command finishes, or a turn ends), the open file, the expanded directories and the search's file list are read again too. Opening the browser for a session in another checkout starts it over.

## Uploading files

The **Upload** button in the browser's header (its tooltip names the folder) opens a file picker; you can select several files. You can also drop files on the browser. The files are written into the folder of the file you are viewing, or into the directory's root when no file is open, on its node. A file of the same name there is replaced. While the files upload, the header shows the progress. A message then says how many files were uploaded, or why the upload failed (for example, the node is offline). The tree shows the new files.

## Open in Inspector

**Open in Inspector** in the file viewer's header moves the file shown into a tab of the Inspector ([workspace-panes.md](workspace-panes.md) *The Inspector*), with any highlighted lines from the request that opened it and the Code/Preview tab you are on, and closes the overlay.

## Fuzzy File Search

The search palette indexes all non-ignored files in the project (`git ls-files` + untracked non-ignored files). As you type, files are fuzzy-matched and ranked by match quality. Matching characters are highlighted in blue.

Keyboard navigation:
- `↑` / `↓` — move selection
- `Enter` — open selected file in the browser
- `⌘Enter` / `Ctrl+Enter` — open selected file in the Inspector
- `Escape` — close search

Each result also has an Inspector button, for touch and mouse.

The search palette renders above the browser (palette layer > overlay layer), so you can switch files while the browser is open.

## Tree Sidebar

A directory tree panel on the left side of the browser, powered by lazy `readdir` (one level at a time). Shows the full directory structure including gitignored files that don't appear in fuzzy search.

- Click a directory to expand/collapse it
- Click a file to view it
- The currently viewed file is highlighted in the tree
- When opening a file (from search or tool result), the tree auto-expands to show the file's location

On mobile, the tree is hidden by default and slides out as a panel via the hamburger button.

## File Viewer

The browser shows the selected file in the **file viewer**, the same one an Inspector file tab shows ([workspace-panes.md](workspace-panes.md) *The Inspector*). Its header shows the file's path, **Open in Inspector** and a download button. The file is read-only, with:

- **Line numbers** in the left gutter
- **Syntax highlighting** via `@pierre/diffs`' standalone File renderer and the shared Pierre worker pool
- **Per-file-type line wrapping** (e.g. markdown wraps, code doesn't)
- **Large file safeguards** — files over 5,000 lines are truncated with a "Showing first N of M lines" message, and syntax highlighting is skipped above 200,000 characters
- **Binary detection** — binary files show a size message instead of content
- **Image preview** — `.png`, `.jpg`, `.gif`, `.svg`, `.webp` files render inline
- **PDF preview** — `.pdf` files render in an embedded viewer
- **Video preview** — `.mp4`, `.m4v`, `.mov`, `.webm`, `.ogv` and `.mkv` files play in a video player fitted to the pane. You can seek, also in Safari on an iPhone or iPad and in the macOS app: the server sends only the part of the file that the player asks for (HTTP Range), so a large video starts at once from any node.
- **Audio preview** — `.mp3`, `.m4a`, `.wav`, `.ogg`, `.oga`, `.opus`, `.flac` and `.aac` files play in an audio player under the file's name
- **Unplayable media** — when the browser cannot play a file (for example `.mkv`, or HEVC video in Firefox), the viewer says so and shows a Download link
- **Markdown preview** — markdown files have a code/preview toggle. Copying from the preview copies the formatting (headings, bold, lists, links, tables) without the dark theme, so a draft pastes into an email as normal text.
- **HTML preview** — `.html`, `.htm`, and `.xhtml` files have a Code/Preview toggle. Code remains the default tab. Preview renders in a sandboxed iframe; inline scripts can run, while forms and navigation are blocked.

### HTML Preview Limitations

HTML preview is intended for static inspection, not full site browsing:

- Inline scripts can run, but the preview does not get same-origin access to Reins.
- Relative assets (CSS, images, scripts, links) are not resolved against the project directory, so they may not load.
- External navigation is blocked by the iframe sandbox; use the Code tab to inspect links.
- External absolute assets may still load according to normal browser rules, with no referrer sent; external script files are blocked.

## Line Highlighting

Lines can be highlighted with a yellow left-edge indicator and background tint.

### From tool results

When opening the file browser from a **read** or **edit** tool result, the relevant line range is automatically highlighted and scrolled into view:

- **Read tool** — highlights the lines that were read (only when offset/limit was specified, not for full-file reads)
- **Edit tool** — highlights the line range affected by the edit (computed from the diff's new-side line numbers)

### Gutter selection

Click or drag on line numbers in the gutter to highlight a range:

- **Click a line number** — highlights that single line
- **Click and drag across line numbers** — highlights a contiguous range (works in both directions)
- **Click anywhere outside the highlighted range** (on content, not gutter) — clears the highlight

Gutter-initiated highlights do not scroll the viewport — only external highlights (from tool results) trigger auto-scroll.
