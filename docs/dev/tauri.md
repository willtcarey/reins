# Tauri Desktop Wrapper

`packages/tauri/` contains the Tauri v2 desktop wrapper for REINS. It is an optional entrypoint alongside the web app and is the repository's only native desktop shell.

## Architecture

The desktop app creates one native window titled `REINS` and loads the backend URL as an external webview URL. It does not package frontend assets, run the backend, or proxy API traffic.

```text
Tauri window -> http://localhost:3100/ (or REINS_BACKEND_URL)
```

Because the page origin is the backend origin, existing relative `/api` requests and `/ws` WebSocket connections continue to work.

## Backend URL resolution

The wrapper resolves the backend URL in this priority order:

1. Runtime `REINS_BACKEND_URL`
2. Build-time `REINS_BACKEND_URL` captured by Rust's `option_env!("REINS_BACKEND_URL")`
3. `http://localhost:3100`

An invalid URL fails at startup with an explicit `REINS_BACKEND_URL` error.

## Local development

Do not change the normal local startup flow:

```sh
bun run dev
```

Then launch Tauri separately:

```sh
bun run tauri
# or point at another backend
REINS_BACKEND_URL=http://dev-node:3100 bun run tauri
```

`bun run start` still builds frontend assets and starts the server and node; the desktop app remains a separate optional wrapper.

The native menu bar includes standard app/edit/window menus plus a View menu. View → Reload reloads the webview with Cmd+R on macOS and Ctrl+R on Windows/Linux. View → Toggle Developer Tools opens/closes the web inspector with Cmd+Option+I on macOS and Ctrl+Alt+I elsewhere.

Same-origin links stay inside the webview. External `http`/`https` navigations open in the system browser instead of replacing the REINS app view.

Downloads open a native save dialog instead of silently saving to the default downloads folder. Canceling the dialog cancels the download.

The Tauri window disables Tauri's native drag/drop handler so the loaded web app receives standard browser `DataTransfer.files` events when images are dropped onto the composer. This keeps chat image attachment drag/drop behavior consistent with the browser build. Normal file inputs use the system webview's native picker.

## Notifications

macOS's WKWebView in Tauri has neither the web `Notification` API nor Web Push, so the app shows Reins' notifications natively with `tauri-plugin-notification` ([notifications.md](notifications.md); user doc [features/notifications.md](../features/notifications.md)).

- **The contract:** the page detects the app (`window.__TAURI_INTERNALS__`), registers a `tauri` device, and calls `plugin:notification|notify` with `{ title, body?, extra: { url, tag } }` for each `notification` frame the server sends that device over the page's socket. It calls `is_permission_granted` and `request_permission` too (the plugin's init script calls the first at each load).
- **Idle time:** the app's own command `system_idle_seconds` gives the seconds since the last input in any app (CoreGraphics' `CGEventSourceSecondsSinceLastEventType`, combined session state, any event type; `null` off macOS). It needs no Accessibility or Input Monitoring permission. The page polls it for the `here` presence level, so the phone waits while the user is at the Mac ([notifications.md](notifications.md) *The in-use rule*). An app command is denied to a remote page unless a capability names it: `build.rs` declares it in the app manifest, which makes the `allow-system-idle-seconds` permission.
- **The capability:** the page is a remote URL, so no capability in `capabilities/` applies to it. `main.rs` adds one at startup (`notification_capability`: `CapabilityBuilder`, `app.add_capability`) for the `main` window, `remote` the backend URL's **origin** as resolved at startup (Tauri's URL pattern with any path, query and hash), `local: false`, and only `notification:allow-is-permission-granted`, `allow-request-permission`, `allow-notify` and the app's `allow-system-idle-seconds`. It is built from the resolved backend URL, not a pattern in the config, so a runtime `REINS_BACKEND_URL` gets the same and no other origin. Any other origin, and any other command (core or plugin), is refused.
- **Clicks:** the plugin reports a click on a notification on macOS (`tap`) to Rust handlers (`on_action`, which also makes the plugin track the notifications it shows). The handler unminimizes, shows and focuses the window, then dispatches `reins:notification-click` with `{ url, tag }` (from the notification's `extra`) on the page, which navigates without a reload (`followPage`) and clears the tag on the other devices.
- **Limits:** notifications arrive only while the app runs (hidden or minimized too), as they come over its socket; none after it quits. The plugin cannot remove a shown notification on macOS, so reading a session elsewhere leaves the app's notification in Notification Centre. In `tauri dev` the plugin sends as Terminal (`tauri::is_dev()`); a release build sends as `net.reins.app`, the bundle identifier, and macOS asks permission at its first notification.
- **Presence:** the wrapper's focus events (`WindowEvent::Focused`, above) dispatch `visibilitychange`; the page reads `document.hasFocus()` for the in-use rule, as the assignment to `document.visibilityState` there has no effect.

## Packaging

```sh
bun run tauri:build
```

To bake in a default backend URL for a package, set `REINS_BACKEND_URL` when building. A runtime environment variable still takes priority when launching the app.

```sh
REINS_BACKEND_URL=http://myhost:3100 bun run tauri:build
```

The Tauri config intentionally omits `beforeDevCommand`, `beforeBuildCommand`, and `frontendDist` so packaging does not imply bundled frontend files.

## Platform prerequisites

### macOS

- Xcode Command Line Tools
- Rust toolchain
- Bun dependencies installed with `bun install`

The macOS bundle currently allows arbitrary HTTP loads because the backend URL is runtime-configurable and often points at localhost, LAN, or Tailscale hosts. Release builds also enable Tauri's `devtools` feature so the View menu can expose Web Inspector.

The macOS CI workflow builds unsigned Tauri bundles and uploads the generated `.app` and `.dmg` artifacts. Signing and notarization are not configured.

### Windows (future)

- Rust MSVC toolchain
- Visual Studio Build Tools
- WebView2 Runtime

PowerShell runtime URL example:

```powershell
$env:REINS_BACKEND_URL = 'http://host:3100'
bun run tauri
```

## Distribution and security gaps

Before distributing the wrapper broadly:

- configure macOS code signing and notarization;
- narrow the permissive CSP and macOS ATS settings while retaining an explicit way to connect to approved HTTP development backends;
- disable release devtools unless they are deliberately required;
- add an updater and release-channel process if automatic desktop updates are desired;
- validate and package Windows/Linux targets in platform-specific CI before claiming support.
