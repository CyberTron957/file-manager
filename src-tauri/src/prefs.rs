//! Preferences that need the native side (Settings → Appearance).

use tauri::{AppHandle, Theme};

/// Light or dark for the whole app (windows, menus, the web views'
/// `prefers-color-scheme`), or "system" to follow macOS again.
#[tauri::command]
pub fn set_app_theme(app: AppHandle, theme: String) {
    app.set_theme(match theme.as_str() {
        "light" => Some(Theme::Light),
        "dark" => Some(Theme::Dark),
        _ => None,
    });
}
