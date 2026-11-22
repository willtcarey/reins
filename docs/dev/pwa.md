# PWA Implementation

How the Progressive Web App support works. See [feature doc](../features/pwa.md) for the user-facing side.

## Files

All in `packages/frontend/`:

| File | Purpose |
|---|---|
| `manifest.json` | Web app manifest — name, icons, display mode, theme color |
| `sw.js` | Service worker — installability, and Web Push notifications |
| `icon-192.png` | 192×192 app icon (generated from `favicon.svg`) |
| `icon-512.png` | 512×512 app icon (generated from `favicon.svg`) |
| `index.html` | Links the manifest, sets `theme-color`, registers the SW |

## Manifest

Declares `"display": "standalone"` so the installed app hides browser chrome, and `"id": "/"`, `"start_url": "/"` and `"scope": "/"`: a stable identity for the installed app, which every page of the origin belongs to. iOS gives Web Push only to an app installed from the Home Screen with a standalone display ([notifications.md](notifications.md)). Theme and background colors are both `#18181b` (zinc-900) to match the app.

Icons are provided at 32, 192, and 512px. The 512px icon is also declared with `"purpose": "maskable"` for Android adaptive icons.

## Service worker

Intentionally **network-only**: it has no `fetch` handler, so all requests go straight to the server with no caching. It meets the PWA install criteria and handles Web Push: `push` shows the notification and `notificationclick` focuses or opens Reins at its session ([notifications.md](notifications.md) *The service worker*).

## Reload action

Standalone PWAs have no browser chrome, so no refresh button. iOS pull-to-refresh doesn't work because the app uses inner scroll containers (the document itself never scrolls). Instead, `app.ts` detects standalone mode via `matchMedia("(display-mode: standalone)")` and adds a **Reload** action to the far-right toolbar overflow menu. Full-screen pages that replace the workspace and its toolbar offer their own: the settings page shows **Reload** in its header. The action calls `location.reload()` and only appears when installed as a PWA.

## iOS top-edge blur

iOS 26.1 and later draw a blur over the top edge of a Home Screen web app (WebKit bugs 301994, 317153, 325807). The page cannot turn it off. WebKit removes it only when it hit-tests an opaque `fixed` or `sticky` element a few pixels inside the top edge. Our toolbars are translucent, so `index.html` has a `.ios-top-edge` element: `app.css` makes it an 8px opaque bar in the page colour, only in standalone mode on iOS. It must stay opaque and taller than 4px. Remove it when WebKit fixes the bug.

## iPad window controls

iPadOS 26+ draws its window controls (close, minimise, tile) over the top-left corner of a Home Screen app, and the page gets no safe-area inset for them. `app.css` sets `--window-controls-left` (64px) and `--window-controls-top` (44px) in standalone mode on an iPad (`min-device-width: 700px` with `-webkit-touch-callout`), and 0 elsewhere. Every 50px header that can sit at the left edge adds `--window-controls-left` to its left padding: the sidebar header, settings, project history, and, below `md`, the main toolbar and Inspector strip. The collapsed sidebar rail adds `--window-controls-top` above its icons, and the main toolbar beside it adds what the 40px rail does not cover. A new top-left header must do the same.

## Regenerating icons

If the favicon SVG changes, regenerate with:

```sh
cd packages/frontend
rsvg-convert -w 192 -h 192 favicon.svg -o icon-192.png
rsvg-convert -w 512 -h 512 favicon.svg -o icon-512.png
```
