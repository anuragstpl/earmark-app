// Every command is implemented natively (Kotlin on Android, Swift on iOS). Tauri routes a
// plugin command that Rust does not handle straight to the native plugin, so listing the
// names here is enough: it generates the `allow-*` permissions for them.
const COMMANDS: &[&str] = &[
    "show_banner",
    "hide_banner",
    "get_layout",
    "set_system_bars",
    "keep_awake",
    "request_review",
    "device_info",
    "share_files",
    "open_settings",
    "register_listener",
    "remove_listener",
    "check_permissions",
    "request_permissions",
    "rec_start",
    "rec_pause",
    "rec_resume",
    "rec_bookmark",
    "rec_label",
    "rec_stop",
    "rec_status",
    "trim",
    // EXTRA
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .ios_path("ios")
        .build();
}
