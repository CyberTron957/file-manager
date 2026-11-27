//! Copying and moving when a server is on either side: Mac → server,
//! server → Mac, and server → server (the same one or another). Same
//! progress events, conflict questions, pause and cancel as the local engine
//! in transfer.rs. Nothing goes in the undo journal: a server has no Trash
//! to put things back from.

use super::{base_name, child, parent, Backend, Item};
use crate::models::TransferError;
use crate::transfer::{ask_conflict, finish, ConflictAction, Reporter, Shared};
use std::fs;
use std::io::{self, Read, Write};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::AppHandle;

const BUF: usize = 256 * 1024;
const CANCELLED: &str = "cancelled";

/// One side of a transfer: this Mac's disk, or a server.
#[derive(Clone)]
pub enum Fs {
    Local,
    Remote { id: String, b: Arc<dyn Backend> },
}

/// The side an app path is on, and its path there.
pub fn locate(path: &str) -> Result<(Fs, String), String> {
    match super::split(path) {
        Some((id, inner)) => Ok((Fs::Remote { b: super::backend(&id)?, id }, inner)),
        None if super::is_remote(path) => Err("Choose a server folder".into()),
        None => Ok((Fs::Local, path.to_string())),
    }
}

fn local_item(path: &str) -> io::Result<Item> {
    let link = fs::symlink_metadata(path)?;
    let m = if link.file_type().is_symlink() { fs::metadata(path).unwrap_or(link.clone()) } else { link.clone() };
    Ok(Item {
        name: base_name(path),
        is_dir: m.is_dir(),
        size: if m.is_dir() { 0 } else { m.len() },
        modified: crate::util::mtime_secs(&m),
        is_symlink: link.file_type().is_symlink(),
    })
}

impl Fs {
    fn same(&self, o: &Fs) -> bool {
        match (self, o) {
            (Fs::Local, Fs::Local) => true,
            (Fs::Remote { id: a, .. }, Fs::Remote { id: b, .. }) => a == b,
            _ => false,
        }
    }

    fn app_path(&self, p: &str) -> String {
        match self {
            Fs::Local => p.to_string(),
            Fs::Remote { id, .. } => super::join(id, p),
        }
    }

    fn stat(&self, p: &str) -> Result<Option<Item>, String> {
        match self {
            Fs::Local => match local_item(p) {
                Ok(it) => Ok(Some(it)),
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(e.to_string()),
            },
            Fs::Remote { b, .. } => b.stat(p),
        }
    }

    fn list(&self, p: &str) -> Result<Vec<Item>, String> {
        match self {
            Fs::Local => Ok(fs::read_dir(p)
                .map_err(|e| e.to_string())?
                .flatten()
                .filter_map(|e| local_item(&e.path().to_string_lossy()).ok())
                .collect()),
            Fs::Remote { b, .. } => b.list(p),
        }
    }

    fn mkdir(&self, p: &str) -> Result<(), String> {
        match self {
            Fs::Local => fs::create_dir_all(p).map_err(|e| e.to_string()),
            Fs::Remote { b, .. } => b.mkdir(p),
        }
    }

    fn open(&self, p: &str) -> Result<Box<dyn Read + Send>, String> {
        match self {
            Fs::Local => Ok(Box::new(fs::File::open(p).map_err(|e| e.to_string())?)),
            Fs::Remote { b, .. } => b.open(p),
        }
    }

    fn write(&self, p: &str, size: u64, src: &mut dyn Read) -> Result<(), String> {
        match self {
            Fs::Local => {
                let mut w = fs::File::create(p).map_err(|e| e.to_string())?;
                let mut buf = vec![0u8; BUF];
                loop {
                    let n = src.read(&mut buf).map_err(|e| e.to_string())?;
                    if n == 0 {
                        return Ok(());
                    }
                    w.write_all(&buf[..n]).map_err(|e| e.to_string())?;
                }
            }
            Fs::Remote { b, .. } => b.upload(p, size, src),
        }
    }

    fn remove_file(&self, p: &str) -> Result<(), String> {
        match self {
            Fs::Local => fs::remove_file(p).map_err(|e| e.to_string()),
            Fs::Remote { b, .. } => b.remove_file(p),
        }
    }

    fn remove_dir(&self, p: &str) -> Result<(), String> {
        match self {
            Fs::Local => fs::remove_dir(p).map_err(|e| e.to_string()),
            Fs::Remote { b, .. } => b.remove_dir(p),
        }
    }

    fn remove_tree(&self, p: &str) -> Result<(), String> {
        match self {
            Fs::Local => {
                let m = fs::symlink_metadata(p).map_err(|e| e.to_string())?;
                if m.is_dir() { fs::remove_dir_all(p) } else { fs::remove_file(p) }.map_err(|e| e.to_string())
            }
            Fs::Remote { b, .. } => super::remove_tree(b.as_ref(), p),
        }
    }

    fn rename(&self, from: &str, to: &str) -> Result<(), String> {
        match self {
            Fs::Local => fs::rename(from, to).map_err(|e| e.to_string()),
            Fs::Remote { b, .. } => b.rename(from, to),
        }
    }

    fn server_copy(&self, from: &str, to: &str) -> Option<Result<(), String>> {
        match self {
            Fs::Local => None,
            Fs::Remote { b, .. } => b.copy(from, to),
        }
    }

    /// A free name in `dir`, Finder-style ("a copy.txt", "a copy 2.txt").
    fn unique(&self, dir: &str, name: &str) -> String {
        let (stem, ext) = match name.rfind('.') {
            Some(i) if i > 0 => (&name[..i], &name[i..]),
            _ => (name, ""),
        };
        for n in 1..1000 {
            let suffix = if n == 1 { " copy".to_string() } else { format!(" copy {n}") };
            let p = child(dir, &format!("{stem}{suffix}{ext}"));
            if matches!(self.stat(&p), Ok(None)) {
                return p;
            }
        }
        child(dir, name)
    }
}

/// Reads a file through the job: counts bytes, reports progress, and stops
/// on pause or cancel.
struct Counted<'a, 'b> {
    inner: Box<dyn Read + Send>,
    shared: &'a Shared,
    rep: &'a mut Reporter<'b>,
    label: &'a str,
    read: u64,
}

impl Read for Counted<'_, '_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.shared.is_cancelled() || !self.shared.wait_if_paused() {
            return Err(io::Error::other(CANCELLED));
        }
        let n = self.inner.read(buf)?;
        self.read += n as u64;
        self.rep.done_bytes += n as u64;
        self.rep.emit("running", self.label, false);
        Ok(n)
    }
}

enum Step {
    Continue,
    Cancelled,
}

fn fail(rep: &mut Reporter, path: String, error: impl Into<String>) {
    rep.failed.push(TransferError { path, error: error.into() });
}

/// (items, bytes) under a path.
fn totals(fs: &Fs, p: &str, shared: &Shared, rep: &mut Reporter) -> Option<(u64, u64)> {
    if shared.is_cancelled() {
        return None;
    }
    let Ok(Some(it)) = fs.stat(p) else { return Some((0, 0)) };
    rep.emit("scanning", &fs.app_path(p), false);
    if !it.is_dir {
        return Some((1, it.size));
    }
    let mut out = (1, 0);
    for c in fs.list(p).unwrap_or_default() {
        let (i, b) = totals(fs, &child(p, &c.name), shared, rep)?;
        out.0 += i;
        out.1 += b;
    }
    Some(out)
}

fn copy_file(app_label: &str, sfs: &Fs, sp: &str, size: u64, dfs: &Fs, dp: &str, shared: &Shared, rep: &mut Reporter) -> Result<(), String> {
    if sfs.same(dfs) {
        if let Some(r) = sfs.server_copy(sp, dp) {
            if r.is_ok() {
                rep.done_bytes += size;
                rep.done_items += 1;
                rep.emit("running", app_label, false);
            }
            return r;
        }
    }
    let reader = sfs.open(sp)?;
    let mut counted = Counted { inner: reader, shared, rep, label: app_label, read: 0 };
    let r = dfs.write(dp, size, &mut counted);
    let read = counted.read;
    if let Err(e) = r {
        // Don't leave half a file behind.
        let _ = dfs.remove_file(dp);
        rep.done_bytes = rep.done_bytes.saturating_sub(read);
        return Err(if e.contains(CANCELLED) { CANCELLED.into() } else { e });
    }
    rep.done_items += 1;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn tree(app: &AppHandle, job_id: &str, shared: &Shared, sfs: &Fs, sp: &str, it: &Item, dfs: &Fs, dp: &str, copy: bool, rep: &mut Reporter) -> Step {
    if shared.is_cancelled() || !shared.wait_if_paused() {
        return Step::Cancelled;
    }
    let label = sfs.app_path(sp);
    if it.is_dir {
        match dfs.stat(dp) {
            Ok(Some(d)) if d.is_dir => {}
            Ok(_) => {
                if let Err(e) = dfs.mkdir(dp) {
                    fail(rep, label, e);
                    return Step::Continue;
                }
            }
            Err(e) => {
                fail(rep, label, e);
                return Step::Continue;
            }
        }
        let children = match sfs.list(sp) {
            Ok(c) => c,
            Err(e) => {
                fail(rep, label, e);
                return Step::Continue;
            }
        };
        let mut all_moved = true;
        for c in children {
            let failed_before = rep.failed.len();
            if let Step::Cancelled = tree(app, job_id, shared, sfs, &child(sp, &c.name), &c, dfs, &child(dp, &c.name), copy, rep) {
                return Step::Cancelled;
            }
            all_moved &= rep.failed.len() == failed_before;
        }
        if !copy && all_moved {
            if let Err(e) = sfs.remove_dir(sp) {
                fail(rep, label, format!("Copied but could not remove the original: {e}"));
            }
        }
        rep.done_items += 1;
        return Step::Continue;
    }
    // A file inside a folder being merged may meet one already there.
    if let Ok(Some(d)) = dfs.stat(dp) {
        let answer = ask_conflict(
            app,
            job_id,
            shared,
            &label,
            &dfs.app_path(dp),
            (it.size, it.modified, false),
            (d.size, d.modified, d.is_dir),
        );
        match answer {
            Some(ConflictAction::Skip) => {
                rep.done_items += 1;
                rep.done_bytes += it.size;
                return Step::Continue;
            }
            Some(ConflictAction::KeepBoth) => {
                let fresh = dfs.unique(&parent(dp), &base_name(dp));
                return tree(app, job_id, shared, sfs, sp, it, dfs, &fresh, copy, rep);
            }
            Some(ConflictAction::Replace) => {
                if let Err(e) = dfs.remove_tree(dp) {
                    fail(rep, dfs.app_path(dp), format!("Cannot replace: {e}"));
                    return Step::Continue;
                }
            }
            None => return Step::Cancelled,
        }
    }
    match copy_file(&label, sfs, sp, it.size, dfs, dp, shared, rep) {
        Ok(()) => {
            if !copy {
                if let Err(e) = sfs.remove_file(sp) {
                    fail(rep, label, format!("Copied but could not remove the original: {e}"));
                }
            }
            Step::Continue
        }
        Err(e) if e == CANCELLED => Step::Cancelled,
        Err(e) => {
            fail(rep, label, e);
            Step::Continue
        }
    }
}

pub fn run_job(app: AppHandle, job_id: String, shared: Arc<Shared>, sources: Vec<String>, dest_dir: String, copy: bool) {
    let label = if sources.len() == 1 { base_name(&sources[0]) } else { format!("{} items", sources.len()) };
    let mut rep = Reporter {
        app: &app,
        job_id: job_id.clone(),
        label,
        copy,
        dest_dir: dest_dir.clone(),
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

    let dest = locate(&dest_dir).and_then(|(f, p)| match f.stat(&p)? {
        Some(it) if it.is_dir => Ok((f, p)),
        _ => Err(format!("\"{}\" isn't a folder", base_name(&dest_dir))),
    });
    let (dfs, dnative) = match dest {
        Ok(d) => d,
        Err(e) => {
            fail(&mut rep, dest_dir.clone(), e);
            finish(&app, &rep, "failed");
            return;
        }
    };

    let mut srcs = Vec::new();
    for s in &sources {
        match locate(s) {
            Ok((f, p)) => match totals(&f, &p, &shared, &mut rep) {
                Some((i, b)) => {
                    rep.total_items += i;
                    rep.total_bytes += b;
                    srcs.push((f, p, i, b));
                }
                None => {
                    finish(&app, &rep, "cancelled");
                    return;
                }
            },
            Err(e) => fail(&mut rep, s.clone(), e),
        }
    }
    rep.emit("running", "", true);

    let mut cancelled = false;
    for (sfs, sp, items, bytes) in &srcs {
        if shared.is_cancelled() {
            cancelled = true;
            break;
        }
        let app_src = sfs.app_path(sp);
        let it = match sfs.stat(sp) {
            Ok(Some(it)) => it,
            Ok(None) => {
                fail(&mut rep, app_src, "Source no longer exists");
                continue;
            }
            Err(e) => {
                fail(&mut rep, app_src, e);
                continue;
            }
        };
        let name = base_name(sp);
        let dst = child(&dnative, &name);
        let same = sfs.same(&dfs);
        if same && it.is_dir && dst.starts_with(&format!("{}/", sp.trim_end_matches('/'))) {
            fail(&mut rep, app_src, format!("Cannot put \"{name}\" inside itself"));
            continue;
        }
        if same && parent(sp) == dnative && !copy {
            rep.done_items += items;
            rep.done_bytes += bytes;
            continue;
        }

        let mut target = dst.clone();
        let mut merge = false;
        match dfs.stat(&dst) {
            Ok(Some(d)) => {
                let answer = ask_conflict(
                    &app,
                    &job_id,
                    &shared,
                    &app_src,
                    &dfs.app_path(&dst),
                    (it.size, it.modified, it.is_dir),
                    (d.size, d.modified, d.is_dir),
                );
                match answer {
                    Some(ConflictAction::Skip) => {
                        rep.done_items += items;
                        rep.done_bytes += bytes;
                        continue;
                    }
                    Some(ConflictAction::KeepBoth) => target = dfs.unique(&dnative, &name),
                    Some(ConflictAction::Replace) if it.is_dir && d.is_dir && !(same && dst == *sp) => merge = true,
                    Some(ConflictAction::Replace) if same && dst == *sp => {
                        // Replacing a thing with itself: nothing to do.
                        rep.done_items += items;
                        rep.done_bytes += bytes;
                        continue;
                    }
                    Some(ConflictAction::Replace) => {
                        if let Err(e) = dfs.remove_tree(&dst) {
                            fail(&mut rep, dfs.app_path(&dst), format!("Cannot replace: {e}"));
                            continue;
                        }
                    }
                    None => {
                        cancelled = true;
                        break;
                    }
                }
            }
            Ok(None) => {}
            Err(e) => {
                fail(&mut rep, dfs.app_path(&dst), e);
                continue;
            }
        }

        // Moving within one server: a rename, when nothing has to merge.
        if same && !copy && !merge && sfs.rename(sp, &target).is_ok() {
            rep.done_items += items;
            rep.done_bytes += bytes;
            rep.moved.push(dfs.app_path(&target));
            rep.emit("running", &dfs.app_path(&target), true);
            continue;
        }

        if let Step::Cancelled = tree(&app, &job_id, &shared, sfs, sp, &it, &dfs, &target, copy, &mut rep) {
            cancelled = true;
            break;
        }
        if matches!(dfs.stat(&target), Ok(Some(_))) {
            rep.moved.push(dfs.app_path(&target));
        }
        rep.emit("running", &dfs.app_path(&target), true);
    }

    let outcome = if cancelled || shared.is_cancelled() {
        "cancelled"
    } else if rep.moved.is_empty() && !rep.failed.is_empty() {
        "failed"
    } else {
        "done"
    };
    finish(&app, &rep, outcome);
}
