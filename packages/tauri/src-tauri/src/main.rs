// Prevents an additional console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::HashMap;
use std::process::Command;

use tauri::{
    ipc::CapabilityBuilder,
    menu::{AboutMetadata, Menu, MenuItemBuilder, PredefinedMenuItem, Submenu},
    webview::DownloadEvent,
    AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder, Wry, WindowEvent,
};
use tauri_plugin_notification::NotificationExt;

const DEFAULT_BACKEND_URL: &str = "http://localhost:3100";
const MENU_RELOAD: &str = "reload";
const MENU_TOGGLE_DEVTOOLS: &str = "toggle_devtools";

fn env_backend_url() -> Option<String> {
    std::env::var("REINS_BACKEND_URL")
        .ok()
        .filter(|value| !value.trim().is_empty())
}

fn build_time_backend_url() -> Option<String> {
    option_env!("REINS_BACKEND_URL")
        .filter(|value| !value.trim().is_empty())
        .map(String::from)
}

fn backend_url() -> String {
    env_backend_url()
        .or_else(build_time_backend_url)
        .unwrap_or_else(|| DEFAULT_BACKEND_URL.to_string())
}

fn open_external_url(url: &str) {
    #[cfg(target_os = "macos")]
    let result = Command::new("open").arg(url).spawn();

    #[cfg(target_os = "windows")]
    let result = Command::new("cmd").args(["/C", "start", "", url]).spawn();

    #[cfg(all(unix, not(target_os = "macos")))]
    let result = Command::new("xdg-open").arg(url).spawn();

    if let Err(error) = result {
        eprintln!("failed to open external URL `{url}`: {error}");
    }
}

#[cfg(target_os = "macos")]
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventSourceSecondsSinceLastEventType(state: i32, event_type: u32) -> f64;
}

/// Seconds since the last key, mouse or trackpad input in any app: the page counts the computer in use
/// (`present`) while it is short, so a notification goes to this computer rather than the phone
/// (docs/dev/notifications.md *The in-use rule*). None where the system does not tell.
#[tauri::command]
fn system_idle_seconds() -> Option<f64> {
    #[cfg(target_os = "macos")]
    {
        const COMBINED_SESSION_STATE: i32 = 0;
        const ANY_INPUT_EVENT: u32 = u32::MAX;
        Some(unsafe { CGEventSourceSecondsSinceLastEventType(COMBINED_SESSION_STATE, ANY_INPUT_EVENT) })
    }
    #[cfg(not(target_os = "macos"))]
    None
}

/// The backend's page may call the notification plugin's commands and `system_idle_seconds`, and no other IPC:
/// the page is remote, so a capability for its origin only, built from the backend URL at startup
/// (docs/dev/tauri.md *Notifications*).
fn notification_capability(backend_origin: &str) -> CapabilityBuilder {
    CapabilityBuilder::new("backend-notifications")
        .remote(backend_origin.to_string())
        .local(false)
        .window("main")
        .permission("notification:allow-is-permission-granted")
        .permission("notification:allow-request-permission")
        .permission("notification:allow-notify")
        .permission("allow-system-idle-seconds")
}

/// A click on a notification: bring the window forward and have the page open the notification's URL
/// (`extra.url`, `/#/session/<id>`), which it does without a reload, and clear its tag (`extra.tag`) on the
/// other devices, as it was seen (`reins:notification-click`).
fn open_notification(app: &AppHandle<Wry>, extra: &HashMap<String, serde_json::Value>) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    let detail = serde_json::json!({
        "url": extra.get("url").and_then(|url| url.as_str()),
        "tag": extra.get("tag").and_then(|tag| tag.as_str()),
    });
    let _ = window.eval(&format!(
        "window.dispatchEvent(new CustomEvent('reins:notification-click', {{ detail: {detail} }}));"
    ));
}

fn app_menu(app: &AppHandle<Wry>) -> tauri::Result<Menu<Wry>> {
    let about_metadata = AboutMetadata {
        name: Some("REINS".to_string()),
        version: Some(app.package_info().version.to_string()),
        ..Default::default()
    };

    Menu::with_items(
        app,
        &[
            #[cfg(target_os = "macos")]
            &Submenu::with_items(
                app,
                "REINS",
                true,
                &[
                    &PredefinedMenuItem::about(app, None, Some(about_metadata))?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::services(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::hide(app, None)?,
                    &PredefinedMenuItem::hide_others(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::quit(app, None)?,
                ],
            )?,
            #[cfg(not(target_os = "macos"))]
            &Submenu::with_items(
                app,
                "File",
                true,
                &[
                    &PredefinedMenuItem::close_window(app, None)?,
                    &PredefinedMenuItem::quit(app, None)?,
                ],
            )?,
            &Submenu::with_items(
                app,
                "Edit",
                true,
                &[
                    &PredefinedMenuItem::undo(app, None)?,
                    &PredefinedMenuItem::redo(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::cut(app, None)?,
                    &PredefinedMenuItem::copy(app, None)?,
                    &PredefinedMenuItem::paste(app, None)?,
                    &PredefinedMenuItem::select_all(app, None)?,
                ],
            )?,
            &Submenu::with_items(
                app,
                "View",
                true,
                &[
                    &MenuItemBuilder::with_id(MENU_RELOAD, "Reload")
                        .accelerator("CmdOrCtrl+R")
                        .build(app)?,
                    &MenuItemBuilder::with_id(MENU_TOGGLE_DEVTOOLS, "Toggle Developer Tools")
                        .accelerator("CmdOrCtrl+Alt+I")
                        .build(app)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::fullscreen(app, None)?,
                ],
            )?,
            &Submenu::with_items(
                app,
                "Window",
                true,
                &[
                    &PredefinedMenuItem::minimize(app, None)?,
                    &PredefinedMenuItem::maximize(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::close_window(app, None)?,
                ],
            )?,
            &Submenu::with_items(
                app,
                "Help",
                true,
                &[
                    #[cfg(not(target_os = "macos"))]
                    &PredefinedMenuItem::about(app, None, Some(about_metadata))?,
                ],
            )?,
        ],
    )
}

fn main() {
    let backend_url = backend_url();

    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![system_idle_seconds])
        .setup(move |app| {
            app.set_menu(app_menu(app.handle())?)?;

            let backend_url: Url = backend_url.parse().unwrap_or_else(|error| {
                panic!("invalid REINS_BACKEND_URL `{backend_url}`: {error}")
            });
            let backend_origin = backend_url.origin().ascii_serialization();
            app.add_capability(notification_capability(&backend_origin))?;

            let handle = app.handle().clone();
            app.notification().on_action(move |performed| {
                if performed.action_id() != "tap" {
                    return;
                }
                let none = HashMap::new();
                let extra = performed
                    .notification()
                    .map(|notification| notification.extra())
                    .unwrap_or(&none);
                open_notification(&handle, extra);
            })?;
            let url = WebviewUrl::External(backend_url);

            WebviewWindowBuilder::new(app, "main", url)
                .title("REINS")
                .inner_size(1200.0, 800.0)
                .min_inner_size(800.0, 600.0)
                // Let the web app receive standard DataTransfer.files drops so
                // chat attachments work the same in Tauri as they do in a browser.
                .disable_drag_drop_handler()
                .on_navigation(move |url| {
                    if url.origin().ascii_serialization() == backend_origin {
                        return true;
                    }

                    if matches!(url.scheme(), "http" | "https") {
                        open_external_url(url.as_str());
                        return false;
                    }

                    true
                })
                .on_download(|_, event| match event {
                    DownloadEvent::Requested { destination, .. } => {
                        let mut dialog = rfd::FileDialog::new();

                        if let Some(directory) = destination.parent() {
                            dialog = dialog.set_directory(directory);
                        }

                        if let Some(file_name) = destination.file_name() {
                            dialog = dialog.set_file_name(file_name.to_string_lossy());
                        }

                        if let Some(path) = dialog.save_file() {
                            *destination = path;
                            true
                        } else {
                            false
                        }
                    }
                    DownloadEvent::Finished { .. } => true,
                    _ => true,
                })
                .initialization_script(
                    r#"document.addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'r') {
    event.preventDefault();
    window.location.reload();
  }
});"#,
                )
                .build()?;

            // Dispatch a standard visibilitychange event on document whenever
            // the Tauri window gains or loses focus. This supplements the Page
            // Visibility API which doesn't fire reliably on all webview backends.
            let webview_window = app.get_webview_window("main").unwrap();
            // The handler owns a clone: on_window_event borrows the window it is registered on.
            let handler_window = webview_window.clone();
            webview_window.on_window_event(move |event| {
                if let WindowEvent::Focused(focused) = event {
                    let state = if *focused { "visible" } else { "hidden" };
                    let _ = handler_window.eval(&format!(
                        r#"document.visibilityState = "{state}";
                         document.dispatchEvent(new Event("visibilitychange"));"#,
                    ));
                }
            });

            Ok(())
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_RELOAD => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.reload();
                }
            }
            MENU_TOGGLE_DEVTOOLS => {
                if let Some(window) = app.get_webview_window("main") {
                    if window.is_devtools_open() {
                        window.close_devtools();
                    } else {
                        window.open_devtools();
                    }
                }
            }
            _ => {}
        })
        .run(tauri::generate_context!())
        .expect("error while running Tauri application");
}
