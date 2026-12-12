//! Job-based file transfer engine.
//!
//! `transfer_items` used to be one opaque blocking call: no progress, no
//! cancellation, and collisions were silently renamed. This module runs each
//! batch as a job on its own thread that reports progress over events, blocks
//! on a channel when it hits a name conflict, and can be paused or cancelled.
//! Completed jobs are recorded in the undo journal.

use crate::journal::{Journal, UndoableOp};
use crate::models::TransferError;
use crate::util::{is_within, unique_dest, safe::{self, Stamp}};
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

const COPY_BUF: usize = 1024 * 1024;
/// Progress events are emitted at most this often while a job runs, so
/// copying many small files can't flood IPC.
const PROGRESS_EMIT_MS: u128 = 80;

// ── Wire types ─────────────────────────────────────────────

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressEvent {
    pub job_id: String,
    /// scanning | running | verifying | finishing | paused | conflict | done | cancelled | failed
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
#[derive(Default)]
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

pub(crate) trait TransferEvents: Sync {
    fn progress(&self, event: ProgressEvent);
    fn conflict(&self, event: ConflictEvent);
    fn interactive(&self) -> bool { true }
}

impl TransferEvents for AppHandle {
    fn progress(&self, event: ProgressEvent) {
        let _ = self.emit("transfer-progress", event);
    }

    fn conflict(&self, event: ConflictEvent) {
        let _ = self.emit("transfer-conflict", event);
    }
}

pub(crate) struct Reporter<'a> {
    pub(crate) app: &'a dyn TransferEvents,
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
        self.app.progress(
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

/// Publish a completed sibling in one rename. A destination created during
/// the copy must survive unless the user explicitly chose Replace.
fn publish(path: tempfile::TempPath, dst: &Path, previous: Option<Stamp>) -> Result<(), String> {
    if let Some(stamp) = previous {
        stamp.check(dst, false)?;
        path.persist(dst)
    } else {
        path.persist_noclobber(dst)
    }.map_err(|e| e.error.to_string())
}

fn same_file(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    a.dev() == b.dev() && a.ino() == b.ino()
}

fn unchanged(src: &Path, before: &fs::Metadata) -> Result<(), String> {
    let after = fs::symlink_metadata(src).map_err(|e| e.to_string())?;
    if !same_file(before, &after) || after.len() != before.len()
        || after.modified().ok() != before.modified().ok()
    {
        return Err("Source changed during transfer".into());
    }
    Ok(())
}

/// APFS clones are atomic for a new name. For replacements, stage the clone
/// beside the destination, just like the bounded streaming fallback.
fn copy_file(
    src: &Path,
    dst: &Path,
    shared: &Shared,
    allow_clone: bool,
    replace: bool,
    moving: bool,
    mut progress: impl FnMut(u64, &'static str),
) -> Result<(), String> {
    use std::os::unix::fs::OpenOptionsExt;
    if !shared.wait_if_paused() {
        return Err("cancelled".into());
    }
    let parent = dst.parent().ok_or("Missing destination folder")?;
    let meta = fs::symlink_metadata(src).map_err(|e| e.to_string())?;
    let previous = if replace {
        Some(Stamp::of(&fs::symlink_metadata(dst).map_err(|e| e.to_string())?))
    } else {
        None
    };
    let mut temp = tempfile::Builder::new();
    temp.prefix(".transfer-");
    if meta.is_symlink() {
        // Copy the link itself, never the potentially private tree it points to.
        let target = fs::read_link(src).map_err(|e| e.to_string())?;
        let link = temp.make_in(parent, |p| std::os::unix::fs::symlink(&target, p))
            .map_err(|e| e.to_string())?;
        publish(link.into_temp_path(), dst, previous)?;
        progress(meta.len(), "running");
        return Ok(());
    }
    if !meta.is_file() {
        return Err("Cannot copy a special file".into());
    }
    #[cfg(target_os = "macos")]
    if allow_clone {
        if !replace && clone_file(src, dst) {
            progress(meta.len(), "running");
            return Ok(());
        }
        if replace {
            if let Ok(clone) = temp.make_in(parent, |p| {
                if clone_file(src, p) { Ok(()) } else { Err(std::io::Error::last_os_error()) }
            }) {
                publish(clone.into_temp_path(), dst, previous)?;
                progress(meta.len(), "running");
                return Ok(());
            }
        }
    }

    let mut r = fs::File::options().read(true).custom_flags(libc::O_NOFOLLOW)
        .open(src).map_err(|e| e.to_string())?;
    let mut w = temp.tempfile_in(parent).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; meta.len().min(COPY_BUF as u64) as usize];
    // Hash while streaming. Only moves need a read-back before source removal.
    let mut hash = moving.then(blake3::Hasher::new);
    let mut remaining = meta.len();
    while remaining > 0 {
        if !shared.wait_if_paused() {
            return Err("cancelled".into());
        }
        let n = remaining.min(buf.len() as u64) as usize;
        r.read_exact(&mut buf[..n]).map_err(|e| e.to_string())?;
        if let Some(h) = &mut hash {
            h.update(&buf[..n]);
        }
        w.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        remaining -= n as u64;
        progress(n as u64, "running");
    }
    if !shared.wait_if_paused() {
        return Err("cancelled".into());
    }
    w.as_file().set_permissions(meta.permissions()).map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    {
        use std::os::fd::AsRawFd;
        // A move must keep its source if the other volume cannot keep
        // metadata (including resource forks). Copies retain the original.
        let status = unsafe {
            libc::fcopyfile(r.as_raw_fd(), w.as_raw_fd(), std::ptr::null_mut(), libc::COPYFILE_METADATA)
        };
        if moving && status != 0 {
            return Err(format!("Could not preserve metadata: {}", std::io::Error::last_os_error()));
        }
    }
    if let Some(expected) = hash {
        use std::io::Seek;
        progress(0, "verifying");
        w.as_file().sync_all().map_err(|e| e.to_string())?;
        w.rewind().map_err(|e| e.to_string())?;
        let mut actual = blake3::Hasher::new();
        let mut left = meta.len();
        while left > 0 {
            if !shared.wait_if_paused() {
                return Err("cancelled".into());
            }
            let n = left.min(buf.len() as u64) as usize;
            w.read_exact(&mut buf[..n]).map_err(|e| e.to_string())?;
            actual.update(&buf[..n]);
            progress(0, "verifying");
            left -= n as u64;
        }
        if actual.finalize() != expected.finalize() {
            return Err("Verification failed. Original kept.".into());
        }
    }
    if w.as_file().metadata().map_err(|e| e.to_string())?.len() != meta.len() {
        return Err("Incomplete destination file".into());
    }
    unchanged(src, &meta)?;
    if !shared.wait_if_paused() {
        return Err("cancelled".into());
    }
    // Flush replacement data before giving up the old destination.
    if replace && !moving {
        w.as_file().sync_all().map_err(|e| e.to_string())?;
    }
    let written = Stamp::of(&w.as_file().metadata().map_err(|e| e.to_string())?);
    written.check(w.path(), false)?;
    publish(w.into_temp_path(), dst, previous)?;
    written.check(dst, false)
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

/// Never overwrite a name that appeared after the conflict check.
fn try_move(src: &Path, dst: &Path, replace: bool) -> bool {
    if replace {
        return fs::rename(src, dst).is_ok();
    }
    safe::rename_new(src, dst).is_ok()
}

/// Ask the UI what to do about a name collision, honouring a remembered
/// "apply to all" answer and job cancellation while blocked.
fn resolve_conflict(
    app: &dyn TransferEvents,
    job_id: &str,
    shared: &Shared,
    src: &Path,
    dst: &Path,
) -> Option<ConflictAction> {
    let meta_of = |p: &Path| -> (u64, u64, bool) {
        let m = fs::symlink_metadata(p).ok();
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
    app: &dyn TransferEvents,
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

    let (tx, rx) = channel();
    if let Ok(mut slot) = shared.conflict_tx.lock() {
        *slot = Some(tx);
    } else {
        return None;
    }

    app.conflict(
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

/// A crash during copying leaves the source intact. During cleanup the
/// destination is already complete. Never recursively delete an original.
struct PendingRemoval {
    from: PathBuf,
    to: PathBuf,
    source: Stamp,
    destination: Stamp,
    dir: bool,
}

impl PendingRemoval {
    fn check(&self) -> Result<(), String> {
        self.source.check(&self.from, self.dir)?;
        self.destination.check(&self.to, self.dir)
    }
}

fn cleanup_move(pending: &[PendingRemoval], shared: &Shared, rep: &mut Reporter) -> Result<(), String> {
    // Validate the whole set before the first unlink. Recheck each pair
    // immediately before removing it. Children precede parents.
    for item in pending {
        rep.emit("finishing", "", false);
        if !shared.wait_if_paused() {
            return Err("cancelled".into());
        }
        item.check()?;
        if item.dir {
            fs::File::open(&item.to).and_then(|d| d.sync_all()).map_err(|e| e.to_string())?;
        }
    }
    if let Some(root) = pending.last() {
        safe::sync_parent(&root.to).map_err(|e| e.to_string())?;
    }
    for item in pending {
        rep.emit("finishing", "", false);
        if !shared.wait_if_paused() {
            return Err("cancelled".into());
        }
        item.check()?;
        let result = if item.dir { fs::remove_dir(&item.from) } else { fs::remove_file(&item.from) };
        result.map_err(|e| format!("Copied but could not remove original: {e}"))?;
    }
    Ok(())
}

fn transfer_tree(
    shared: &Shared,
    src: &Path,
    dst: PathBuf,
    count: Option<Totals>,
    rep: &mut Reporter,
) -> Result<Option<PathBuf>, String> {
    let mut pending = Vec::new();
    let failures = rep.failed.len();
    let result = transfer_entry(shared, src, dst, count, rep, &mut pending)?;
    if rep.failed.len() == failures {
        cleanup_move(&pending, shared, rep)?;
    }
    Ok(result)
}

/// Top-level entries carry their scan result. Descendants are already
/// counted in it. Resolve each conflict once, including folder merges.
fn transfer_entry(
    shared: &Shared,
    src: &Path,
    mut dst: PathBuf,
    count: Option<Totals>,
    rep: &mut Reporter,
    pending: &mut Vec<PendingRemoval>,
) -> Result<Option<PathBuf>, String> {
    use std::os::unix::fs::DirBuilderExt;
    if !shared.wait_if_paused() {
        return Err("cancelled".into());
    }
    let meta = fs::symlink_metadata(src).map_err(|e| e.to_string())?;
    let mut replace = false;
    let existing = match fs::symlink_metadata(&dst) {
        Ok(m) => Some(m),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.to_string()),
    };
    if let Some(other) = existing {
        if !rep.app.interactive() {
            return Err(format!("{} already exists", dst.display()));
        }
        match resolve_conflict(rep.app, &rep.job_id, shared, src, &dst) {
            Some(ConflictAction::Skip) => {
                let skipped = match count {
                    Some(c) => c,
                    None => scan_sources(&[src.to_owned()], None, shared).ok_or("cancelled")?[0],
                };
                rep.done_items += skipped.items;
                rep.done_bytes += skipped.bytes;
                return Ok(None);
            }
            Some(ConflictAction::KeepBoth) => {
                dst = unique_dest(dst.parent().ok_or("Missing destination folder")?, &file_name(&dst));
            }
            Some(ConflictAction::Replace) => {
                Stamp::of(&other).check(&dst, other.is_dir())?;
                Stamp::of(&meta).check(src, meta.is_dir())?;
                if same_file(&meta, &other) {
                    return Err("Cannot replace an item with itself".into());
                }
                if meta.is_dir() != other.is_dir() {
                    return Err("Cannot replace a folder with a file or vice versa. Choose Keep Both.".into());
                }
                replace = true;
            }
            None => return Err("cancelled".into()),
        }
    }
    if !shared.wait_if_paused() {
        return Err("cancelled".into());
    }

    let merge = replace && meta.is_dir();
    let renamed = !rep.copy && !merge && count.is_some() && try_move(src, &dst, replace);
    if renamed {
        rep.done_items += count.map_or(1, |c| c.items);
        rep.done_bytes += count.map_or(meta.len(), |c| c.bytes);
    } else if meta.is_dir() {
        if count.is_some_and(|c| c.deferred) {
            let full = scan_sources(&[src.to_owned()], None, shared).ok_or("cancelled")?[0];
            rep.total_items += full.items.saturating_sub(1);
            rep.total_bytes += full.bytes;
        }
        let entries = fs::read_dir(src).map_err(|e| e.to_string())?;
        if !merge {
            fs::DirBuilder::new().mode(0o700).create(&dst).map_err(|e| e.to_string())?;
        }
        for entry in entries {
            let entry = entry.map_err(|e| e.to_string())?;
            let child = entry.path();
            match transfer_entry(shared, &child, dst.join(entry.file_name()), None, rep, pending) {
                Err(e) if e == "cancelled" => return Err(e),
                Err(error) => rep.failed.push(TransferError {
                    path: child.to_string_lossy().into_owned(),
                    error,
                }),
                Ok(_) => {}
            }
        }
        if !merge {
            fs::set_permissions(&dst, meta.permissions()).map_err(|e| e.to_string())?;
        }
        rep.done_items += 1;
    } else {
        let moving = !rep.copy;
        let current = src.to_string_lossy();
        copy_file(src, &dst, shared, true, replace, moving, |n, phase| {
            rep.done_bytes += n;
            rep.emit(phase, &current, false);
        })?;
        rep.done_items += 1;
    }
    if !rep.copy && !renamed {
        let landed = fs::symlink_metadata(&dst).map_err(|e| e.to_string())?;
        if landed.file_type() != meta.file_type() || (!meta.is_dir() && landed.len() != meta.len()) {
            return Err("Destination changed. Original kept.".into());
        }
        pending.push(PendingRemoval {
            from: src.to_owned(),
            to: dst.clone(),
            source: Stamp::of(&meta),
            destination: Stamp::of(&landed),
            dir: meta.is_dir(),
        });
    }
    rep.emit("running", &dst.to_string_lossy(), false);
    // Undo must never trash a pre-existing merged folder or replacement.
    if count.is_some() {
        rep.moved.push(dst.to_string_lossy().into_owned());
    }
    Ok((!replace).then_some(dst))
}

fn file_name(p: &Path) -> String {
    p.file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// Non-interactive operations (undo, redo, organize, rules) must not
/// fall back to recursive deletion or answer Replace on a stale plan.
pub(crate) fn transfer_new(src: &Path, dst: &Path, copy: bool) -> Result<(), String> {
    struct Quiet;
    impl TransferEvents for Quiet {
        fn interactive(&self) -> bool { false }
        fn progress(&self, _: ProgressEvent) {}
        fn conflict(&self, _: ConflictEvent) { unreachable!() }
    }
    let parent = dst.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(Path::new("."));
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    if fs::symlink_metadata(src).map_err(|e| e.to_string())?.is_dir() {
        let root = fs::canonicalize(src).map_err(|e| e.to_string())?;
        if fs::canonicalize(parent).map_err(|e| e.to_string())?.starts_with(root) {
            return Err("Cannot transfer a folder into itself".into());
        }
    }
    let mut rep = Reporter {
        app: &Quiet,
        job_id: String::new(),
        label: String::new(),
        copy,
        dest_dir: String::new(),
        total_items: 0,
        total_bytes: 0,
        done_items: 0,
        done_bytes: 0,
        moved: Vec::new(),
        failed: Vec::new(),
        started: Instant::now(),
        last_emit: Instant::now(),
    };
    transfer_tree(&Shared::default(), src, dst.to_owned(), Some(Totals::default()), &mut rep)?;
    if let Some(failure) = rep.failed.first() {
        return Err(format!("{}: {}", failure.path, failure.error));
    }
    Ok(())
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
        if !copy && src.parent() == Some(dest_dir.as_path()) {
            rep.done_items += count.items;
            rep.done_bytes += count.bytes;
            continue;
        }
        let dst = dest_dir.join(file_name(src));
        if fs::symlink_metadata(src).is_ok_and(|m| m.is_dir())
            && (is_within(&dest_dir, src)
                || fs::canonicalize(src).and_then(|root| {
                    fs::canonicalize(&dest_dir).map(|d| is_within(&d, &root))
                }).unwrap_or(true))
        {
            rep.failed.push(TransferError {
                path: src.to_string_lossy().into_owned(),
                error: "Cannot transfer a folder into itself".into(),
            });
            continue;
        }

        let failures = rep.failed.len();
        match transfer_tree(&shared, src, dst, Some(count), &mut rep) {
            Ok(Some(target)) if rep.failed.len() == failures => {
                pairs.push((src.to_string_lossy().into_owned(), target.to_string_lossy().into_owned()));
            }
            Ok(_) => {}
            Err(e) if e == "cancelled" => {
                cancelled = true;
                break;
            }
            Err(error) => rep.failed.push(TransferError {
                path: src.to_string_lossy().into_owned(),
                error,
            }),
        }
    }

    let outcome = if cancelled || shared.is_cancelled() {
        "cancelled"
    } else if rep.moved.is_empty() && !rep.failed.is_empty() {
        "failed"
    } else {
        "done"
    };

    // Only complete, newly created targets can be safely undone as a unit.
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

    let shared = Arc::new(Shared::default());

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

    #[derive(Default)]
    struct Events(std::sync::atomic::AtomicUsize);

    impl TransferEvents for Events {
        fn progress(&self, _: ProgressEvent) {
            self.0.fetch_add(1, Ordering::Relaxed);
        }
        fn conflict(&self, _: ConflictEvent) {
            panic!("unexpected conflict");
        }
    }

    fn reporter(events: &Events, copy: bool) -> Reporter<'_> {
        Reporter {
            app: events,
            job_id: String::new(),
            label: String::new(),
            copy,
            dest_dir: String::new(),
            total_items: 1,
            total_bytes: 0,
            done_items: 0,
            done_bytes: 0,
            moved: vec![],
            failed: vec![],
            started: Instant::now(),
            last_emit: Instant::now(),
        }
    }

    #[test]
    fn repeated_progress_is_throttled_but_phase_changes_are_immediate() {
        let events = Events::default();
        let mut rep = reporter(&events, true);
        rep.last_emit -= Duration::from_secs(1);
        rep.emit("running", "", false);
        rep.emit("running", "", false);
        rep.emit("done", "", true);
        assert_eq!(events.0.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn a_merge_preserves_siblings_and_is_never_undone_as_one_folder() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        let dst = dir.path().join("dst");
        fs::create_dir(&src).unwrap();
        fs::create_dir(&dst).unwrap();
        fs::write(src.join("a"), b"new").unwrap();
        fs::write(dst.join("a"), b"old").unwrap();
        fs::write(dst.join("b"), b"unrelated").unwrap();
        let sh = shared();
        *sh.remembered.lock().unwrap() = Some(ConflictAction::Replace);
        let events = Events::default();
        let mut rep = reporter(&events, false);
        let count = scan_sources(&[src.clone()], Some(dir.path()), &sh).unwrap()[0];
        let undo = transfer_tree(&sh, &src, dst.clone(), Some(count), &mut rep).unwrap();
        assert!(undo.is_none());
        assert!(rep.failed.is_empty());
        assert_eq!((rep.done_items, rep.done_bytes), (2, 3));
        assert_eq!((rep.total_items, rep.total_bytes), (2, 3));
        assert!(!src.exists());
        assert_eq!(fs::read(dst.join("a")).unwrap(), b"new");
        assert_eq!(fs::read(dst.join("b")).unwrap(), b"unrelated");
    }

    #[test]
    #[ignore = "writes 6 GiB of synthetic data to the temporary volume"]
    fn multi_gib_stream_and_folder_move() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("folder");
        fs::create_dir(&root).unwrap();
        let src = root.join("data");
        let dst = dir.path().join("copy");
        let mut block = vec![0x5a; 1 << 20];
        let mut file = fs::File::create(&src).unwrap();
        for i in 0u64..3072 {
            block[..8].copy_from_slice(&i.to_le_bytes());
            file.write_all(&block).unwrap();
        }
        file.write_all(&block[..97]).unwrap();
        drop(file);
        let size = (3u64 << 30) + 97;
        let sh = shared();
        let mut heard = 0;
        let start = Instant::now();
        copy_file(&src, &dst, &sh, false, false, true, |n, _| {
            assert!(n <= COPY_BUF as u64);
            heard += n;
        }).unwrap();
        eprintln!("stream including sync: {:?}", start.elapsed());
        assert_eq!(heard, size);
        assert_eq!(fs::metadata(&dst).unwrap().len(), size);
        let mut a = fs::File::open(&src).unwrap();
        let mut b = fs::File::open(&dst).unwrap();
        let mut other = vec![0; block.len()];
        loop {
            let n = a.read(&mut block).unwrap();
            if n == 0 { break; }
            b.read_exact(&mut other[..n]).unwrap();
            assert!(block[..n] == other[..n]);
        }

        for i in 0..10000 {
            fs::File::create(root.join(i.to_string())).unwrap();
        }
        let events = Events::default();
        let mut rep = reporter(&events, false);
        let moved = dir.path().join("moved");
        let roots = [root.clone()];
        let start = Instant::now();
        let full = scan_sources(&roots, None, &sh).unwrap()[0];
        eprintln!("bulk copy scan: {:?}", start.elapsed());
        assert_eq!((full.items, full.bytes), (10002, size));
        let start = Instant::now();
        let count = scan_sources(&roots, Some(dir.path()), &sh).unwrap()[0];
        assert!(count.deferred);
        transfer_tree(&sh, &root, moved.clone(), Some(count), &mut rep).unwrap();
        eprintln!("folder move with preflight: {:?}", start.elapsed());
        assert_eq!(rep.done_items, 1);
        assert!(rep.failed.is_empty());
        assert!(!root.exists());
        assert_eq!(fs::read_dir(&moved).unwrap().count(), 10001);
        assert_eq!(fs::metadata(moved.join("data")).unwrap().len(), size);
    }

    fn shared() -> Shared {
        Shared::default()
    }

    #[test]
    fn hard_stop_during_stream_never_truncates_either_user_file() {
        use std::os::unix::process::ExitStatusExt;
        const CHILD: &str = "FM_TEST_CRASH_FIXTURE";
        if let Some(root) = std::env::var_os(CHILD) {
            let root = PathBuf::from(root);
            let _ = copy_file(&root.join("source"), &root.join("target"),
                &shared(), false, true, true, |_, _| {
                    // No destructors, no normal cancellation or cleanup.
                    unsafe { libc::raise(libc::SIGKILL); }
                });
            panic!("child did not stop during the write");
        }
        let dir = tempfile::tempdir().unwrap();
        let data = vec![7; COPY_BUF + 1];
        fs::write(dir.path().join("source"), &data).unwrap();
        fs::write(dir.path().join("target"), b"original").unwrap();
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "transfer::tests::hard_stop_during_stream_never_truncates_either_user_file"])
            .env(CHILD, dir.path())
            .status().unwrap();
        assert_eq!(status.signal(), Some(libc::SIGKILL));
        assert_eq!(fs::read(dir.path().join("source")).unwrap(), data);
        assert_eq!(fs::read(dir.path().join("target")).unwrap(), b"original");
        // Retrying never reuses a stale staging file.
        copy_file(&dir.path().join("source"), &dir.path().join("target"),
            &shared(), false, true, true, |_, _| {}).unwrap();
        assert_eq!(fs::read(dir.path().join("target")).unwrap(), data);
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
            fs::create_dir_all(dst.parent().unwrap()).unwrap();
            let mut heard = 0;
            copy_file(&src, &dst, &shared(), clone, false, false, |n, _| heard += n).unwrap();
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
            assert_eq!(copy_file(&src, &dst, &sh, clone, false, false, |_, _| {}), Err("cancelled".to_string()));
            assert!(!dst.exists());
        }
        // Cancelled midway through the chunks.
        let sh = shared();
        let dst = dir.path().join("half.bin");
        let r = copy_file(&src, &dst, &sh, false, false, false, |_, _| sh.cancel.store(true, Ordering::Relaxed));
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
    fn interrupted_replacement_preserves_destination_and_cleans_up() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        let dst = dir.path().join("dst");
        fs::write(&dst, b"original").unwrap();
        for cancel in [true, false] {
            fs::write(&src, vec![7; COPY_BUF + 1]).unwrap();
            let sh = shared();
            let result = copy_file(&src, &dst, &sh, false, true, true, |_, _| {
                assert_eq!(fs::read(&dst).unwrap(), b"original");
                if cancel {
                    sh.cancel.store(true, Ordering::Relaxed);
                } else {
                    fs::write(&src, b"changed").unwrap();
                }
            });
            assert!(result.is_err());
            assert!(src.exists());
            assert_eq!(fs::read(&dst).unwrap(), b"original");
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
        }
    }

    #[test]
    fn a_truncated_staging_file_does_not_replace_the_destination() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        let dst = dir.path().join("dst");
        fs::write(&src, b"new contents").unwrap();
        fs::write(&dst, b"original").unwrap();
        let result = copy_file(&src, &dst, &shared(), false, true, true, |_, phase| {
            if phase != "running" { return; }
            let staged = fs::read_dir(dir.path()).unwrap().flatten()
                .find(|e| e.file_name().to_string_lossy().starts_with(".transfer-")).unwrap();
            fs::File::create(staged.path()).unwrap();
        });
        assert!(result.is_err());
        assert_eq!(fs::read(src).unwrap(), b"new contents");
        assert_eq!(fs::read(dst).unwrap(), b"original");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn replacement_preserves_a_concurrent_edit_during_verification() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        let dst = dir.path().join("dst");
        fs::write(&src, b"source").unwrap();
        fs::write(&dst, b"old").unwrap();
        let result = copy_file(&src, &dst, &shared(), false, true, true, |_, phase| {
            if phase == "verifying" {
                fs::write(&dst, b"edited externally").unwrap();
            }
        });
        assert!(result.is_err());
        assert_eq!(fs::read(src).unwrap(), b"source");
        assert_eq!(fs::read(dst).unwrap(), b"edited externally");
    }

    #[test]
    fn same_size_corruption_blocks_a_move() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        let dst = dir.path().join("dst");
        fs::write(&src, b"AAAA").unwrap();
        fs::write(&dst, b"prior").unwrap();
        let result = copy_file(&src, &dst, &shared(), false, true, true, |_, phase| {
            if phase != "running" { return; }
            let staged = fs::read_dir(dir.path()).unwrap().flatten()
                .find(|e| e.file_name().to_string_lossy().starts_with(".transfer-")).unwrap();
            fs::write(staged.path(), b"BBBB").unwrap();
        });
        assert!(result.unwrap_err().contains("Verification failed"));
        assert_eq!(fs::read(src).unwrap(), b"AAAA");
        assert_eq!(fs::read(dst).unwrap(), b"prior");
    }

    #[test]
    fn stopped_folder_move_preserves_sources_and_rechecks_the_whole_set() {
        let dir = tempfile::tempdir().unwrap();
        let sh = shared();
        let events = Events::default();
        let mut rep = reporter(&events, false);
        let mut pending = vec![];
        for name in ["a", "b"] {
            let src = dir.path().join(name);
            let dst = dir.path().join(format!("{name}.out"));
            fs::write(&src, name).unwrap();
            transfer_entry(&sh, &src, dst, None, &mut rep, &mut pending).unwrap();
        }
        sh.cancel.store(true, Ordering::Relaxed);
        assert!(cleanup_move(&pending, &sh, &mut rep).is_err());
        sh.cancel.store(false, Ordering::Relaxed);
        fs::remove_file(dir.path().join("b.out")).unwrap();
        assert!(cleanup_move(&pending, &sh, &mut rep).is_err());
        for name in ["a", "b"] {
            assert_eq!(fs::read(dir.path().join(name)).unwrap(), name.as_bytes());
        }
    }

    #[test]
    fn a_new_destination_cannot_be_clobbered_mid_copy() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        let dst = dir.path().join("dst");
        fs::write(&src, b"contents").unwrap();
        let result = copy_file(&src, &dst, &shared(), false, false, false, |_, _| {
            fs::write(&dst, b"someone else").unwrap();
        });
        assert!(result.is_err());
        assert_eq!(fs::read(&dst).unwrap(), b"someone else");
        assert!(!try_move(&src, &dst, false));
        assert_eq!(fs::read(&src).unwrap(), b"contents");
    }

    #[test]
    fn directory_links_stay_links() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        let dst = dir.path().join("dst");
        std::os::unix::fs::symlink(".", &src).unwrap();
        copy_file(&src, &dst, &shared(), true, false, false, |_, _| {}).unwrap();
        assert_eq!(fs::read_link(dst).unwrap(), Path::new("."));
    }

    #[test]
    fn copying_onto_an_existing_file_replaces_it() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src.txt");
        let dst = dir.path().join("dst.txt");
        fs::write(&src, b"new contents").unwrap();
        fs::write(&dst, b"old contents that are longer").unwrap();
        copy_file(&src, &dst, &shared(), true, true, false, |_, _| {}).unwrap();
        assert_eq!(fs::read(&dst).unwrap(), b"new contents");
    }
}
