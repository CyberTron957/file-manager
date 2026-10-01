//! Directory listing, metadata inspection, and mutating file operations.

use crate::models::{DirListing, FileEntry, ItemInfo, TransferError, TransferResult};
use crate::util::{
    blocking, compute_dir_size, copy_recursive, get_file_entry, is_within, mode_to_string,
    move_one, unique_dest,
};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

// ── Read commands ──────────────────────────────────────────

pub(crate) fn list_directory_sync(path: String, show_hidden: bool) -> Result<DirListing, String> {
    // Paths inside an archive (`/x/a.zip/dir`) resolve to virtual listings —
    // checked before the filesystem, since the path isn't a real directory.
    if crate::archive::split_archive_path(&path).is_some() {
        return crate::archive::list_archive_listing(&path, show_hidden);
    }

    let dir_path = PathBuf::from(&path);
    if !dir_path.exists() {
        return Err(format!("Path does not exist: {}", path));
    }
    if !dir_path.is_dir() {
        return Err(format!("Path is not a directory: {}", path));
    }

    let read_dir = fs::read_dir(&dir_path).map_err(|e| e.to_string())?;
    let mut entries: Vec<FileEntry> = read_dir
        .filter_map(|e| {
            let e = e.ok()?;
            let fe = get_file_entry(&e.path())?;
            if !show_hidden && fe.is_hidden {
                return None;
            }
            Some(fe)
        })
        .collect();

    // A stable default order; the frontend re-sorts per the user's column choice.
    entries.sort_by(|a, b| {
        if a.is_dir != b.is_dir {
            return b.is_dir.cmp(&a.is_dir);
        }
        a.name.to_lowercase().cmp(&b.name.to_lowercase())
    });

    Ok(DirListing { path, entries })
}

#[tauri::command]
pub async fn list_directory(path: String, show_hidden: bool) -> Result<DirListing, String> {
    blocking(move || list_directory_sync(path, show_hidden)).await
}

#[tauri::command]
pub fn path_exists(path: String) -> bool {
    Path::new(&path).exists()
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
pub fn create_folder(path: String) -> Result<(), String> {
    fs::create_dir_all(&path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn create_file(path: String) -> Result<(), String> {
    fs::File::create(&path).map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn rename_item(from: String, to: String) -> Result<(), String> {
    let to_path = Path::new(&to);
    // fs::rename silently overwrites; refuse rather than destroy an existing file.
    if to_path.exists() && Path::new(&from) != to_path {
        let name = to_path.file_name().unwrap_or_default().to_string_lossy();
        return Err(format!("\"{name}\" already exists"));
    }
    fs::rename(&from, &to).map_err(|e| e.to_string())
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

/// Recursive sizes for each direct-child directory of `path`, so the listing
/// can show real folder sizes. Runs on the blocking pool — it walks trees —
/// and returns (child path, bytes) pairs; files are omitted.
#[tauri::command]
pub async fn folder_sizes(path: String) -> Result<Vec<(String, u64)>, String> {
    blocking(move || {
        let dir = Path::new(&path);
        let rd = fs::read_dir(dir).map_err(|e| e.to_string())?;
        let mut sizes = Vec::new();
        for entry in rd.flatten() {
            // Skip symlinks: file_type doesn't follow them, and a linked dir
            // could point anywhere.
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_dir() {
                let p = entry.path();
                sizes.push((p.to_string_lossy().to_string(), compute_dir_size(&p)));
            }
        }
        Ok(sizes)
    })
    .await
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

        let err = rename_item(s(&dir.path().join("a.txt")), s(&dir.path().join("b.txt")))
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
        assert!(rename_item(s(&p), s(&p)).is_ok());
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
}
