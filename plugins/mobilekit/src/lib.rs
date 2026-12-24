//! Native helpers shared by the app's screens (Kotlin on Android, Swift on iOS).
//!
//! Commands (call from JS with `invoke('plugin:mobilekit|<name>', args)`):
//! - `show_banner { adUnitId, background }` / `hide_banner`: AdMob anchored adaptive banner pinned to the bottom
//! - `get_layout` -> `{ top, bottom, banner }` in CSS px; the same object is also sent as the `layout` event
//! - `set_system_bars { dark }`: light or dark status/navigation bar icons
//! - `keep_awake { on }`, `device_info` -> `{ sdk, model }`, `request_review`
//! - `share_files { paths, uris, mime, title }`: system share sheet
//! - `open_settings`: the app's page in the phone's settings
//!
//! On desktop the commands are not available; the frontend only calls them on mobile.

use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

mod error;
pub use error::{Error, Result};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_mobilekit);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("mobilekit")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            _api.register_android_plugin("com.anuragstpl.mobilekit", "MobileKitPlugin")?;
            #[cfg(target_os = "ios")]
            _api.register_ios_plugin(init_plugin_mobilekit)?;
            Ok(())
        })
        .build()
}
