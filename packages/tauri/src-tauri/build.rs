fn main() {
    println!("cargo:rerun-if-env-changed=REINS_BACKEND_URL");
    // Declaring the app's commands gives each an ACL permission (`allow-system-idle-seconds`), which the
    // remote backend page needs to call it (main.rs `notification_capability`).
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&["system_idle_seconds"])),
    )
    .expect("failed to run tauri-build");
}
