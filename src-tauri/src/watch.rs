//! Directory watching for live refresh.
//!
//! Each shown folder is watched (non-recursively); events are emitted as
//! `fs-changed` with the folder and the changed paths, and the frontend
//! debounces and refreshes whichever panes show it. Windows and split-view
//! panes each show a folder, so a few are watched at once: the most recently
//! asked for, up to `MAX_WATCHED`, which bounds FSEvents/notify use.

use notify::{RecursiveMode, Watcher};
use serde::Serialize;
use std::path::Path;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, State};

/// Folders watched at once: room for a few windows of four panes.
const MAX_WATCHED: usize = 12;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FsChangedEvent {
    /// The watched directory the events belong to.
    dir: String,
    /// Paths the filesystem reported as changed.
    paths: Vec<String>,
}

/// The live watchers, least recently asked for first; dropping one stops it.
#[derive(Default)]
pub struct WatchState {
    current: Mutex<Vec<(notify::RecommendedWatcher, String)>>,
}

#[tauri::command]
pub fn watch_dir(
    app: AppHandle,
    state: State<'_, WatchState>,
    path: String,
) -> Result<(), String> {
    let dir = Path::new(&path);
    if !dir.is_dir() {
        return Err(format!("Not a directory: {path}"));
    }

    // Already watching this directory: it just becomes the most recent.
    if let Ok(mut guard) = state.current.lock() {
        if let Some(i) = guard.iter().position(|(_, watched)| *watched == path) {
            let w = guard.remove(i);
            guard.push(w);
            return Ok(());
        }
    }

    let app2 = app.clone();
    let dir_string = path.clone();
    let mut watcher = notify::recommended_watcher(move |res: Result<notify::Event, notify::Error>| {
        if let Ok(event) = res {
            let paths: Vec<String> = event
                .paths
                .iter()
                .map(|p| p.to_string_lossy().to_string())
                .collect();
            if paths.is_empty() {
                return;
            }
            let _ = app2.emit(
                "fs-changed",
                FsChangedEvent {
                    dir: dir_string.clone(),
                    paths,
                },
            );
        }
    })
    .map_err(|e| e.to_string())?;

    watcher
        .watch(dir, RecursiveMode::NonRecursive)
        .map_err(|e| e.to_string())?;

    if let Ok(mut guard) = state.current.lock() {
        guard.push((watcher, path));
        let extra = guard.len().saturating_sub(MAX_WATCHED);
        guard.drain(..extra);
    }
    Ok(())
}

/// Stops watching (e.g. when the app is shutting down or the directory went
/// away).
#[tauri::command]
pub fn unwatch_dir(state: State<'_, WatchState>) {
    if let Ok(mut guard) = state.current.lock() {
        guard.clear();
    }
}
