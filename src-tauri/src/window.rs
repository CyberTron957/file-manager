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
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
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
    WebviewWindowBuilder::new(app, format!("win-{n}"), url)
        .title("Files")
        .inner_size(1100.0, 700.0)
        .min_inner_size(700.0, 450.0)
        .center()
        .build()
        .map(|_| ())
        .map_err(|e| e.to_string())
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
