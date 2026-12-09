# UI Design

CSS architecture, visual conventions, and design tokens for the frontend. For component structure and data flow, see [frontend-architecture.md](frontend-architecture.md).

## Tailwind CSS v4

The frontend uses Tailwind CSS v4 with the `@import "tailwindcss"` directive. `components/app.css` is the single global stylesheet: it imports `tokens.css` (the design tokens), `theme.css` (Tailwind's names for them) and the extension kit's `@reins/ui/kit.css` (in its `components` layer), and builds the classes of `packages/ui/src` too (`@source`). Components use Tailwind utility classes inline via template literals — there are no component-scoped stylesheets or shadow DOM.

## CSS custom properties

**Design tokens** (`--reins-…`, `components/tokens.css`) are the one place a value of Reins' look is set: named for their role, read by the app, the extension kit (`@reins/ui`) and extensions, so a theme changes them alone ([the plan](../plans/extension-design-tokens-and-ui-kit.md)). `components/theme.css` gives them Tailwind names with `@theme inline`, so a class compiles to the token (`text-muted` is `color: var(--reins-text-muted)`): `text-fg`, `text-secondary`, `text-muted`, `bg-surface-raised`, `bg-surface-hover`, `outline-focus-ring`, `text-tone-{attention,info,neutral}` and `bg-tone-…-surface`, `text-2xs`; and Tailwind's own `text-sm`, `rounded-md` and the default transition read their tokens, with the same values. Prefer these names in new code; the app's components still use the `zinc-*` palette below and move onto the tokens in slice 2. Add a token to `tokens.css` and its name to `theme.css`.

Other custom properties (layers, safe area) are on `:root` in `app.css`.

### Z-index layers

Overlapping UI elements use a shared z-index system rather than magic numbers. Components reference these via Tailwind's arbitrary value syntax: `z-[var(--layer-overlay)]`.

```css
--layer-content: 10;   /* sticky headers, in-page floating elements */
--layer-sidebar: 40;   /* mobile sidebar backdrop */
--layer-overlay: 50;   /* modal overlays (file browser, delete dialog, popovers) */
--layer-palette: 60;   /* command palettes (the Launcher, file search) */
--layer-toast: 70;     /* toast notifications — always on top */
```

```
  toast      ─── 70  (always visible, e.g. copy confirmations)
  palette    ─── 60  (the Launcher, file search)
  overlay    ─── 50  (file browser, delete dialog, popovers)
  sidebar    ─── 40  (mobile sidebar backdrop)
  content    ─── 10  (sticky diff card headers, etc.)
```

A modal `<dialog>` (`<app-dialog>`, the modal container) is in the browser's top layer, above every z-index, and makes the rest of the page inert. So the app's own overlays (the Launcher, file search, the file browser, the image viewer) are modal `<dialog>`s too (`ui/top-layer.ts`, `TopLayerController`), shown with `showModal()` when they open, which puts them above whatever modal was shown before; their z-index orders them only among elements outside the top layer. Popovers inside a dialog (the composer's suggestions, `popover-menu`) are its descendants and stay usable.

The key design constraint is that **palettes render above overlays**. This lets the user open the file search palette (`Cmd+P`, palette layer) on top of the file browser (overlay layer) to switch files without closing the browser.

When adding new overlapping UI, pick the appropriate layer variable. If a new layer is genuinely needed, add it to `app.css` with a comment and update this table.

### Safe area / keyboard handling

```css
--input-bottom: calc(0.75rem + env(safe-area-inset-bottom));
```

Used by the chat input for bottom padding that respects device safe areas (notch, home indicator). When the virtual keyboard opens, `app.ts` adds a `.keyboard-open` class to `:root`, which collapses the safe-area inset to a plain `0.75rem` — preventing a gap between the keyboard and the input.

## Color palette

The app uses a dark theme built on Tailwind's `zinc` scale. There are no light/dark mode toggles — it's dark-only.

Common patterns:
- **Backgrounds**: `bg-zinc-900` (main), `bg-zinc-800` (cards, headers), `bg-zinc-950` (code blocks)
- **Text**: `text-zinc-200` (primary), `text-zinc-400` (secondary/muted), `text-zinc-500`/`text-zinc-600` (subtle)
- **Borders**: `border-zinc-700` (standard), `border-zinc-600` (emphasized)
- **Hover states**: one step lighter (e.g. `bg-zinc-800` → `hover:bg-zinc-750`)

## Diff line colors

Diff additions and removals use translucent backgrounds so syntax highlighting shows through:

```css
.diff-add    { @apply bg-green-900/30 text-zinc-200; }
.diff-remove { @apply bg-red-900/30 text-zinc-200; }
```

## Syntax highlighting

Two highlighting systems coexist:

All syntax highlighting uses **Shiki** via a shared Web Worker (`highlight-worker.ts`). Diff hunks use `HighlightController` (see [reactive-controllers.md](reactive-controllers.md)), and markdown code blocks use `shared-highlighter.ts`. Shiki produces pre-styled HTML spans with inline styles — no external CSS classes needed.

> **Dead code**: `app.css` still contains ~80 lines of `.hljs-*` token color rules from a previous highlight.js integration. These are unused — tracked in [tech-debt.md](../tech-debt.md) for removal.

## Markdown prose

The `.prose` class in `app.css` provides dark-themed overrides for rendered markdown (chat messages, markdown previews). Covers headings, code blocks, links, tables, lists, blockquotes, and horizontal rules — all styled against the zinc dark background.

## Left-truncated paths

To keep the end of a path visible (the file name) and cut its start, give the truncating element `[direction:rtl]` and wrap the text in `<bdi>`, which keeps it ordered left to right while the ellipsis goes on the left. Do not add `unicode-bidi: plaintext` to the truncating element: it takes the direction from the text again and the ellipsis moves back to the right. The file viewer's header (`file-viewer`) truncates the directory this way and shows the file name in full beside it.

## Tooltips

A control's tooltip is the app's tooltip (`ui/tooltip.ts`), not a `title` attribute: a small `zinc-700` label, fixed-positioned (`ui/position.ts`) so an ancestor's overflow does not clip it. A component owns one `TooltipController` (placement, `pinOnClick`, extra classes), marks each control with `tooltip(controller, text)` and renders `controller.render()` once. It shows while the mouse is on the control or the control has the focus, and goes on a click; with `pinOnClick` a click keeps it open until the next click, a press elsewhere or a scroll (the branch indicator, whose full name a phone can only read that way). `nav-icon`, `branch-indicator` and the Changes diff layout switch use it. A tooltip does not name a control for assistive technology: give an icon button its `aria-label` too.

## Scrollbar styling

Custom WebKit scrollbar styles: 8px wide, transparent track, `zinc-700` thumb with `zinc-600` on hover. Rounded with `rounded-full`.

## Responsive patterns

- **Mobile sidebar**: hidden by default, slides in as a fixed overlay at `--layer-sidebar` / `--layer-overlay` z-indices. Backdrop at `--layer-sidebar`.
- **File browser**: full-screen (`100vw × 100dvh`, no rounded corners) on mobile, centered `90vw × 90vh` with rounded corners on desktop (`sm:` breakpoint).
- **Inspector** (the diff file tree and open files): the resizable right-hand pane on wide screens; on narrow viewports a swipe page after Changes, each tab a page of its own ([mobile-navigation.md](../features/mobile-navigation.md)).
- **Chat composer**: uses JavaScript textarea autosizing capped at 200px so prompt controls stay stable across browsers.
