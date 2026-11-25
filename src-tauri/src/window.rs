//! Multi-window support + the shared file clipboard.
//!
//! Every window runs the same frontend; the starting directory travels in
//! the URL (`index.html?dir=…`). The file clipboard lives in Rust so a copy
//! in one window can be pasted in another — the JS store is only a cache
//! for the current window.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use tauri::window::{Effect, EffectState, EffectsBuilder};
use tauri::{AppHandle, LogicalPosition, TitleBarStyle, WebviewUrl, WebviewWindowBuilder};
use crate::winstate;
use tauri::command;

static WINDOW_SEQ: AtomicUsize = AtomicUsize::new(1);

/// Spawn a Files window at `dir` (home when None). Shared by the
/// `open_new_window` command and the macOS reopen/opened run events.
pub fn spawn_window(app: &AppHandle, dir: Option<&str>) -> Result<(), String> {
    let n = WINDOW_SEQ.fetch_add(1, Ordering::Relaxed);
    let url = match dir {
        Some(d) => WebviewUrl::App(format!("index.html?dir={}", urlencoding::encode(d)).into()),
        None => WebviewUrl::App("index.html".into()),
    };
    // Where the user left the last window (cascaded off any window already
    // there), else a default-sized one in the middle of the screen.
    let frame = winstate::initial_frame(app);
    let builder = WebviewWindowBuilder::new(app, format!("win-{n}"), url)
        .title("Files")
        .min_inner_size(700.0, 450.0)
        // No Web Inspector, even in debug builds: it put "Inspect Element"
        // in every right-click menu the app doesn't draw itself.
        .devtools(false)
        // Same chrome as the configured main window: the toolbar *is* the
        // title bar (traffic lights centred in it), and the window is a
        // native sidebar-material vibrancy surface that the transparent
        // webview's glass panes sit on. Vibrancy turns opaque by itself
        // under Reduce Transparency.
        .title_bar_style(TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(LogicalPosition::new(20.0, 24.0))
        .transparent(true)
        .effects(
            EffectsBuilder::new()
                .effect(Effect::Sidebar)
                .state(EffectState::FollowsWindowActiveState)
                .build(),
        );
    let builder = match frame {
        Some((f, _)) => builder.inner_size(f.w, f.h).position(f.x, f.y),
        None => builder.inner_size(1100.0, 700.0).center(),
    };
    let win = builder.build().map_err(|e| e.to_string())?;
    if matches!(frame, Some((_, true))) {
        let _ = win.maximize();
    }
    winstate::track(&win);
    Ok(())
}

#[command]
pub fn open_new_window(app: AppHandle, path: Option<String>) -> Result<(), String> {
    spawn_window(&app, path.as_deref())
}

// ── Shared clipboard ────────────────────────────────────────

#[derive(Clone, Serialize, Deserialize)]
pub struct ClipboardEntry {
    pub op: String,
    pub paths: Vec<String>,
}

#[derive(Default)]
pub struct SharedClipboard(pub Mutex<Option<ClipboardEntry>>);

#[command]
pub fn clipboard_set(
    state: tauri::State<'_, SharedClipboard>,
    entry: Option<ClipboardEntry>,
) -> Result<(), String> {
    *state.0.lock().map_err(|e| e.to_string())? = entry;
    Ok(())
}

#[command]
pub fn clipboard_get(
    state: tauri::State<'_, SharedClipboard>,
) -> Result<Option<ClipboardEntry>, String> {
    Ok(state.0.lock().map_err(|e| e.to_string())?.clone())
}

/// Home dir for windows spawned outside a frontend context (reopen events).
pub fn home_dir() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clipboard_roundtrip() {
        let clip = SharedClipboard::default();
        {
            let mut g = clip.0.lock().unwrap();
            *g = Some(ClipboardEntry { op: "copy".into(), paths: vec!["/a".into()] });
        }
        let g = clip.0.lock().unwrap();
        assert_eq!(g.as_ref().unwrap().paths, vec!["/a".to_string()]);
    }
}
