// Registers the app's own commands with Tauri's ACL so each one needs an explicit
// `allow-<command>` permission in a capability (see capabilities/main.json). Without the
// app manifest, every registered command would be callable from every window.
fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "offline_status",
            "cache_put",
            "cache_list",
            "queue_op",
            "sync_now",
            "print_html",
            "save_token",
            "load_token",
            "end_session",
        ]),
    ))
    .expect("failed to run tauri-build");
}
