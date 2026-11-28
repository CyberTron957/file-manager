//! Directory watching for live refresh.
//!
//! Each shown folder is watched (non-recursively); events are emitted as
//! `fs-changed` with the folder and the changed paths, and the frontend
//! debounces and refreshes whichever panes show it. Windows and split-view
//! panes each show a folder, so a few are watched at once: the most recently
//! asked for, up to `MAX_WATCHED`, which bounds FSEvents/notify use.
//!
//! The file system reports changes one file at a time, so copying or
//! unzipping thousands of files into a shown folder made thousands of events,
//! each delivered to every window. A `Batcher` sends the first change at once
//! and gathers the rest into at most one event per `BATCH`.

use notify::{RecursiveMode, Watcher};
use serde::Serialize;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

/// Folders watched at once: room for a few windows of four panes.
const MAX_WATCHED: usize = 12;
/// At most one event per folder this often while changes keep coming.
const BATCH: Duration = Duration::from_millis(100);
/// Paths sent per event; listeners mostly need to know the folder changed.
const MAX_PATHS: usize = 256;

/// Hands changed paths to `flush`: right away after a quiet spell, else
/// gathered until `BATCH` has passed since the last flush.
#[derive(Clone)]
struct Batcher {
    state: Arc<Mutex<Pending>>,
    flush: Arc<dyn Fn(Vec<String>) + Send + Sync>,
}

#[derive(Default)]
struct Pending {
    paths: Vec<String>,
    /// A flush is scheduled.
    waiting: bool,
    last: Option<Instant>,
}

impl Batcher {
    fn new(flush: impl Fn(Vec<String>) + Send + Sync + 'static) -> Self {
        Batcher { state: Arc::default(), flush: Arc::new(flush) }
    }

    fn add(&self, paths: Vec<String>) {
        let mut p = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let room = MAX_PATHS.saturating_sub(p.paths.len());
        p.paths.extend(paths.into_iter().take(room));
        if p.waiting {
            return;
        }
        let since = p.last.map(|t| t.elapsed()).unwrap_or(BATCH);
        if since >= BATCH {
            p.last = Some(Instant::now());
            let now = std::mem::take(&mut p.paths);
            drop(p);
            (self.flush)(now);
            return;
        }
        p.waiting = true;
        drop(p);
        let me = self.clone();
        std::thread::spawn(move || {
            std::thread::sleep(BATCH - since);
            let later = {
                let mut p = me.state.lock().unwrap_or_else(|e| e.into_inner());
                p.waiting = false;
                p.last = Some(Instant::now());
                std::mem::take(&mut p.paths)
            };
            if !later.is_empty() {
                (me.flush)(later);
            }
        });
    }
}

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
    let batch = Batcher::new(move |paths| {
        let _ = app2.emit("fs-changed", FsChangedEvent { dir: dir_string.clone(), paths });
    });
    let mut watcher = notify::recommended_watcher(move |res: Result<notify::Event, notify::Error>| {
        if let Ok(event) = res {
            let paths: Vec<String> = event
                .paths
                .iter()
                .map(|p| p.to_string_lossy().to_string())
                .collect();
            if !paths.is_empty() {
                batch.add(paths);
            }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn recorder() -> (Batcher, Arc<Mutex<Vec<Vec<String>>>>) {
        let got: Arc<Mutex<Vec<Vec<String>>>> = Arc::default();
        let g = got.clone();
        (Batcher::new(move |paths| g.lock().unwrap().push(paths)), got)
    }

    #[test]
    fn a_lone_change_goes_out_at_once() {
        let (b, got) = recorder();
        b.add(vec!["/d/a".into()]);
        assert_eq!(*got.lock().unwrap(), vec![vec!["/d/a".to_string()]]);
    }

    #[test]
    fn a_burst_becomes_a_few_events_with_nothing_lost_up_to_the_cap() {
        let (b, got) = recorder();
        for i in 0..5000 {
            b.add(vec![format!("/d/f{i}")]);
        }
        std::thread::sleep(BATCH * 3);
        let got = got.lock().unwrap();
        // The first at once, the rest in one more (a slow machine may need
        // another for what came in after the first batch went).
        assert!((2..=4).contains(&got.len()), "{} events", got.len());
        assert_eq!(got[0], ["/d/f0"]);
        assert_eq!(got[1][0], "/d/f1");
        assert!(got.iter().all(|g| g.len() <= MAX_PATHS));
    }

    #[test]
    fn changes_after_a_quiet_spell_go_out_at_once_again() {
        let (b, got) = recorder();
        b.add(vec!["/d/a".into()]);
        std::thread::sleep(BATCH + Duration::from_millis(30));
        b.add(vec!["/d/b".into()]);
        assert_eq!(got.lock().unwrap().len(), 2);
    }
}
