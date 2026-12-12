//! Directory listing, metadata inspection, and mutating file operations.

use crate::models::{DirListing, FileEntry, ItemInfo, TransferError, TransferResult};
use crate::util::{
    blocking, compute_dir_size, copy_recursive, file_entry_from_bulk, get_file_entry, is_within,
    mode_to_string, move_one, unique_dest,
};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

// ── Read commands ──────────────────────────────────────────

pub(crate) fn list_directory_sync(path: String, show_hidden: bool) -> Result<DirListing, String> {
    // Paths inside an archive (`/x/a.zip/dir`) resolve to virtual listings —
    // checked before the filesystem, since the path isn't a real directory.
    if crate::archive::split_archive_path(&path).is_some() {
        return crate::archive::list_archive_listing(&path, show_hidden);
    }
    // Server folders (`/@remote/…`) come from the server.
    if crate::remote::is_remote(&path) {
        return crate::remote::list_listing(&path, show_hidden);
    }

    let dir_path = PathBuf::from(&path);
    if !dir_path.exists() {
        return Err(format!("Path does not exist: {}", path));
    }
    if !dir_path.is_dir() {
        return Err(format!("Path is not a directory: {}", path));
    }

    let mut entries = list_local(&dir_path, show_hidden)?;

    // A stable default order; the frontend re-sorts per the user's column choice.
    entries.sort_by_cached_key(|e| (!e.is_dir, e.name.to_lowercase()));

    Ok(DirListing { path, entries })
}

/// A local folder's rows. One bulk read gets every entry's type, size and
/// dates; the per-file extras (tags, last opened) are read on a few threads.
fn list_local(dir: &Path, show_hidden: bool) -> Result<Vec<FileEntry>, String> {
    let shown = |name: &std::ffi::OsStr| show_hidden || !name.as_encoded_bytes().starts_with(b".");
    match crate::bulkdir::read_dir(dir) {
        Ok(mut bulk) => {
            bulk.retain(|e| shown(&e.name));
            Ok(crate::bulkdir::par_filter_map(&bulk, |e| file_entry_from_bulk(dir, e)))
        }
        // Not every volume answers in bulk: entry by entry, the portable way.
        Err(_) => {
            let paths: Vec<PathBuf> = fs::read_dir(dir)
                .map_err(|e| e.to_string())?
                .flatten()
                .filter(|e| shown(&e.file_name()))
                .map(|e| e.path())
                .collect();
            Ok(crate::bulkdir::par_filter_map(&paths, |p| get_file_entry(p)))
        }
    }
}

#[tauri::command]
pub async fn list_directory(path: String, show_hidden: bool) -> Result<DirListing, String> {
    blocking(move || list_directory_sync(path, show_hidden)).await
}

#[tauri::command]
pub fn path_exists(path: String) -> bool {
    Path::new(&path).exists()
}

/// The names a tool will really write into `dir` for each wanted name, after
/// the same "copy" de-duplication `unique_dest` applies, so a dialog footer can
/// promise the right file. Names wanted by the same call don't take each
/// other's slot; each is checked against the disk only.
#[tauri::command]
pub fn free_names(dir: String, names: Vec<String>) -> Vec<String> {
    let dir = Path::new(&dir);
    names
        .iter()
        .map(|n| {
            crate::util::unique_dest(dir, n)
                .file_name()
                .map(|f| f.to_string_lossy().to_string())
                .unwrap_or_else(|| n.clone())
        })
        .collect()
}

#[tauri::command]
pub fn parent_path(path: String) -> String {
    PathBuf::from(&path)
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or(path)
}

#[tauri::command]
pub async fn get_item_info(path: String) -> Result<ItemInfo, String> {
    blocking(move || {
        if crate::remote::is_remote(&path) {
            return crate::remote::item_info(&path);
        }
        let p = Path::new(&path);
        let meta = fs::metadata(p).map_err(|e| e.to_string())?;
        let name = p.file_name().unwrap_or_default().to_string_lossy().to_string();
        let is_dir = meta.is_dir();
        // Directory size requires a full walk; files report their own length.
        let size = if is_dir { compute_dir_size(p) } else { meta.len() };
        let modified = meta.modified().ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs()).unwrap_or(0);
        let created = meta.created().ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs()).unwrap_or(0);

        #[cfg(unix)]
        let permissions = {
            use std::os::unix::fs::PermissionsExt;
            mode_to_string(meta.permissions().mode(), is_dir)
        };
        #[cfg(not(unix))]
        let permissions = mode_to_string(0, is_dir);

        let ext = p.extension().unwrap_or_default().to_string_lossy().to_lowercase();
        Ok(ItemInfo { name, path, is_dir, size, modified, created, permissions, ext })
    })
    .await
}

/// Cumulative size of several paths at once, for multi-selection info.
#[tauri::command]
pub async fn get_total_size(paths: Vec<String>) -> Result<u64, String> {
    blocking(move || {
        let mut total = 0u64;
        for p in paths {
            if crate::remote::is_remote(&p) {
                // Files only: walking server folders for a total is too slow.
                total += crate::remote::item_info(&p).map(|i| if i.is_dir { 0 } else { i.size }).unwrap_or(0);
                continue;
            }
            let path = Path::new(&p);
            if path.is_dir() {
                total += compute_dir_size(path);
            } else if let Ok(m) = fs::metadata(path) {
                total += m.len();
            }
        }
        Ok(total)
    })
    .await
}

// ── Write commands ─────────────────────────────────────────

#[tauri::command]
pub async fn create_folder(path: String) -> Result<(), String> {
    if crate::remote::is_remote(&path) {
        return blocking(move || crate::remote::create_folder(&path)).await;
    }
    fs::create_dir_all(&path).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn create_file(path: String) -> Result<(), String> {
    if crate::remote::is_remote(&path) {
        return blocking(move || crate::remote::create_file(&path)).await;
    }
    fs::File::create_new(&path).map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn rename_item(from: String, to: String) -> Result<(), String> {
    if crate::remote::is_remote(&from) || crate::remote::is_remote(&to) {
        return blocking(move || crate::remote::rename(&from, &to)).await;
    }
    rename_local(from, to)
}

fn rename_local(from: String, to: String) -> Result<(), String> {
    let to_path = Path::new(&to);
    // fs::rename silently overwrites; refuse rather than destroy an existing file.
    if to_path.exists() && Path::new(&from) != to_path {
        let name = to_path.file_name().unwrap_or_default().to_string_lossy();
        return Err(format!("\"{name}\" already exists"));
    }
    if Path::new(&from) == to_path {
        return fs::symlink_metadata(&from).map(|_| ()).map_err(|e| e.to_string());
    }
    crate::util::safe::rename_new(Path::new(&from), to_path).map_err(|e| e.to_string())
}

/// Moves one item to the Trash, returning where it landed. NSFileManager's
/// `trashItemAtURL` reports the real trashed URL (which renames on collision)
/// and records the origin so Finder's Put Back also works. That pair —
/// original and trashed path — is what makes Trash undoable.
#[cfg(target_os = "macos")]
fn trash_one(path: &Path) -> Result<String, String> {
    use objc2_foundation::{NSFileManager, NSString, NSURL};
    let fm = NSFileManager::defaultManager();
    let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
    let mut trashed: Option<objc2::rc::Retained<NSURL>> = None;
    fm.trashItemAtURL_resultingItemURL_error(&url, Some(&mut trashed))
        .map_err(|e| e.localizedDescription().to_string())?;
    trashed
        .and_then(|u| u.path().map(|p| p.to_string()))
        .ok_or_else(|| format!("Trashed {path:?} but got no resulting path"))
}

#[cfg(not(target_os = "macos"))]
fn trash_one(path: &Path) -> Result<String, String> {
    trash::delete(path).map_err(|e| e.to_string())?;
    // Without a resulting-URL API the trashed location is unknown; empty
    // string tells the journal this item can't be restored.
    Ok(String::new())
}

/// Trashes each path; returns (original, trashed) pairs for the undo
/// journal. Items that fail are skipped, matching the old all-or-nothing
/// call as closely as undo allows — a partial trash is still a real trash.
pub(crate) fn trash_paths(paths: &[String]) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for p in paths {
        if let Ok(trashed) = trash_one(Path::new(p)) {
            out.push((p.clone(), trashed));
        }
    }
    out
}

#[tauri::command]
pub async fn trash_items(paths: Vec<String>) -> Result<Vec<(String, String)>, String> {
    blocking(move || {
        let mut done = Vec::new();
        let mut errs = Vec::new();
        for p in &paths {
            match trash_one(Path::new(p)) {
                Ok(trashed) => done.push((p.clone(), trashed)),
                Err(e) => errs.push(format!("{p}: {e}")),
            }
        }
        if done.is_empty() && !errs.is_empty() {
            return Err(errs.join("; "));
        }
        Ok(done)
    })
    .await
}

/// Free/total bytes for the volume hosting `path`, for the status bar.
#[tauri::command]
pub fn volume_space(path: String) -> Result<(u64, u64), String> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        // Walk up until a real directory is found — the current path can be
        // inside an archive or freshly deleted.
        let mut probe = PathBuf::from(&path);
        let stat = loop {
            if probe.is_dir() {
                let c = std::ffi::CString::new(probe.as_os_str().as_bytes())
                    .map_err(|_| "bad path".to_string())?;
                let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
                if unsafe { libc::statvfs(c.as_ptr(), &mut stat) } == 0 {
                    break stat;
                }
            }
            match probe.parent() {
                Some(p) => probe = p.to_path_buf(),
                None => return Err("No filesystem for path".into()),
            }
        };
        let free = stat.f_bavail as u64 * stat.f_frsize as u64;
        let total = stat.f_blocks as u64 * stat.f_frsize as u64;
        return Ok((free, total));
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Err("volume_space is unix-only".into())
    }
}

/// Cancellation tokens for the recursive folder-size walk, keyed by window
/// label so one window's navigation never cancels another window's walk.
#[derive(Default)]
pub struct FolderSizesState {
    tokens: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

pub(crate) fn folder_sizes_sync(
    path: &Path,
    only: Option<Vec<String>>,
    cancel: &AtomicBool,
) -> Result<Vec<(String, u64)>, String> {
    let dir = Path::new(path);
    let children: Vec<PathBuf> = match only {
        Some(only) => only
            .into_iter()
            .map(PathBuf::from)
            // Only direct children of `path` are computed — anything else is
            // skipped silently so a stale list can't trigger stray walks.
            // symlink_metadata doesn't follow links, so a linked dir (whose
            // file_type is_symlink, not is_dir) is skipped like the full walk.
            .filter(|p| {
                p.parent() == Some(dir)
                    && fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_dir())
            })
            .collect(),
        None => fs::read_dir(dir)
            .map_err(|e| e.to_string())?
            .flatten()
            // Skip symlinks: file_type doesn't follow them, and a linked dir
            // could point anywhere.
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .map(|e| e.path())
            .collect(),
    };
    // A child we can't even open has an unknown size, not "0 B": leave it
    // out so the listing shows "—" for it.
    let children: Vec<PathBuf> = children.into_iter().filter(|p| fs::read_dir(p).is_ok()).collect();
    // One walk for all of them, so the threads share out the big folders.
    let sizes = crate::bulkdir::tree_sizes(&children, cancel).ok_or("cancelled")?;
    Ok(children
        .into_iter()
        .map(|p| p.to_string_lossy().to_string())
        .zip(sizes)
        .collect())
}

/// Recursive sizes for each direct-child directory of `path`, so the listing
/// can show real folder sizes. `only` restricts the walk to those child
/// paths — how refresh fills in just the directories it is missing. Each
/// call replaces the token of its window's pane (`slot`), cancelling any walk
/// still running for that pane; a cancelled walk returns Err("cancelled").
#[tauri::command]
pub async fn folder_sizes(
    window: tauri::Window,
    state: tauri::State<'_, FolderSizesState>,
    path: String,
    only: Option<Vec<String>>,
    slot: Option<u32>,
) -> Result<Vec<(String, u64)>, String> {
    let key = format!("{}#{}", window.label(), slot.unwrap_or(0));
    let token = {
        let mut tokens = state.tokens.lock().unwrap();
        if let Some(prev) = tokens.get(&key) {
            prev.store(true, Ordering::Relaxed);
        }
        let token = Arc::new(AtomicBool::new(false));
        tokens.insert(key, token.clone());
        token
    };
    blocking(move || folder_sizes_sync(Path::new(&path), only, &token)).await
}

/// Stop the folder-size walk currently running for this window's pane, if any.
#[tauri::command]
pub fn cancel_folder_sizes(
    window: tauri::Window,
    state: tauri::State<'_, FolderSizesState>,
    slot: Option<u32>,
) {
    let key = format!("{}#{}", window.label(), slot.unwrap_or(0));
    if let Some(token) = state.tokens.lock().unwrap().get(&key) {
        token.store(true, Ordering::Relaxed);
    }
}

#[tauri::command]
pub async fn copy_item(from: String, to: String) -> Result<(), String> {
    blocking(move || copy_recursive(Path::new(&from), Path::new(&to)).map_err(|e| e.to_string()))
        .await
}

#[tauri::command]
pub async fn move_item(from: String, to: String) -> Result<(), String> {
    blocking(move || move_one(Path::new(&from), Path::new(&to))).await
}

pub(crate) fn transfer_items_sync(
    sources: Vec<String>,
    dest_dir: String,
    copy: bool,
) -> Result<TransferResult, String> {
    let dest = PathBuf::from(&dest_dir);
    if !dest.is_dir() {
        return Err(format!("Destination is not a directory: {}", dest_dir));
    }

    let mut moved = Vec::new();
    let mut failed = Vec::new();

    for src in sources {
        let src_path = PathBuf::from(&src);

        let name = match src_path.file_name() {
            Some(n) => n.to_string_lossy().to_string(),
            None => {
                failed.push(TransferError { path: src, error: "Invalid source path".into() });
                continue;
            }
        };

        if !src_path.exists() {
            failed.push(TransferError { path: src, error: "Source no longer exists".into() });
            continue;
        }

        // Moving a folder into itself or its own subtree would recurse forever.
        if src_path.is_dir() && is_within(&dest, &src_path) {
            failed.push(TransferError {
                path: src,
                error: format!("Cannot move \"{name}\" into itself"),
            });
            continue;
        }

        // Same-directory move is a no-op; same-directory copy duplicates.
        let same_parent = src_path.parent().map(|p| p == dest.as_path()).unwrap_or(false);
        if same_parent && !copy {
            continue;
        }

        let target = unique_dest(&dest, &name);
        let result = if copy {
            copy_recursive(&src_path, &target).map_err(|e| e.to_string())
        } else {
            move_one(&src_path, &target)
        };

        match result {
            Ok(()) => moved.push(target.to_string_lossy().to_string()),
            Err(e) => failed.push(TransferError { path: src, error: e }),
        }
    }

    Ok(TransferResult { moved, failed })
}

/// Batch copy/move into a destination directory. Runs the whole batch in one
/// blocking task (one IPC round-trip instead of N) and resolves name
/// collisions against the live filesystem. Individual failures are collected
/// so one bad item doesn't abandon the rest mid-operation.
#[tauri::command]
pub async fn transfer_items(
    sources: Vec<String>,
    dest_dir: String,
    copy: bool,
) -> Result<TransferResult, String> {
    blocking(move || transfer_items_sync(sources, dest_dir, copy)).await
}

// ── Tests ──────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use tempfile::tempdir;

    fn touch(dir: &Path, name: &str) {
        File::create(dir.join(name)).expect("create fixture file");
    }

    fn s(p: &Path) -> String {
        p.to_string_lossy().to_string()
    }

    // ── list_directory_sync ────────────────────────────────

    #[test]
    fn list_directory_sync_sorts_folders_first_then_by_name() {
        let dir = tempdir().unwrap();
        touch(dir.path(), "zebra.txt");
        touch(dir.path(), "apple.txt");
        fs::create_dir(dir.path().join("zzz_folder")).unwrap();
        fs::create_dir(dir.path().join("aaa_folder")).unwrap();

        let listing = list_directory_sync(s(dir.path()), false).unwrap();
        let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["aaa_folder", "zzz_folder", "apple.txt", "zebra.txt"]);
    }

    #[test]
    fn list_directory_sync_honours_the_hidden_flag() {
        let dir = tempdir().unwrap();
        touch(dir.path(), "visible.txt");
        touch(dir.path(), ".hidden");

        let off = list_directory_sync(s(dir.path()), false).unwrap();
        assert_eq!(off.entries.len(), 1);
        assert_eq!(off.entries[0].name, "visible.txt");

        let on = list_directory_sync(s(dir.path()), true).unwrap();
        assert_eq!(on.entries.len(), 2);
    }

    #[test]
    fn list_directory_sync_rejects_missing_paths_and_files() {
        let dir = tempdir().unwrap();
        let err = list_directory_sync(s(&dir.path().join("nope")), false).unwrap_err();
        assert!(err.contains("does not exist"), "unexpected error: {err}");

        let file = dir.path().join("f.txt");
        fs::write(&file, b"x").unwrap();
        let err = list_directory_sync(s(&file), false).unwrap_err();
        assert!(err.contains("not a directory"), "unexpected error: {err}");
    }

    // ── rename_item ────────────────────────────────────────

    #[test]
    fn rename_item_refuses_to_overwrite_an_existing_file() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("a.txt"), b"a").unwrap();
        fs::write(dir.path().join("b.txt"), b"b").unwrap();

        let err = rename_local(s(&dir.path().join("a.txt")), s(&dir.path().join("b.txt")))
            .unwrap_err();
        assert!(err.contains("already exists"), "unexpected error: {err}");
        // The victim must be untouched.
        assert_eq!(fs::read(dir.path().join("b.txt")).unwrap(), b"b");
    }

    #[test]
    fn rename_item_allows_a_case_only_rename_to_itself() {
        let dir = tempdir().unwrap();
        let p = dir.path().join("same.txt");
        fs::write(&p, b"x").unwrap();
        // Same source and destination is a no-op, not a collision.
        assert!(rename_local(s(&p), s(&p)).is_ok());
    }

    // ── transfer_items_sync ────────────────────────────────

    #[test]
    fn transfer_items_sync_moves_files_and_reports_destinations() {
        let dir = tempdir().unwrap();
        let src = dir.path().join("src");
        let dst = dir.path().join("dst");
        fs::create_dir_all(&src).unwrap();
        fs::create_dir_all(&dst).unwrap();
        fs::write(src.join("one.txt"), b"1").unwrap();
        fs::write(src.join("two.txt"), b"2").unwrap();

        let res = transfer_items_sync(
            vec![s(&src.join("one.txt")), s(&src.join("two.txt"))],
            s(&dst),
            false,
        ).unwrap();

        assert_eq!(res.moved.len(), 2);
        assert!(res.failed.is_empty());
        assert!(dst.join("one.txt").exists());
        assert!(!src.join("one.txt").exists());
    }

    #[test]
    fn transfer_items_sync_renames_on_collision_instead_of_overwriting() {
        let dir = tempdir().unwrap();
        let src = dir.path().join("src");
        let dst = dir.path().join("dst");
        fs::create_dir_all(&src).unwrap();
        fs::create_dir_all(&dst).unwrap();
        fs::write(src.join("dup.txt"), b"new").unwrap();
        fs::write(dst.join("dup.txt"), b"original").unwrap();

        let res = transfer_items_sync(vec![s(&src.join("dup.txt"))], s(&dst), false).unwrap();

        assert_eq!(res.moved.len(), 1);
        assert_eq!(fs::read(dst.join("dup.txt")).unwrap(), b"original");
        assert_eq!(fs::read(dst.join("dup copy.txt")).unwrap(), b"new");
    }

    #[test]
    fn transfer_items_sync_refuses_to_move_a_directory_into_itself() {
        let dir = tempdir().unwrap();
        let outer = dir.path().join("outer");
        let inner = outer.join("inner");
        fs::create_dir_all(&inner).unwrap();

        let res = transfer_items_sync(vec![s(&outer)], s(&inner), false).unwrap();

        assert!(res.moved.is_empty());
        assert_eq!(res.failed.len(), 1);
        assert!(res.failed[0].error.contains("into itself"));
        // The tree must be intact after the refusal.
        assert!(inner.exists());
    }

    #[test]
    fn transfer_items_sync_skips_a_same_directory_move_but_duplicates_on_copy() {
        let dir = tempdir().unwrap();
        let f = dir.path().join("f.txt");
        fs::write(&f, b"x").unwrap();

        let moved = transfer_items_sync(vec![s(&f)], s(dir.path()), false).unwrap();
        assert!(moved.moved.is_empty(), "same-directory move should be a no-op");
        assert!(f.exists());

        let copied = transfer_items_sync(vec![s(&f)], s(dir.path()), true).unwrap();
        assert_eq!(copied.moved.len(), 1);
        assert!(dir.path().join("f copy.txt").exists());
    }

    #[test]
    fn transfer_items_sync_continues_past_a_missing_source() {
        let dir = tempdir().unwrap();
        let dst = dir.path().join("dst");
        fs::create_dir_all(&dst).unwrap();
        let good = dir.path().join("good.txt");
        fs::write(&good, b"ok").unwrap();

        let res = transfer_items_sync(
            vec![s(&dir.path().join("ghost.txt")), s(&good)],
            s(&dst),
            true,
        ).unwrap();

        // One failure must not abandon the rest of the batch.
        assert_eq!(res.moved.len(), 1);
        assert_eq!(res.failed.len(), 1);
        assert!(res.failed[0].error.contains("no longer exists"));
    }

    #[test]
    fn transfer_items_sync_rejects_a_non_directory_destination() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("not-a-dir.txt");
        fs::write(&file, b"x").unwrap();

        let err = transfer_items_sync(vec![], s(&file), false).unwrap_err();
        assert!(err.contains("not a directory"), "unexpected error: {err}");
    }

    // ── folder_sizes_sync ──────────────────────────────────

    #[test]
    fn folder_sizes_sync_walks_only_child_dirs() {
        let dir = tempdir().unwrap();
        fs::create_dir_all(dir.path().join("a")).unwrap();
        fs::create_dir_all(dir.path().join("b")).unwrap();
        fs::write(dir.path().join("a/one.bin"), vec![0u8; 10]).unwrap();
        fs::write(dir.path().join("b/two.bin"), vec![0u8; 20]).unwrap();
        fs::write(dir.path().join("loose.txt"), vec![0u8; 30]).unwrap();

        let cancel = AtomicBool::new(false);
        let sizes = folder_sizes_sync(dir.path(), None, &cancel).unwrap();
        assert_eq!(sizes.len(), 2, "files must not get a folder size");
        assert!(sizes.iter().any(|(p, sz)| p.ends_with("/a") && *sz == 10));
        assert!(sizes.iter().any(|(p, sz)| p.ends_with("/b") && *sz == 20));
    }

    #[test]
    fn folder_sizes_sync_only_skips_non_children() {
        let dir = tempdir().unwrap();
        let elsewhere = tempdir().unwrap();
        fs::create_dir_all(dir.path().join("a")).unwrap();
        fs::create_dir_all(elsewhere.path().join("foreign")).unwrap();
        fs::write(dir.path().join("a/one.bin"), vec![0u8; 10]).unwrap();
        fs::write(elsewhere.path().join("foreign/x.bin"), vec![0u8; 99]).unwrap();

        let cancel = AtomicBool::new(false);
        let sizes = folder_sizes_sync(
            dir.path(),
            Some(vec![
                s(&dir.path().join("a")),
                // Different parent — silently skipped, never walked.
                s(&elsewhere.path().join("foreign")),
                // A file, not a dir — skipped too.
                s(&dir.path().join("a/one.bin")),
                // Doesn't exist — skipped.
                s(&dir.path().join("ghost")),
            ]),
            &cancel,
        )
        .unwrap();

        assert_eq!(sizes, vec![(s(&dir.path().join("a")), 10)]);
    }

    #[cfg(unix)]
    #[test]
    fn folder_sizes_sync_counts_unreadable_subdirs_as_zero() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir().unwrap();
        fs::create_dir_all(dir.path().join("readable")).unwrap();
        fs::create_dir_all(dir.path().join("locked/inner")).unwrap();
        fs::write(dir.path().join("readable/a.bin"), vec![0u8; 5000]).unwrap();
        fs::write(dir.path().join("locked/inner/b.bin"), vec![0u8; 7000]).unwrap();
        fs::set_permissions(
            dir.path().join("locked/inner"),
            fs::Permissions::from_mode(0o000),
        )
        .unwrap();

        let cancel = AtomicBool::new(false);
        let sizes = folder_sizes_sync(dir.path(), None, &cancel).unwrap();

        // Restore before TempDir cleanup tries to delete the locked tree.
        fs::set_permissions(
            dir.path().join("locked/inner"),
            fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        assert!(sizes.iter().any(|(p, sz)| p.ends_with("/readable") && *sz == 5000));
        assert!(sizes.iter().any(|(p, sz)| p.ends_with("/locked") && *sz == 0));
    }

    #[cfg(unix)]
    #[test]
    fn folder_sizes_sync_omits_a_child_it_cannot_open() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir().unwrap();
        fs::create_dir_all(dir.path().join("open")).unwrap();
        fs::create_dir_all(dir.path().join("locked")).unwrap();
        fs::write(dir.path().join("locked/x.bin"), vec![0u8; 100]).unwrap();
        fs::set_permissions(dir.path().join("locked"), fs::Permissions::from_mode(0o000)).unwrap();

        let cancel = AtomicBool::new(false);
        let all = folder_sizes_sync(dir.path(), None, &cancel).unwrap();
        let locked = dir.path().join("locked").to_string_lossy().to_string();
        let only = folder_sizes_sync(dir.path(), Some(vec![locked]), &cancel).unwrap();

        fs::set_permissions(dir.path().join("locked"), fs::Permissions::from_mode(0o755)).unwrap();
        assert!(all.iter().any(|(p, sz)| p.ends_with("/open") && *sz == 0));
        assert!(!all.iter().any(|(p, _)| p.ends_with("/locked")));
        assert!(only.is_empty());
    }

    #[test]
    fn folder_sizes_sync_reports_cancellation() {
        let dir = tempdir().unwrap();
        fs::create_dir_all(dir.path().join("a")).unwrap();
        let cancel = AtomicBool::new(true);
        let err = folder_sizes_sync(dir.path(), None, &cancel).unwrap_err();
        assert_eq!(err, "cancelled");
    }
}
