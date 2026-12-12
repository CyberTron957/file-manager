//! Undo/redo journal.
//!
//! Every mutating op records an entry here so Cmd+Z can walk it back. The
//! safety rule that separates this from Finder's undo: undoing a *copy*
//! moves the copies to Trash rather than deleting them, so undo can never
//! destroy the only copy of anything. Trash itself is undone by restoring
//! the recorded trash location — which is why `trash_items` reports where
//! each item actually landed.

use crate::util::{copy_recursive, move_one, unique_dest};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::sync::Mutex;
use tauri::State;

/// One undoable operation. `apply` performs it (redo), `unapply` reverses it
/// (undo); both return the op to push on the opposite stack, updated with
/// whatever actually happened (e.g. fresh trash locations).
#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum UndoableOp {
    /// Each pair is (source, landed destination).
    Transfer { pairs: Vec<(String, String)>, copy: bool },
    Rename { from: String, to: String },
    /// Batch rename as one undo unit — Cmd+Z must not require one press
    /// per file.
    RenameBatch { pairs: Vec<(String, String)> },
    /// (path, is_dir) so redo can recreate the right kind.
    Create { items: Vec<(String, bool)> },
    /// (original path, path inside Trash) pairs.
    Trash { items: Vec<(String, String)> },
    /// (file, backup) pairs whose contents trade places — find & replace
    /// keeps the old text in the backup, and swapping again is its own
    /// inverse, so undo and redo are the same operation.
    Swap { pairs: Vec<(String, String)> },
    /// (file, tags before, tags after): auto-tagging and folder rules.
    Tags { items: Vec<(String, Vec<String>, Vec<String>)> },
}

impl UndoableOp {
    fn label(&self) -> &'static str {
        match self {
            UndoableOp::Transfer { copy: true, .. } => "Copy",
            UndoableOp::Transfer { copy: false, .. } => "Move",
            UndoableOp::Rename { .. } | UndoableOp::RenameBatch { .. } => "Rename",
            UndoableOp::Create { .. } => "New Item",
            UndoableOp::Trash { .. } => "Move to Trash",
            UndoableOp::Swap { .. } => "Replace",
            UndoableOp::Tags { .. } => "Tag",
        }
    }
}

#[derive(Default)]
pub struct Journal {
    inner: Mutex<JournalInner>,
}

#[derive(Default)]
struct JournalInner {
    undo: Vec<UndoableOp>,
    redo: Vec<UndoableOp>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JournalState {
    pub can_undo: bool,
    pub undo_label: Option<String>,
    pub can_redo: bool,
    pub redo_label: Option<String>,
}

impl Journal {
    /// Records a completed op. Any new op clears the redo stack — the classic
    /// linear-history rule.
    pub fn record(&self, op: UndoableOp, _label: &str) {
        if let Ok(mut j) = self.inner.lock() {
            j.undo.push(op);
            j.redo.clear();
        }
    }

    fn state(&self) -> JournalState {
        match self.inner.lock() {
            Ok(j) => JournalState {
                can_undo: !j.undo.is_empty(),
                undo_label: j.undo.last().map(|o| o.label().to_string()),
                can_redo: !j.redo.is_empty(),
                redo_label: j.redo.last().map(|o| o.label().to_string()),
            },
            Err(_) => JournalState {
                can_undo: false,
                undo_label: None,
                can_redo: false,
                redo_label: None,
            },
        }
    }
}

// ── Applying ops ───────────────────────────────────────────

fn basename(p: &str) -> String {
    Path::new(p)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| p.to_string())
}

/// Move `from` to `to`, creating the destination's parent if the original
/// directory was itself renamed/deleted in the meantime.
fn move_back(from: &str, to: &str) -> Result<(), String> {
    let dst = Path::new(to);
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    if dst.exists() {
        return Err(format!("\"{}\" already exists", basename(to)));
    }
    move_one(Path::new(from), dst)
}

/// After undoing a batch move (Tidy Up's "Images/", "2024/"…), remove the
/// folders the move created if they're now empty. A folder that holds, or
/// is above, any original location is never touched, so undoing a flatten
/// can't remove the folder being tidied.
fn remove_emptied_dirs(pairs: &[(String, String)]) {
    let mut dirs: Vec<&Path> = pairs.iter().filter_map(|(_, to)| Path::new(to).parent()).collect();
    dirs.sort();
    dirs.dedup();
    for dir in dirs {
        let holds_original = pairs.iter().any(|(from, _)| Path::new(from).starts_with(dir));
        if holds_original {
            continue;
        }
        let _ = fs::remove_file(dir.join(".DS_Store"));
        // Only succeeds when the folder is empty.
        let _ = fs::remove_dir(dir);
    }
}

/// Keep both prior versions intact until a fresh inverse snapshot exists.
/// The live file and undo cache can be on different volumes.
fn swap_contents(pairs: &[(String, String)]) -> Result<UndoableOp, String> {
    let mut done = Vec::new();
    let mut errs = Vec::new();
    for (file, backup) in pairs {
        let result = (|| -> Result<(), String> {
            let live = Path::new(file);
            let meta = fs::symlink_metadata(live).map_err(|e| e.to_string())?;
            let a = fs::read(live).map_err(|e| e.to_string())?;
            let b = fs::read(backup).map_err(|e| e.to_string())?;
            let dir = Path::new(backup).parent().ok_or("Missing backup folder")?;
            let inverse = crate::util::safe::backup(dir, "undo-", &a).map_err(|e| e.to_string())?;
            crate::util::safe::replace_bytes(live, &meta, &b)?;
            done.push((file.clone(), inverse.to_string_lossy().into_owned()));
            Ok(())
        })();
        if let Err(e) = result {
            errs.push(format!("{}: {e}", basename(file)));
        }
    }
    if done.is_empty() && !errs.is_empty() {
        return Err(errs.join("; "));
    }
    Ok(UndoableOp::Swap { pairs: done })
}

/// Put each file's tags back to the before (undo) or after (redo) list.
fn set_tags(items: &[(String, Vec<String>, Vec<String>)], after: bool) -> Result<UndoableOp, String> {
    let mut errs = Vec::new();
    for (path, before, now) in items {
        if let Err(e) = crate::fstools::write_tags(Path::new(path), if after { now } else { before }) {
            errs.push(format!("{}: {e}", basename(path)));
        }
    }
    if errs.len() == items.len() && !errs.is_empty() {
        return Err(errs.join("; "));
    }
    Ok(UndoableOp::Tags { items: items.to_vec() })
}

fn apply(op: &UndoableOp) -> Result<UndoableOp, String> {
    match op {
        UndoableOp::Swap { pairs } => swap_contents(pairs),
        UndoableOp::Tags { items } => set_tags(items, true),
        UndoableOp::Transfer { pairs, copy } => {
            let mut done = Vec::new();
            let mut errs = Vec::new();
            for (src, dst) in pairs {
                let s = Path::new(src);
                let d = Path::new(dst);
                if !s.exists() {
                    errs.push(format!("\"{}\" no longer exists", basename(src)));
                    continue;
                }
                if let Some(parent) = d.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                let target = unique_dest(d.parent().unwrap_or(d), &basename(dst));
                let r = if *copy {
                    copy_recursive(s, &target).map_err(|e| e.to_string())
                } else {
                    move_one(s, &target)
                };
                match r {
                    Ok(()) => done.push((src.clone(), target.to_string_lossy().to_string())),
                    Err(e) => errs.push(e),
                }
            }
            if done.is_empty() && !errs.is_empty() {
                return Err(errs.join("; "));
            }
            Ok(UndoableOp::Transfer { pairs: done, copy: *copy })
        }

        UndoableOp::Rename { from, to } => {
            move_back(from, to)?;
            Ok(UndoableOp::Rename { from: from.clone(), to: to.clone() })
        }

        UndoableOp::RenameBatch { pairs } => {
            let mut done = Vec::new();
            let mut errs = Vec::new();
            for (from, to) in pairs {
                match move_back(from, to) {
                    Ok(()) => done.push((from.clone(), to.clone())),
                    Err(e) => errs.push(format!("{}: {e}", basename(from))),
                }
            }
            if done.is_empty() && !errs.is_empty() {
                return Err(errs.join("; "));
            }
            Ok(UndoableOp::RenameBatch { pairs: done })
        }

        UndoableOp::Create { items } => {
            let mut done = Vec::new();
            let mut errs = Vec::new();
            for (path, is_dir) in items {
                let p = Path::new(path);
                if let Some(parent) = p.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                let r = if *is_dir {
                    fs::create_dir_all(p).map(|_| ())
                } else {
                    fs::File::create_new(p).map(|_| ())
                };
                match r {
                    Ok(()) => done.push((path.clone(), *is_dir)),
                    Err(e) => errs.push(format!("{}: {e}", basename(path))),
                }
            }
            if done.is_empty() && !errs.is_empty() {
                return Err(errs.join("; "));
            }
            Ok(UndoableOp::Create { items: done })
        }

        UndoableOp::Trash { items } => {
            let originals: Vec<String> = items.iter().map(|(o, _)| o.clone()).collect();
            let trashed = crate::commands::fs::trash_paths(&originals);
            if trashed.is_empty() {
                return Err("Could not move items to Trash".into());
            }
            Ok(UndoableOp::Trash { items: trashed })
        }
    }
}

fn unapply(op: &UndoableOp) -> Result<UndoableOp, String> {
    match op {
        UndoableOp::Swap { pairs } => swap_contents(pairs),
        UndoableOp::Tags { items } => set_tags(items, false),
        UndoableOp::Transfer { pairs, copy } => {
            if *copy {
                // Undoing a copy trashes the copies — never a hard delete.
                let dsts: Vec<String> = pairs.iter().map(|(_, d)| d.clone()).collect();
                let trashed = crate::commands::fs::trash_paths(&dsts);
                if trashed.is_empty() {
                    return Err("Could not move copies to Trash".into());
                }
                Ok(op.clone())
            } else {
                // Move everything back to where it came from.
                let mut errs = Vec::new();
                for (src, dst) in pairs {
                    if let Err(e) = move_back(dst, src) {
                        errs.push(format!("{}: {e}", basename(dst)));
                    }
                }
                if errs.len() == pairs.len() {
                    return Err(errs.join("; "));
                }
                Ok(op.clone())
            }
        }

        UndoableOp::Rename { from, to } => {
            move_back(to, from)?;
            Ok(op.clone())
        }

        UndoableOp::RenameBatch { pairs } => {
            // Reverse order so a renamed-into chain unwinds safely.
            let mut errs = Vec::new();
            for (from, to) in pairs.iter().rev() {
                if let Err(e) = move_back(to, from) {
                    errs.push(format!("{}: {e}", basename(to)));
                }
            }
            if errs.len() == pairs.len() {
                return Err(errs.join("; "));
            }
            remove_emptied_dirs(pairs);
            Ok(op.clone())
        }

        UndoableOp::Create { items } => {
            let paths: Vec<String> = items.iter().map(|(p, _)| p.clone()).collect();
            let trashed = crate::commands::fs::trash_paths(&paths);
            if trashed.is_empty() {
                return Err("Could not move created items to Trash".into());
            }
            Ok(op.clone())
        }

        UndoableOp::Trash { items } => {
            let mut restored = Vec::new();
            let mut errs = Vec::new();
            for (orig, trashed) in items {
                if trashed.is_empty() || !Path::new(trashed).exists() {
                    errs.push(format!("\"{}\" is not in the Trash", basename(orig)));
                    continue;
                }
                match move_back(trashed, orig) {
                    Ok(()) => restored.push((orig.clone(), trashed.clone())),
                    Err(e) => errs.push(format!("{}: {e}", basename(orig))),
                }
            }
            if restored.is_empty() && !errs.is_empty() {
                return Err(errs.join("; "));
            }
            Ok(UndoableOp::Trash { items: restored })
        }
    }
}

// ── Commands ───────────────────────────────────────────────

/// The frontend calls this after a mutation succeeds so the op becomes
/// undoable. Transfers record themselves; rename/create/trash report here.
#[tauri::command]
pub fn journal_record(journal: State<'_, Journal>, op: UndoableOp) -> Result<(), String> {
    let label = op.label().to_string();
    journal.record(op, &label);
    Ok(())
}

#[tauri::command]
pub fn journal_state(journal: State<'_, Journal>) -> JournalState {
    journal.state()
}

#[tauri::command]
pub fn undo_op(journal: State<'_, Journal>) -> Result<String, String> {
    let op = {
        let mut j = journal.inner.lock().map_err(|e| e.to_string())?;
        j.undo.pop().ok_or("Nothing to undo")?
    };
    match unapply(&op) {
        Ok(restored) => {
            let mut j = journal.inner.lock().map_err(|e| e.to_string())?;
            j.redo.push(restored);
            Ok(format!("Undid {}", op.label()))
        }
        Err(e) => Err(e),
    }
}

#[tauri::command]
pub fn redo_op(journal: State<'_, Journal>) -> Result<String, String> {
    let op = {
        let mut j = journal.inner.lock().map_err(|e| e.to_string())?;
        j.redo.pop().ok_or("Nothing to redo")?
    };
    match apply(&op) {
        Ok(applied) => {
            let mut j = journal.inner.lock().map_err(|e| e.to_string())?;
            j.undo.push(applied);
            Ok(format!("Redid {}", op.label()))
        }
        Err(e) => Err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn undo_redo_keeps_each_version_intact() {
        let dir = tempfile::tempdir().unwrap();
        let live = dir.path().join("live");
        let old = dir.path().join("snapshot");
        fs::write(&live, b"after").unwrap();
        fs::write(&old, b"before").unwrap();
        let op = UndoableOp::Swap { pairs: vec![(
            live.to_string_lossy().into_owned(), old.to_string_lossy().into_owned()
        )] };
        let redo = unapply(&op).unwrap();
        assert_eq!(fs::read(&live).unwrap(), b"before");
        apply(&redo).unwrap();
        assert_eq!(fs::read(&live).unwrap(), b"after");
        assert_eq!(fs::read(&old).unwrap(), b"before");
    }

    #[test]
    fn undoing_a_tidy_up_removes_the_folders_it_made() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let a = root.join("a.jpg");
        std::fs::create_dir(root.join("Images")).unwrap();
        let moved = root.join("Images/a.jpg");
        std::fs::write(&moved, b"x").unwrap();
        let op = UndoableOp::RenameBatch { pairs: vec![(a.to_string_lossy().into(), moved.to_string_lossy().into())] };
        unapply(&op).unwrap();
        assert!(a.exists());
        assert!(!root.join("Images").exists(), "the emptied folder should be gone");

        // Undoing a flatten moves files back down; the tidied folder stays.
        let deep = root.join("sub/b.txt");
        let flat = root.join("b.txt");
        std::fs::write(&flat, b"y").unwrap();
        let op = UndoableOp::RenameBatch { pairs: vec![(deep.to_string_lossy().into(), flat.to_string_lossy().into())] };
        unapply(&op).unwrap();
        assert!(deep.exists() && root.exists());
    }
}
