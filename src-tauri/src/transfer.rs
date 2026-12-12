//! Job-based file transfer engine.
//!
//! `transfer_items` used to be one opaque blocking call: no progress, no
//! cancellation, and collisions were silently renamed. This module runs each
//! batch as a job on its own thread that reports progress over events, blocks
//! on a channel when it hits a name conflict, and can be paused or cancelled.
//! Completed jobs are recorded in the undo journal.

use crate::journal::{Journal, UndoableOp};
use crate::models::TransferError;
use crate::util::{is_within, unique_dest};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

const COPY_BUF: usize = 256 * 1024;
/// Progress events are emitted at most this often while a job runs, so
/// copying many small files can't flood IPC.
const PROGRESS_EMIT_MS: u128 = 80;

// ── Wire types ─────────────────────────────────────────────

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressEvent {
    pub job_id: String,
    /// scanning | running | paused | conflict | done | cancelled | failed
    pub phase: String,
    pub label: String,
    pub copy: bool,
    pub dest_dir: String,
    pub total_items: u64,
    pub total_bytes: u64,
    pub done_items: u64,
    pub done_bytes: u64,
    pub current: String,
    /// Bytes/sec over the job's elapsed run time.
    pub bytes_per_sec: u64,
    pub moved_count: u64,
    pub failed_count: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictEvent {
    pub job_id: String,
    pub src: String,
    pub dst: String,
    pub src_size: u64,
    pub dst_size: u64,
    pub src_modified: u64,
    pub dst_modified: u64,
    /// Both sides are directories — "Replace" merges rather than swaps.
    pub both_dirs: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishedEvent {
    pub job_id: String,
    /// done | cancelled | failed
    pub outcome: String,
    pub copy: bool,
    pub dest_dir: String,
    pub moved: Vec<String>,
    pub failed: Vec<TransferError>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConflictAction {
    Replace,
    Skip,
    KeepBoth,
}

// ── Job state ──────────────────────────────────────────────

/// Shared control surface for one job. The worker thread owns the walk; the
/// UI reaches in through these flags/channels.
pub(crate) struct Shared {
    pub(crate) cancel: AtomicBool,
    /// true while the job is paused; workers block on `pause_cv`.
    pub(crate) paused: Mutex<bool>,
    pub(crate) pause_cv: Condvar,
    /// Set while the worker is blocked waiting for a conflict answer.
    pub(crate) conflict_tx: Mutex<Option<Sender<ConflictAction>>>,
    /// Sticky answer from "apply to all conflicts".
    pub(crate) remembered: Mutex<Option<ConflictAction>>,
}

impl Shared {
    pub(crate) fn is_cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }

    /// Blocks while paused; returns false if the job was cancelled meanwhile.
    /// The timeout guards against a missed notify.
    pub(crate) fn wait_if_paused(&self) -> bool {
        let mut paused = self.paused.lock().unwrap_or_else(|e| e.into_inner());
        while *paused && !self.is_cancelled() {
            paused = self
                .pause_cv
                .wait_timeout(paused, Duration::from_millis(150))
                .map(|(g, _)| g)
                .unwrap_or_else(|e| e.into_inner().0);
        }
        !self.is_cancelled()
    }
}

#[derive(Default)]
pub struct TransferManager {
    jobs: Mutex<HashMap<String, Arc<Shared>>>,
    next_id: Mutex<u64>,
}

impl TransferManager {
    fn shared(&self, job_id: &str) -> Option<Arc<Shared>> {
        self.jobs.lock().ok()?.get(job_id).cloned()
    }
}

// ── Progress reporting ─────────────────────────────────────

pub(crate) struct Reporter<'a> {
    pub(crate) app: &'a AppHandle,
    pub(crate) job_id: String,
    pub(crate) label: String,
    pub(crate) copy: bool,
    pub(crate) dest_dir: String,
    pub(crate) total_items: u64,
    pub(crate) total_bytes: u64,
    pub(crate) done_items: u64,
    pub(crate) done_bytes: u64,
    pub(crate) moved: Vec<String>,
    pub(crate) failed: Vec<TransferError>,
    pub(crate) started: Instant,
    pub(crate) last_emit: Instant,
}

impl<'a> Reporter<'a> {
    pub(crate) fn emit(&mut self, phase: &str, current: &str, force: bool) {
        if !force && self.last_emit.elapsed().as_millis() < PROGRESS_EMIT_MS {
            return;
        }
        self.last_emit = Instant::now();
        self.emit_force(phase, current);
    }

    pub(crate) fn emit_force(&self, phase: &str, current: &str) {
        let secs = self.started.elapsed().as_secs_f64();
        let _ = self.app.emit(
            "transfer-progress",
            ProgressEvent {
                job_id: self.job_id.clone(),
                phase: phase.to_string(),
                label: self.label.clone(),
                copy: self.copy,
                dest_dir: self.dest_dir.clone(),
                total_items: self.total_items,
                total_bytes: self.total_bytes,
                done_items: self.done_items,
                done_bytes: self.done_bytes,
                current: current.to_string(),
                bytes_per_sec: if secs > 0.2 { (self.done_bytes as f64 / secs) as u64 } else { 0 },
                moved_count: self.moved.len() as u64,
                failed_count: self.failed.len() as u64,
            },
        );
    }
}

// ── The worker ─────────────────────────────────────────────

#[derive(Clone, Copy, Default, Debug, PartialEq)]
struct Totals {
    items: u64,
    bytes: u64,
    deferred: bool,
}

/// Count a folder move as one operation when rename should suffice. If it
/// turns into a merge or a cross-device copy, expand it before transferring.
fn scan_sources(sources: &[PathBuf], move_to: Option<&Path>, shared: &Shared) -> Option<Vec<Totals>> {
    use std::os::unix::fs::MetadataExt;
    let device = move_to.and_then(|d| fs::metadata(d).ok()).map(|m| m.dev());
    let mut totals = vec![Totals::default(); sources.len()];
    let mut roots = Vec::new();
    let mut indices = Vec::new();
    for (index, path) in sources.iter().enumerate() {
        if !shared.wait_if_paused() {
            return None;
        }
        let Ok(meta) = fs::symlink_metadata(path) else { continue };
        let count = &mut totals[index];
        count.items = 1;
        if !meta.is_dir() {
            count.bytes = meta.len();
        } else if device == Some(meta.dev()) {
            count.deferred = true;
        } else {
            roots.push(path.clone());
            indices.push(index);
        }
    }
    if roots.is_empty() {
        return Some(totals);
    }
    // Bulk metadata reads, no per-file path allocations or UI events.
    let parts = crate::bulkdir::walk(
        &roots,
        &shared.cancel,
        || vec![(0u64, 0u64); roots.len()],
        |counts, root, _, entry| {
            counts[root].0 += 1;
            counts[root].1 += entry.size;
            true
        },
    )?;
    for part in parts {
        for (&index, (items, bytes)) in indices.iter().zip(part) {
            totals[index].items += items;
            totals[index].bytes += bytes;
        }
    }
    Some(totals)
}

/// Copy one file, honouring pause/cancel and feeding progress.
fn copy_file_progress(
    src: &Path,
    dst: &Path,
    shared: &Shared,
    rep: &mut Reporter,
) -> Result<(), String> {
    copy_file(src, dst, shared, true, |n| {
        rep.done_bytes += n;
        rep.emit("running", &src.to_string_lossy(), false);
    })?;
    rep.done_items += 1;
    Ok(())
}

/// Copy `src` to a new file at `dst` with its dates, tags and permissions,
/// as Finder's copy does. On one APFS volume (and `allow_clone`) that's a
/// clone: instant, and no extra space until either copy changes. Otherwise
/// the data goes across in chunks, checking for pause/cancel between them;
/// a cancelled copy leaves no partial file. `on_bytes` hears each chunk.
fn copy_file(
    src: &Path,
    dst: &Path,
    shared: &Shared,
    allow_clone: bool,
    mut on_bytes: impl FnMut(u64),
) -> Result<(), String> {
    let mut r = fs::File::open(src).map_err(|e| e.to_string())?;
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    if shared.is_cancelled() || !shared.wait_if_paused() {
        return Err("cancelled".into());
    }
    #[cfg(target_os = "macos")]
    if allow_clone && clone_file(src, dst) {
        on_bytes(r.metadata().map(|m| m.len()).unwrap_or(0));
        return Ok(());
    }
    #[cfg(not(target_os = "macos"))]
    let _ = allow_clone;

    let mut w = fs::File::create(dst).map_err(|e| e.to_string())?;
    // Carry permissions; a plain File::create would land on umask defaults.
    if let Ok(meta) = r.metadata() {
        let _ = w.set_permissions(meta.permissions());
    }
    let mut buf = vec![0u8; COPY_BUF];
    loop {
        if shared.is_cancelled() || !shared.wait_if_paused() {
            drop(w);
            let _ = fs::remove_file(dst); // don't leave a partial file behind
            return Err("cancelled".into());
        }
        let n = r.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        w.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        on_bytes(n as u64);
    }
    // What a clone would have carried: dates, tags and the rest of the
    // extended attributes, permissions and flags. Last, so writing the data
    // doesn't move the modified date on again.
    #[cfg(target_os = "macos")]
    {
        use std::os::fd::AsRawFd;
        unsafe { libc::fcopyfile(r.as_raw_fd(), w.as_raw_fd(), std::ptr::null_mut(), libc::COPYFILE_METADATA) };
    }
    Ok(())
}

/// A copy-on-write clone of `src` at `dst` (APFS). False when the volume
/// can't (another volume, not APFS) or `dst` already exists.
#[cfg(target_os = "macos")]
fn clone_file(src: &Path, dst: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let (Ok(s), Ok(d)) = (
        std::ffi::CString::new(src.as_os_str().as_bytes()),
        std::ffi::CString::new(dst.as_os_str().as_bytes()),
    ) else {
        return false;
    };
    unsafe { libc::clonefile(s.as_ptr(), d.as_ptr(), 0) == 0 }
}

enum Outcome {
    Continue,
    Cancelled,
}

/// Ask the UI what to do about a name collision, honouring a remembered
/// "apply to all" answer and job cancellation while blocked.
fn resolve_conflict(
    app: &AppHandle,
    job_id: &str,
    shared: &Shared,
    src: &Path,
    dst: &Path,
) -> Option<ConflictAction> {
    let meta_of = |p: &Path| -> (u64, u64, bool) {
        let m = fs::metadata(p).ok();
        (
            m.as_ref().map(|m| m.len()).unwrap_or(0),
            m.as_ref()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0),
            m.map(|m| m.is_dir()).unwrap_or(false),
        )
    };
    ask_conflict(
        app,
        job_id,
        shared,
        &src.to_string_lossy(),
        &dst.to_string_lossy(),
        meta_of(src),
        meta_of(dst),
    )
}

/// Asks the user what to do about `dst` already existing, given each side's
/// (size, modified, is folder), and waits for the answer. Servers use this
/// directly with what they report.
pub(crate) fn ask_conflict(
    app: &AppHandle,
    job_id: &str,
    shared: &Shared,
    src: &str,
    dst: &str,
    (src_size, src_modified, src_dir): (u64, u64, bool),
    (dst_size, dst_modified, dst_dir): (u64, u64, bool),
) -> Option<ConflictAction> {
    if let Ok(r) = shared.remembered.lock() {
        if let Some(action) = *r {
            return Some(action);
        }
    }

    let _ = app.emit(
        "transfer-conflict",
        ConflictEvent {
            job_id: job_id.to_string(),
            src: src.to_string(),
            dst: dst.to_string(),
            src_size,
            dst_size,
            src_modified,
            dst_modified,
            both_dirs: src_dir && dst_dir,
        },
    );

    let (tx, rx) = channel();
    if let Ok(mut slot) = shared.conflict_tx.lock() {
        *slot = Some(tx);
    } else {
        return None;
    }

    // recv_timeout so cancel still lands while the dialog is up.
    let answer = loop {
        match rx.recv_timeout(Duration::from_millis(150)) {
            Ok(a) => break Some(a),
            Err(RecvTimeoutError::Timeout) => {
                if shared.is_cancelled() {
                    break None;
                }
            }
            Err(RecvTimeoutError::Disconnected) => break None,
        }
    };
    if let Ok(mut slot) = shared.conflict_tx.lock() {
        *slot = None;
    }
    answer
}

/// Copy or move a tree, recursing into directories. Conflicts inside a
/// merged directory are answered per item (or by the remembered action).
fn transfer_tree(
    app: &AppHandle,
    job_id: &str,
    shared: &Shared,
    src: &Path,
    dst: &Path,
    copy: bool,
    rep: &mut Reporter,
) -> Outcome {
    if shared.is_cancelled() || !shared.wait_if_paused() {
        return Outcome::Cancelled;
    }

    if dst.exists() {
        match resolve_conflict(app, job_id, shared, src, dst) {
            Some(ConflictAction::Skip) => {
                // Count the skipped subtree as done so the bar still finishes.
                let (items, bytes) = tree_totals(src);
                rep.done_items += items;
                rep.done_bytes += bytes;
                rep.emit("running", &src.to_string_lossy(), false);
                return Outcome::Continue;
            }
            Some(ConflictAction::KeepBoth) => {
                let fresh = unique_dest(dst.parent().unwrap_or(dst), &file_name(dst));
                return transfer_tree(app, job_id, shared, src, &fresh, copy, rep);
            }
            Some(ConflictAction::Replace) => {
                if src.is_dir() && dst.is_dir() {
                    // Merge: children resolve their own collisions below.
                } else if let Err(e) = remove_any(dst) {
                    rep.failed.push(TransferError {
                        path: dst.to_string_lossy().to_string(),
                        error: format!("Cannot replace: {e}"),
                    });
                    return Outcome::Continue;
                }
            }
            None => return Outcome::Cancelled,
        }
    }

    if src.is_dir() {
        if let Err(e) = fs::create_dir_all(dst) {
            rep.failed.push(TransferError {
                path: src.to_string_lossy().to_string(),
                error: e.to_string(),
            });
            return Outcome::Continue;
        }
        let rd = match fs::read_dir(src) {
            Ok(rd) => rd,
            Err(e) => {
                rep.failed.push(TransferError {
                    path: src.to_string_lossy().to_string(),
                    error: e.to_string(),
                });
                return Outcome::Continue;
            }
        };
        for entry in rd.flatten() {
            if let Outcome::Cancelled = transfer_tree(
                app,
                job_id,
                shared,
                &entry.path(),
                &dst.join(entry.file_name()),
                copy,
                rep,
            ) {
                return Outcome::Cancelled;
            }
        }
        if !copy {
            // The tree was moved file-by-file; remove the emptied directory.
            if let Err(e) = fs::remove_dir(src) {
                rep.failed.push(TransferError {
                    path: src.to_string_lossy().to_string(),
                    error: format!("Copied but could not remove original: {e}"),
                });
            }
        }
        rep.done_items += 1;
        Outcome::Continue
    } else {
        // A move tries rename first — instant on the same volume and it
        // preserves everything, including things chunk-copy would lose.
        if !copy && fs::rename(src, dst).is_ok() {
            rep.done_items += 1;
            rep.done_bytes += fs::metadata(dst).map(|m| m.len()).unwrap_or(0);
            rep.emit("running", &dst.to_string_lossy(), false);
            return Outcome::Continue;
        }
        match copy_file_progress(src, dst, shared, rep) {
            Ok(()) => {
                if !copy {
                    if let Err(e) = fs::remove_file(src) {
                        rep.failed.push(TransferError {
                            path: src.to_string_lossy().to_string(),
                            error: format!("Copied but could not remove original: {e}"),
                        });
                    }
                }
                Outcome::Continue
            }
            Err(e) if e == "cancelled" => Outcome::Cancelled,
            Err(e) => {
                rep.failed.push(TransferError {
                    path: src.to_string_lossy().to_string(),
                    error: e,
                });
                Outcome::Continue
            }
        }
    }
}

fn tree_totals(p: &Path) -> (u64, u64) {
    let meta = match fs::symlink_metadata(p) {
        Ok(m) => m,
        Err(_) => return (0, 0),
    };
    if meta.is_dir() {
        let mut items = 1;
        let mut bytes = 0;
        if let Ok(rd) = fs::read_dir(p) {
            for e in rd.flatten() {
                let (i, b) = tree_totals(&e.path());
                items += i;
                bytes += b;
            }
        }
        (items, bytes)
    } else {
        (1, meta.len())
    }
}

fn remove_any(p: &Path) -> std::io::Result<()> {
    if p.is_dir() {
        fs::remove_dir_all(p)
    } else {
        fs::remove_file(p)
    }
}

fn file_name(p: &Path) -> String {
    p.file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default()
}

fn run_job(
    app: AppHandle,
    job_id: String,
    shared: Arc<Shared>,
    sources: Vec<PathBuf>,
    dest_dir: PathBuf,
    copy: bool,
) {
    let label = if sources.len() == 1 {
        file_name(&sources[0])
    } else {
        format!("{} items", sources.len())
    };
    let mut rep = Reporter {
        app: &app,
        job_id: job_id.clone(),
        label,
        copy,
        dest_dir: dest_dir.to_string_lossy().to_string(),
        total_items: 0,
        total_bytes: 0,
        done_items: 0,
        done_bytes: 0,
        moved: Vec::new(),
        failed: Vec::new(),
        started: Instant::now(),
        last_emit: Instant::now() - Duration::from_secs(1),
    };

    rep.emit("scanning", "", true);
    let move_to = (!copy).then_some(dest_dir.as_path());
    let Some(totals) = scan_sources(&sources, move_to, &shared) else {
        finish(&app, &rep, "cancelled");
        return;
    };
    for count in &totals {
        rep.total_items += count.items;
        rep.total_bytes += count.bytes;
    }
    rep.emit("running", "", true);

    // (original source, final landing path) pairs for the undo journal.
    let mut pairs: Vec<(String, String)> = Vec::new();
    let mut cancelled = false;

    for (src, count) in sources.iter().zip(totals) {
        if !shared.wait_if_paused() {
            cancelled = true;
            break;
        }
        if !src.exists() {
            rep.failed.push(TransferError {
                path: src.to_string_lossy().to_string(),
                error: "Source no longer exists".into(),
            });
            continue;
        }
        let name = file_name(src);
        let dst = dest_dir.join(&name);

        if src.is_dir() && is_within(&dst, src) {
            rep.failed.push(TransferError {
                path: src.to_string_lossy().to_string(),
                error: format!("Cannot move \"{name}\" into itself"),
            });
            continue;
        }
        // Same-parent move is a no-op; copy falls through to a real conflict.
        let same_parent = src.parent().map(|p| p == dest_dir.as_path()).unwrap_or(false);
        if same_parent && !copy {
            rep.done_items += count.items;
            rep.done_bytes += count.bytes;
            continue;
        }

        // Decide the destination: clear path, or ask on collision.
        let target: Option<PathBuf> = if dst.exists() {
            match resolve_conflict(&app, &job_id, &shared, src, &dst) {
                Some(ConflictAction::Skip) => {
                    rep.done_items += count.items;
                    rep.done_bytes += count.bytes;
                    rep.emit("running", &dst.to_string_lossy(), false);
                    continue;
                }
                Some(ConflictAction::KeepBoth) => Some(unique_dest(&dest_dir, &name)),
                Some(ConflictAction::Replace) => {
                    if src.is_dir() && dst.is_dir() {
                        Some(dst) // merge: children resolve their own conflicts
                    } else {
                        match remove_any(&dst) {
                            Ok(()) => Some(dst),
                            Err(e) => {
                                rep.failed.push(TransferError {
                                    path: dst.to_string_lossy().to_string(),
                                    error: format!("Cannot replace: {e}"),
                                });
                                continue;
                            }
                        }
                    }
                }
                None => {
                    cancelled = true;
                    break;
                }
            }
        } else {
            Some(dst)
        };
        let target = match target {
            Some(t) => t,
            None => continue,
        };

        // Fast path for moves: rename is atomic and instant on one volume.
        // Only when nothing will be merged or written under it.
        if !copy && fs::rename(src, &target).is_ok() {
            rep.done_items += count.items;
            rep.done_bytes += count.bytes;
            rep.moved.push(target.to_string_lossy().to_string());
            pairs.push((
                src.to_string_lossy().to_string(),
                target.to_string_lossy().to_string(),
            ));
            rep.emit("running", &target.to_string_lossy(), false);
            continue;
        }

        if count.deferred {
            let Some(full) = scan_sources(std::slice::from_ref(src), None, &shared) else {
                cancelled = true;
                break;
            };
            rep.total_items += full[0].items.saturating_sub(1);
            rep.total_bytes += full[0].bytes;
        }
        if let Outcome::Cancelled =
            transfer_tree(&app, &job_id, &shared, src, &target, copy, &mut rep)
        {
            cancelled = true;
            break;
        }
        if target.exists() {
            rep.moved.push(target.to_string_lossy().to_string());
            pairs.push((
                src.to_string_lossy().to_string(),
                target.to_string_lossy().to_string(),
            ));
        }
        rep.emit("running", &target.to_string_lossy(), false);
    }

    let outcome = if cancelled || shared.is_cancelled() {
        "cancelled"
    } else if rep.moved.is_empty() && !rep.failed.is_empty() {
        "failed"
    } else {
        "done"
    };

    // Journal whatever actually happened — including a partial run — so undo
    // can unwind exactly the files that moved/copied.
    if !pairs.is_empty() {
        app.state::<Journal>().record(
            UndoableOp::Transfer { pairs, copy },
            if copy { "Copy Items" } else { "Move Items" },
        );
    }

    finish(&app, &rep, outcome);
}

pub(crate) fn finish(app: &AppHandle, rep: &Reporter, outcome: &str) {
    rep.emit_force(outcome, "");
    let _ = app.emit(
        "transfer-finished",
        FinishedEvent {
            job_id: rep.job_id.clone(),
            outcome: outcome.to_string(),
            copy: rep.copy,
            dest_dir: rep.dest_dir.clone(),
            moved: rep.moved.clone(),
            failed: rep.failed.clone(),
        },
    );
}

// ── Commands ───────────────────────────────────────────────

/// Starts a copy/move job and returns its id immediately. All further
/// communication is by event: `transfer-progress`, `transfer-conflict`,
/// `transfer-finished`.
#[tauri::command]
pub fn start_transfer(
    app: AppHandle,
    manager: State<'_, TransferManager>,
    sources: Vec<String>,
    dest_dir: String,
    copy: bool,
) -> Result<String, String> {
    if sources.is_empty() {
        return Err("Nothing to transfer".into());
    }
    // Anything on a server goes through the server-aware job.
    let remote = crate::remote::is_remote(&dest_dir) || sources.iter().any(|s| crate::remote::is_remote(s));
    let dest = PathBuf::from(&dest_dir);
    if !remote && !dest.is_dir() {
        return Err(format!("Destination is not a directory: {dest_dir}"));
    }

    let job_id = {
        let mut n = manager.next_id.lock().map_err(|e| e.to_string())?;
        *n += 1;
        format!("job-{}", *n)
    };

    let shared = Arc::new(Shared {
        cancel: AtomicBool::new(false),
        paused: Mutex::new(false),
        pause_cv: Condvar::new(),
        conflict_tx: Mutex::new(None),
        remembered: Mutex::new(None),
    });

    {
        let mut jobs = manager.jobs.lock().map_err(|e| e.to_string())?;
        jobs.insert(job_id.clone(), shared.clone());
    }

    let app2 = app.clone();
    let jid = job_id.clone();
    std::thread::spawn(move || {
        if remote {
            crate::remote::xfer::run_job(app2.clone(), jid.clone(), shared, sources, dest_dir, copy);
        } else {
            let srcs: Vec<PathBuf> = sources.iter().map(PathBuf::from).collect();
            run_job(app2.clone(), jid.clone(), shared, srcs, dest, copy);
        }
        // Retire the job record once the worker exits.
        if let Ok(mut jobs) = app2.state::<TransferManager>().jobs.lock() {
            jobs.remove(&jid);
        }
    });

    Ok(job_id)
}

#[tauri::command]
pub fn pause_transfer(manager: State<'_, TransferManager>, job_id: String) -> Result<(), String> {
    let shared = manager.shared(&job_id).ok_or("No such job")?;
    *shared.paused.lock().map_err(|e| e.to_string())? = true;
    Ok(())
}

#[tauri::command]
pub fn resume_transfer(manager: State<'_, TransferManager>, job_id: String) -> Result<(), String> {
    let shared = manager.shared(&job_id).ok_or("No such job")?;
    *shared.paused.lock().map_err(|e| e.to_string())? = false;
    shared.pause_cv.notify_all();
    Ok(())
}

#[tauri::command]
pub fn cancel_transfer(manager: State<'_, TransferManager>, job_id: String) -> Result<(), String> {
    let shared = manager.shared(&job_id).ok_or("No such job")?;
    shared.cancel.store(true, Ordering::Relaxed);
    if let Ok(mut p) = shared.paused.lock() {
        *p = false;
    }
    shared.pause_cv.notify_all();
    // If a conflict dialog is waiting, drop the sender so recv ends.
    if let Ok(mut slot) = shared.conflict_tx.lock() {
        slot.take();
    }
    Ok(())
}

#[tauri::command]
pub fn resolve_transfer_conflict(
    manager: State<'_, TransferManager>,
    job_id: String,
    action: ConflictAction,
    apply_all: bool,
) -> Result<(), String> {
    let shared = manager.shared(&job_id).ok_or("No such job")?;
    if apply_all {
        if let Ok(mut r) = shared.remembered.lock() {
            *r = Some(action);
        }
    }
    let tx = shared
        .conflict_tx
        .lock()
        .map_err(|e| e.to_string())?
        .clone()
        .ok_or("No pending conflict")?;
    tx.send(action).map_err(|_| "Job ended".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shared() -> Shared {
        Shared {
            cancel: AtomicBool::new(false),
            paused: Mutex::new(false),
            pause_cv: Condvar::new(),
            conflict_tx: Mutex::new(None),
            remembered: Mutex::new(None),
        }
    }

    #[cfg(target_os = "macos")]
    fn set_xattr(p: &Path, name: &str, value: &[u8]) {
        use std::os::unix::ffi::OsStrExt;
        let path = std::ffi::CString::new(p.as_os_str().as_bytes()).unwrap();
        let name = std::ffi::CString::new(name).unwrap();
        let r = unsafe { libc::setxattr(path.as_ptr(), name.as_ptr(), value.as_ptr().cast(), value.len(), 0, 0) };
        assert_eq!(r, 0);
    }

    #[cfg(target_os = "macos")]
    fn get_xattr(p: &Path, name: &str) -> Option<Vec<u8>> {
        use std::os::unix::ffi::OsStrExt;
        let path = std::ffi::CString::new(p.as_os_str().as_bytes()).unwrap();
        let name = std::ffi::CString::new(name).unwrap();
        let mut buf = vec![0u8; 256];
        let n = unsafe { libc::getxattr(path.as_ptr(), name.as_ptr(), buf.as_mut_ptr().cast(), buf.len(), 0, 0) };
        (n >= 0).then(|| buf[..n as usize].to_vec())
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn copies_keep_contents_dates_and_tags_cloned_or_not() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src.bin");
        let data: Vec<u8> = (0..(COPY_BUF * 2 + 123)).map(|i| (i % 251) as u8).collect();
        fs::write(&src, &data).unwrap();
        set_xattr(&src, "com.example.tag", b"red");
        let old = std::time::UNIX_EPOCH + Duration::from_secs(1_600_000_000);
        fs::File::options().write(true).open(&src).unwrap().set_modified(old).unwrap();

        for clone in [true, false] {
            let dst = dir.path().join(format!("out-{clone}/copy.bin"));
            let mut heard = 0;
            copy_file(&src, &dst, &shared(), clone, |n| heard += n).unwrap();
            assert_eq!(fs::read(&dst).unwrap(), data, "clone: {clone}");
            assert_eq!(heard, data.len() as u64, "clone: {clone}");
            assert_eq!(fs::metadata(&dst).unwrap().modified().unwrap(), old, "clone: {clone}");
            assert_eq!(get_xattr(&dst, "com.example.tag").as_deref(), Some(&b"red"[..]), "clone: {clone}");
        }
    }

    #[test]
    fn a_cancelled_copy_leaves_nothing_behind() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src.bin");
        fs::write(&src, vec![1u8; COPY_BUF * 3]).unwrap();
        let sh = shared();
        sh.cancel.store(true, Ordering::Relaxed);
        for clone in [true, false] {
            let dst = dir.path().join(format!("dst-{clone}.bin"));
            assert_eq!(copy_file(&src, &dst, &sh, clone, |_| {}), Err("cancelled".to_string()));
            assert!(!dst.exists());
        }
        // Cancelled midway through the chunks.
        let sh = shared();
        let dst = dir.path().join("half.bin");
        let r = copy_file(&src, &dst, &sh, false, |_| sh.cancel.store(true, Ordering::Relaxed));
        assert_eq!(r, Err("cancelled".to_string()));
        assert!(!dst.exists());
    }

    #[test]
    fn scan_defers_folder_moves_and_counts_large_copies_without_following_links() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("root");
        fs::create_dir_all(root.join("nested")).unwrap();
        let size = (5u64 << 30) + 127;
        fs::File::create(root.join("nested/data")).unwrap().set_len(size).unwrap();
        std::os::unix::fs::symlink("nested", root.join("link")).unwrap();
        let sources = [root];
        let sh = shared();
        let fast = scan_sources(&sources, Some(dir.path()), &sh).unwrap();
        assert_eq!(fast, [Totals { items: 1, bytes: 0, deferred: true }]);
        let full = scan_sources(&sources, None, &sh).unwrap();
        assert_eq!(full, [Totals { items: 4, bytes: size + 6, deferred: false }]);
        sh.cancel.store(true, Ordering::Relaxed);
        assert!(scan_sources(&sources, None, &sh).is_none());
    }

    #[test]
    fn copying_onto_an_existing_file_replaces_it() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src.txt");
        let dst = dir.path().join("dst.txt");
        fs::write(&src, b"new contents").unwrap();
        fs::write(&dst, b"old contents that are longer").unwrap();
        copy_file(&src, &dst, &shared(), true, |_| {}).unwrap();
        assert_eq!(fs::read(&dst).unwrap(), b"new contents");
    }
}
