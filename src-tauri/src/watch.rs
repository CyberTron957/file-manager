//! Directory watching for live refresh.
//!
//! One watcher tracks the directory currently being browsed. Events are
//! emitted as `fs-changed` with the changed paths; the frontend debounces
//! and refreshes. Keeping exactly one watcher (rather than one per tab or
//! per visible row) bounds FSEvents/notify resource use.

use notify::{RecursiveMode, Watcher};
use serde::Serialize;
use std::path::Path;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, State};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FsChangedEvent {
    /// The watched directory the events belong to.
    dir: String,
    /// Paths the filesystem reported as changed.
    paths: Vec<String>,
}

/// Holds the active watcher; dropping the watcher stops notifications.
#[derive(Default)]
pub struct WatchState {
    current: Mutex<Option<(notify::RecommendedWatcher, String)>>,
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

    // Already watching this directory — nothing to do.
    if let Ok(guard) = state.current.lock() {
        if let Some((_, watched)) = guard.as_ref() {
            if *watched == path {
                return Ok(());
            }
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
        *guard = Some((watcher, path));
    }
    Ok(())
}

/// Stops watching (e.g. when the app is shutting down or the directory went
/// away).
#[tauri::command]
pub fn unwatch_dir(state: State<'_, WatchState>) {
    if let Ok(mut guard) = state.current.lock() {
        *guard = None;
    }
}
