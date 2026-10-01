//! Filesystem helpers shared by the command modules. Nothing here is a
//! `#[tauri::command]`; these are the pure-ish building blocks the commands
//! compose, which also makes them directly unit-testable.

use crate::models::FileEntry;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

/// Run blocking filesystem work on the blocking pool instead of the main
/// thread, so a slow directory or a large copy never freezes the UI.
pub async fn blocking<T, F>(f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("task failed: {e}"))?
}

pub fn dirs_home() -> String {
    std::env::var("HOME").unwrap_or_else(|_| "/".to_string())
}

/// Seconds since the Unix epoch for a file's mtime, or 0 when the platform or
/// filesystem doesn't report one. Used both for display and as the token for
/// save conflict detection.
pub fn mtime_secs(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Builds a `FileEntry` from a path, resolving symlinks for size and type
/// while still reporting the link itself. Returns `None` only when the path
/// has no readable metadata at all.
pub fn get_file_entry(path: &Path) -> Option<FileEntry> {
    let metadata = fs::symlink_metadata(path).ok()?;
    let name = path.file_name()?.to_string_lossy().to_string();
    let is_symlink = metadata.file_type().is_symlink();

    // For symlinks prefer the target's metadata, but fall back to the link's
    // own so a broken link still appears in the listing.
    let real_meta = if is_symlink {
        fs::metadata(path).unwrap_or(metadata)
    } else {
        metadata
    };

    let is_dir = real_meta.is_dir();
    let size = if is_dir { 0 } else { real_meta.len() };
    let modified = real_meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);

    // Lowercased so the frontend's extension→type map can be keyed consistently.
    let ext = if is_dir {
        String::new()
    } else {
        path.extension()
            .unwrap_or_default()
            .to_string_lossy()
            .to_lowercase()
    };

    Some(FileEntry {
        name,
        path: path.to_string_lossy().to_string(),
        is_dir,
        size,
        modified,
        ext,
        is_hidden: path
            .file_name()
            .map(|n| n.to_string_lossy().starts_with('.'))
            .unwrap_or(false),
        is_symlink,
    })
}

pub fn copy_recursive(src: &Path, dst: &Path) -> io::Result<()> {
    if src.is_dir() {
        fs::create_dir_all(dst)?;
        for entry in fs::read_dir(src)? {
            let entry = entry?;
            copy_recursive(&entry.path(), &dst.join(entry.file_name()))?;
        }
    } else {
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::copy(src, dst)?;
    }
    Ok(())
}

/// Sums the sizes of every file beneath `path`. Unreadable subtrees contribute
/// zero rather than failing the whole computation. Symlinked directories are
/// counted at zero — following them would recurse into cycles and count
/// remote volumes the link merely points at.
pub fn compute_dir_size(path: &Path) -> u64 {
    let mut total = 0u64;
    if let Ok(rd) = fs::read_dir(path) {
        for entry in rd.flatten() {
            // file_type() doesn't follow symlinks, unlike Path::is_dir().
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_dir() {
                total += compute_dir_size(&entry.path());
            } else if let Ok(m) = entry.metadata() {
                total += m.len();
            }
        }
    }
    total
}

#[cfg(unix)]
pub fn mode_to_string(mode: u32, is_dir: bool) -> String {
    let type_char = if is_dir { 'd' } else { '-' };
    let rwx = [
        (0o400, 'r'), (0o200, 'w'), (0o100, 'x'),
        (0o040, 'r'), (0o020, 'w'), (0o010, 'x'),
        (0o004, 'r'), (0o002, 'w'), (0o001, 'x'),
    ];
    let mut s = String::with_capacity(10);
    s.push(type_char);
    for (bit, c) in rwx {
        s.push(if mode & bit != 0 { c } else { '-' });
    }
    s
}

#[cfg(not(unix))]
pub fn mode_to_string(_mode: u32, is_dir: bool) -> String {
    if is_dir { "drwxr-xr-x".into() } else { "-rw-r--r--".into() }
}

/// Pick a non-colliding destination name, Finder-style ("file copy.txt",
/// "file copy 2.txt"). Done in Rust so it stays correct against the real
/// filesystem rather than a possibly-stale listing in the UI.
pub fn unique_dest(dir: &Path, name: &str) -> PathBuf {
    let candidate = dir.join(name);
    if !candidate.exists() {
        return candidate;
    }
    // A leading dot belongs to the name, not an extension, so ".env" must not
    // become " copy.env".
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    for n in 1..10_000 {
        let suffix = if n == 1 {
            " copy".to_string()
        } else {
            format!(" copy {n}")
        };
        let candidate = dir.join(format!("{stem}{suffix}{ext}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    dir.join(name)
}

/// Reject a move that would place a directory inside itself, which would
/// otherwise recurse until the disk fills.
pub fn is_within(child: &Path, ancestor: &Path) -> bool {
    child == ancestor || child.starts_with(ancestor)
}

/// Move a single path, falling back to copy-then-delete across devices where
/// `rename` cannot work.
pub fn move_one(from: &Path, to: &Path) -> Result<(), String> {
    if fs::rename(from, to).is_ok() {
        return Ok(());
    }
    copy_recursive(from, to).map_err(|e| e.to_string())?;
    if from.is_dir() {
        fs::remove_dir_all(from).map_err(|e| e.to_string())
    } else {
        fs::remove_file(from).map_err(|e| e.to_string())
    }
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

    // ── unique_dest ────────────────────────────────────────

    #[test]
    fn unique_dest_keeps_name_when_free() {
        let dir = tempdir().unwrap();
        assert_eq!(unique_dest(dir.path(), "notes.txt"), dir.path().join("notes.txt"));
    }

    #[test]
    fn unique_dest_appends_copy_on_first_collision() {
        let dir = tempdir().unwrap();
        touch(dir.path(), "notes.txt");
        assert_eq!(unique_dest(dir.path(), "notes.txt"), dir.path().join("notes copy.txt"));
    }

    #[test]
    fn unique_dest_numbers_subsequent_collisions() {
        let dir = tempdir().unwrap();
        touch(dir.path(), "notes.txt");
        touch(dir.path(), "notes copy.txt");
        assert_eq!(unique_dest(dir.path(), "notes.txt"), dir.path().join("notes copy 2.txt"));

        touch(dir.path(), "notes copy 2.txt");
        assert_eq!(unique_dest(dir.path(), "notes.txt"), dir.path().join("notes copy 3.txt"));
    }

    #[test]
    fn unique_dest_preserves_extension_position() {
        let dir = tempdir().unwrap();
        touch(dir.path(), "archive.tar.gz");
        assert_eq!(
            unique_dest(dir.path(), "archive.tar.gz"),
            dir.path().join("archive.tar copy.gz")
        );
    }

    #[test]
    fn unique_dest_handles_name_without_extension() {
        let dir = tempdir().unwrap();
        touch(dir.path(), "Makefile");
        assert_eq!(unique_dest(dir.path(), "Makefile"), dir.path().join("Makefile copy"));
    }

    #[test]
    fn unique_dest_treats_leading_dot_as_part_of_the_name() {
        let dir = tempdir().unwrap();
        touch(dir.path(), ".env");
        assert_eq!(unique_dest(dir.path(), ".env"), dir.path().join(".env copy"));
    }

    #[test]
    fn unique_dest_works_for_directories() {
        let dir = tempdir().unwrap();
        fs::create_dir(dir.path().join("build")).unwrap();
        assert_eq!(unique_dest(dir.path(), "build"), dir.path().join("build copy"));
    }

    // ── is_within ──────────────────────────────────────────

    #[test]
    fn is_within_detects_identical_paths() {
        assert!(is_within(Path::new("/a/b"), Path::new("/a/b")));
    }

    #[test]
    fn is_within_detects_descendants() {
        assert!(is_within(Path::new("/a/b/c"), Path::new("/a/b")));
        assert!(is_within(Path::new("/a/b/c/d/e"), Path::new("/a")));
    }

    #[test]
    fn is_within_rejects_siblings_and_ancestors() {
        assert!(!is_within(Path::new("/a/b"), Path::new("/a/c")));
        assert!(!is_within(Path::new("/a"), Path::new("/a/b")));
    }

    #[test]
    fn is_within_does_not_match_on_name_prefix_alone() {
        // "/a/bcd" starts with the string "/a/b" but is not inside "/a/b".
        assert!(!is_within(Path::new("/a/bcd"), Path::new("/a/b")));
    }

    // ── mode_to_string ─────────────────────────────────────

    #[cfg(unix)]
    #[test]
    fn mode_to_string_renders_common_modes() {
        assert_eq!(mode_to_string(0o755, true), "drwxr-xr-x");
        assert_eq!(mode_to_string(0o644, false), "-rw-r--r--");
        assert_eq!(mode_to_string(0o777, false), "-rwxrwxrwx");
        assert_eq!(mode_to_string(0o000, false), "----------");
    }

    // ── copy_recursive ─────────────────────────────────────

    #[test]
    fn copy_recursive_duplicates_a_nested_tree() {
        let dir = tempdir().unwrap();
        let src = dir.path().join("src");
        fs::create_dir_all(src.join("nested")).unwrap();
        fs::write(src.join("top.txt"), b"top").unwrap();
        fs::write(src.join("nested/deep.txt"), b"deep").unwrap();

        let dst = dir.path().join("dst");
        copy_recursive(&src, &dst).unwrap();

        assert_eq!(fs::read(dst.join("top.txt")).unwrap(), b"top");
        assert_eq!(fs::read(dst.join("nested/deep.txt")).unwrap(), b"deep");
        assert!(src.join("top.txt").exists(), "source must survive a copy");
    }

    #[test]
    fn copy_recursive_creates_missing_parent_directories() {
        let dir = tempdir().unwrap();
        let src = dir.path().join("file.txt");
        fs::write(&src, b"data").unwrap();

        let dst = dir.path().join("a/b/c/file.txt");
        copy_recursive(&src, &dst).unwrap();
        assert_eq!(fs::read(dst).unwrap(), b"data");
    }

    // ── compute_dir_size ───────────────────────────────────

    #[test]
    fn compute_dir_size_sums_nested_files() {
        let dir = tempdir().unwrap();
        fs::create_dir_all(dir.path().join("a/b")).unwrap();
        fs::write(dir.path().join("a/one.bin"), vec![0u8; 100]).unwrap();
        fs::write(dir.path().join("a/b/two.bin"), vec![0u8; 250]).unwrap();

        assert_eq!(compute_dir_size(&dir.path().join("a")), 350);
    }

    #[test]
    fn compute_dir_size_is_zero_for_empty_and_unreadable() {
        let dir = tempdir().unwrap();
        let empty = dir.path().join("empty");
        fs::create_dir(&empty).unwrap();
        assert_eq!(compute_dir_size(&empty), 0);
        assert_eq!(compute_dir_size(&dir.path().join("nope")), 0);
    }

    // ── get_file_entry ─────────────────────────────────────

    #[test]
    fn get_file_entry_reports_metadata_for_a_file() {
        let dir = tempdir().unwrap();
        let p = dir.path().join("Report.PDF");
        fs::write(&p, vec![0u8; 42]).unwrap();

        let e = get_file_entry(&p).expect("entry");
        assert_eq!(e.name, "Report.PDF");
        assert!(!e.is_dir);
        assert_eq!(e.size, 42);
        assert_eq!(e.ext, "pdf", "extension should be lowercased");
        assert!(!e.is_hidden);
        assert!(!e.is_symlink);
        assert!(e.modified > 0);
    }

    #[test]
    fn get_file_entry_reports_directories_with_zero_size_and_no_extension() {
        let dir = tempdir().unwrap();
        let p = dir.path().join("my.folder");
        fs::create_dir(&p).unwrap();

        let e = get_file_entry(&p).expect("entry");
        assert!(e.is_dir);
        assert_eq!(e.size, 0);
        assert_eq!(e.ext, "");
    }

    #[test]
    fn get_file_entry_flags_dotfiles_as_hidden() {
        let dir = tempdir().unwrap();
        let p = dir.path().join(".gitignore");
        fs::write(&p, b"target").unwrap();
        assert!(get_file_entry(&p).expect("entry").is_hidden);
    }

    #[cfg(unix)]
    #[test]
    fn get_file_entry_follows_symlinks_but_flags_them() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("real.txt");
        fs::write(&target, vec![0u8; 7]).unwrap();
        let link = dir.path().join("link.txt");
        std::os::unix::fs::symlink(&target, &link).unwrap();

        let e = get_file_entry(&link).expect("entry");
        assert!(e.is_symlink);
        assert_eq!(e.size, 7, "size should come from the target");
        assert!(!e.is_dir);
    }

    #[cfg(unix)]
    #[test]
    fn get_file_entry_survives_a_broken_symlink() {
        let dir = tempdir().unwrap();
        let link = dir.path().join("dangling");
        std::os::unix::fs::symlink(dir.path().join("missing"), &link).unwrap();

        // Must degrade to link metadata rather than returning None, otherwise
        // broken links would silently vanish from directory listings.
        let e = get_file_entry(&link).expect("entry for broken symlink");
        assert!(e.is_symlink);
        assert!(!e.is_dir);
    }

    // ── move_one ───────────────────────────────────────────

    #[test]
    fn move_one_relocates_a_file_and_removes_the_source() {
        let dir = tempdir().unwrap();
        let from = dir.path().join("a.txt");
        fs::write(&from, b"payload").unwrap();
        fs::create_dir(dir.path().join("sub")).unwrap();
        let to = dir.path().join("sub/b.txt");

        move_one(&from, &to).unwrap();
        assert!(!from.exists());
        assert_eq!(fs::read(&to).unwrap(), b"payload");
    }

    #[test]
    fn move_one_relocates_a_directory_tree() {
        let dir = tempdir().unwrap();
        let from = dir.path().join("tree");
        fs::create_dir_all(from.join("inner")).unwrap();
        fs::write(from.join("inner/f.txt"), b"deep").unwrap();

        let to = dir.path().join("moved");
        move_one(&from, &to).unwrap();
        assert!(!from.exists());
        assert_eq!(fs::read(to.join("inner/f.txt")).unwrap(), b"deep");
    }
}
