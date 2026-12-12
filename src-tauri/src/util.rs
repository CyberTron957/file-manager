//! Filesystem helpers shared by the command modules. Nothing here is a
//! `#[tauri::command]`; these are the pure-ish building blocks the commands
//! compose, which also makes them directly unit-testable.

pub(crate) mod safe;

use crate::models::FileEntry;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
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
    let secs = |t: io::Result<std::time::SystemTime>| {
        t.ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0)
    };
    let modified = secs(real_meta.modified());
    let created = secs(real_meta.created());
    let added = date_added(path);
    let opened = last_opened(path);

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
        created,
        added,
        opened,
        ext,
        is_hidden: path
            .file_name()
            .map(|n| n.to_string_lossy().starts_with('.'))
            .unwrap_or(false),
        is_symlink,
        tags: crate::fstools::read_tags(path),
    })
}

/// The listing row for one entry of a bulk folder read
/// ([`crate::bulkdir::read_dir`]). The read already holds the type, size and
/// dates, so only the Finder extras (last opened, tags) cost a call each. A
/// link is looked up on its own, since its row describes what it points to.
pub fn file_entry_from_bulk(dir: &Path, e: &crate::bulkdir::Entry) -> Option<FileEntry> {
    use crate::bulkdir::Kind;
    let path = dir.join(&e.name);
    if e.kind == Kind::Symlink {
        return get_file_entry(&path);
    }
    let name = e.name.to_string_lossy().to_string();
    let is_dir = e.kind == Kind::Dir;
    let ext = if is_dir {
        String::new()
    } else {
        path.extension().unwrap_or_default().to_string_lossy().to_lowercase()
    };
    Some(FileEntry {
        is_hidden: name.starts_with('.'),
        opened: last_opened(&path),
        tags: crate::fstools::read_tags(&path),
        path: path.to_string_lossy().to_string(),
        name,
        is_dir,
        size: e.size,
        modified: e.modified,
        created: e.created,
        added: e.added,
        ext,
        is_symlink: false,
    })
}

/// Finder's "Date Added": when the item was moved or copied into its current
/// folder (APFS/HFS+ keep it as `ATTR_CMN_ADDEDTIME`). 0 when the volume
/// doesn't record it.
#[cfg(target_os = "macos")]
pub fn date_added(path: &Path) -> u64 {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c) = std::ffi::CString::new(path.as_os_str().as_bytes()) else { return 0 };
    let mut list = libc::attrlist {
        bitmapcount: libc::ATTR_BIT_MAP_COUNT,
        reserved: 0,
        commonattr: libc::ATTR_CMN_ADDEDTIME,
        volattr: 0,
        dirattr: 0,
        fileattr: 0,
        forkattr: 0,
    };
    // u32 length, then the timespec (only present when the volume has it).
    let mut buf = [0u8; 4 + std::mem::size_of::<libc::timespec>()];
    let rc = unsafe {
        libc::getattrlist(
            c.as_ptr(),
            &mut list as *mut _ as *mut libc::c_void,
            buf.as_mut_ptr() as *mut libc::c_void,
            buf.len(),
            0,
        )
    };
    if rc != 0 {
        return 0;
    }
    let len = u32::from_ne_bytes(buf[..4].try_into().unwrap()) as usize;
    if len < buf.len() {
        return 0;
    }
    let ts: libc::timespec = unsafe { std::ptr::read_unaligned(buf[4..].as_ptr() as *const _) };
    ts.tv_sec.max(0) as u64
}

#[cfg(not(target_os = "macos"))]
pub fn date_added(_path: &Path) -> u64 {
    0
}

/// Finder's "Date Last Opened": Launch Services stamps the
/// `com.apple.lastuseddate#PS` xattr (a timespec, seconds first) whenever an
/// app opens the file; Spotlight's `kMDItemLastUsedDate` is read from it.
/// 0 when the file hasn't been opened since it arrived.
#[cfg(target_os = "macos")]
pub fn last_opened(path: &Path) -> u64 {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c) = std::ffi::CString::new(path.as_os_str().as_bytes()) else { return 0 };
    let mut buf = [0u8; 16];
    let n = unsafe {
        libc::getxattr(
            c.as_ptr(),
            c"com.apple.lastuseddate#PS".as_ptr(),
            buf.as_mut_ptr() as *mut libc::c_void,
            buf.len(),
            0,
            0,
        )
    };
    if n < 8 {
        return 0;
    }
    i64::from_le_bytes(buf[..8].try_into().unwrap()).max(0) as u64
}

/// A string's UTF-16 units, read as they are. objc2's `to_string()` asks
/// for UTF-8, which text taken from PDFs can't always be (a lone surrogate);
/// macOS then returns NULL and objc2 aborts the whole app.
#[cfg(target_os = "macos")]
pub fn ns_utf16(s: &objc2_foundation::NSString) -> Vec<u16> {
    let n = s.length();
    let mut units = vec![0u16; n];
    if let Some(buf) = std::ptr::NonNull::new(units.as_mut_ptr()) {
        // SAFETY: the buffer holds exactly `length` UTF-16 units.
        unsafe { s.getCharacters(buf) };
    }
    units
}

/// The string as Rust text; anything that isn't valid becomes U+FFFD.
#[cfg(target_os = "macos")]
pub fn ns_text(s: &objc2_foundation::NSString) -> String {
    String::from_utf16_lossy(&ns_utf16(s))
}

#[cfg(not(target_os = "macos"))]
pub fn last_opened(_path: &Path) -> u64 {
    0
}

pub fn copy_recursive(src: &Path, dst: &Path) -> io::Result<()> {
    crate::transfer::transfer_new(src, dst, true).map_err(io::Error::other)
}

/// Sums the sizes of every file beneath `path`. Unreadable subtrees contribute
/// zero rather than failing the whole computation. Symlinked directories are
/// counted at zero — following them would recurse into cycles and count
/// remote volumes the link merely points at.
pub fn compute_dir_size(path: &Path) -> u64 {
    dir_size_cancellable(path, &AtomicBool::new(false)).unwrap_or(0)
}

/// Same walk as [`compute_dir_size`] but stops once `cancel` is set and
/// returns `None` — used when navigating away makes an in-progress
/// folder-size computation worthless. The walk itself is
/// [`crate::bulkdir::tree_sizes`]: bulk reads, several threads.
pub fn dir_size_cancellable(path: &Path, cancel: &AtomicBool) -> Option<u64> {
    crate::bulkdir::tree_sizes(&[path.to_path_buf()], cancel).map(|t| t[0])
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
    match safe::rename_new(from, to) {
        Ok(()) => Ok(()),
        Err(e) if e.raw_os_error() == Some(libc::EXDEV) => {
            crate::transfer::transfer_new(from, to, false)
        }
        Err(e) => Err(e.to_string()),
    }
}

// ── Tests ──────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    /// PDF text can hold a lone surrogate, which has no UTF-8 form. Reading
    /// it must give a replacement character, not abort the app.
    #[cfg(target_os = "macos")]
    #[test]
    fn reads_strings_that_have_no_utf8_form() {
        use objc2::{msg_send, rc::Retained, ClassType};
        use objc2_foundation::NSString;
        let units: [u16; 4] = [0x0041, 0xD83D, 0x0042, 0x00E9]; // A, lone high surrogate, B, é
        let s: Retained<NSString> =
            unsafe { msg_send![NSString::class(), stringWithCharacters: units.as_ptr(), length: units.len()] };
        assert_eq!(ns_utf16(&s), units);
        assert_eq!(ns_text(&s), "A\u{FFFD}B\u{e9}");
        let empty = NSString::from_str("");
        assert_eq!(ns_text(&empty), "");
    }

    use super::*;
    use std::fs::File;
    use std::sync::atomic::Ordering;
    use tempfile::tempdir;

    fn touch(dir: &Path, name: &str) {
        File::create(dir.join(name)).expect("create fixture file");
    }

    // ── get_file_entry dates ───────────────────────────────

    #[test]
    fn entry_reports_created_and_added_dates() {
        let dir = tempdir().unwrap();
        touch(dir.path(), "a.txt");
        let e = get_file_entry(&dir.path().join("a.txt")).unwrap();
        let now = std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs();
        assert!(e.created > 0 && e.created <= now + 1, "created = {}", e.created);
        #[cfg(target_os = "macos")]
        assert!(e.added > 0 && e.added <= now + 1, "added = {}", e.added);
    }

    #[test]
    fn date_added_is_zero_for_missing_paths() {
        assert_eq!(date_added(Path::new("/definitely/not/here")), 0);
    }

    // ── unique_dest ────────────────────────────────────────

    #[test]
    #[cfg(target_os = "macos")]
    fn last_opened_reads_the_launch_services_stamp() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("a.txt");
        std::fs::write(&f, "x").unwrap();
        assert_eq!(last_opened(&f), 0);
        // 2026-07-05 17:22:51 UTC, as Launch Services writes it.
        let stamp = [0xEB, 0x92, 0x4A, 0x6A, 0, 0, 0, 0, 0x0D, 0x40, 0x35, 0x34, 0, 0, 0, 0];
        let st = std::process::Command::new("xattr")
            .args(["-wx", "com.apple.lastuseddate#PS", &stamp.iter().map(|b| format!("{b:02x}")).collect::<String>()])
            .arg(&f)
            .status()
            .unwrap();
        assert!(st.success());
        assert_eq!(last_opened(&f), 1_783_272_171);
        assert_eq!(get_file_entry(&f).unwrap().opened, 1_783_272_171);
    }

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

    // ── dir_size_cancellable ───────────────────────────────

    #[cfg(unix)]
    #[test]
    fn dir_size_cancellable_sums_nested_files() {
        let dir = tempdir().unwrap();
        fs::create_dir_all(dir.path().join("a/b")).unwrap();
        fs::write(dir.path().join("a/one.bin"), vec![0u8; 100]).unwrap();
        fs::write(dir.path().join("a/b/two.bin"), vec![0u8; 250]).unwrap();
        // A symlinked dir is not recursed into, same as compute_dir_size.
        fs::create_dir(dir.path().join("real")).unwrap();
        fs::write(dir.path().join("real/in.bin"), vec![0u8; 7]).unwrap();
        std::os::unix::fs::symlink(dir.path().join("real"), dir.path().join("a/link")).unwrap();

        let cancel = AtomicBool::new(false);
        let total = dir_size_cancellable(&dir.path().join("a"), &cancel)
            .expect("uncancelled walk");
        // 350 + the link's own dirent metadata — the target's 7 bytes stay
        // uncounted because the link is never followed.
        assert_eq!(total, 350 + fs::symlink_metadata(dir.path().join("a/link")).unwrap().len());
    }

    #[cfg(unix)]
    #[test]
    fn dir_size_cancellable_counts_unreadable_dirs_as_zero() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir().unwrap();
        let locked = dir.path().join("locked");
        fs::create_dir_all(locked.join("inner")).unwrap();
        fs::write(locked.join("inner/b.bin"), vec![0u8; 7000]).unwrap();
        fs::write(dir.path().join("a.bin"), vec![0u8; 5000]).unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();

        let cancel = AtomicBool::new(false);
        let total = dir_size_cancellable(dir.path(), &cancel);

        // Restore before TempDir cleanup tries to delete the locked tree.
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(total, Some(5000));
    }

    #[test]
    fn dir_size_cancellable_stops_when_flag_is_pre_set() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("f.bin"), vec![0u8; 10]).unwrap();
        let cancel = AtomicBool::new(true);
        assert_eq!(dir_size_cancellable(dir.path(), &cancel), None);
    }

    #[test]
    fn dir_size_cancellable_stops_when_flag_is_set_during_walk() {
        // A few thousand entries makes the walk orders of magnitude slower
        // than one atomic store, so the flag reliably lands mid-walk.
        let dir = tempdir().unwrap();
        for i in 0..5_000 {
            fs::write(dir.path().join(format!("f{i}.bin")), vec![0u8; 8]).unwrap();
        }
        let cancel = AtomicBool::new(false);
        let path = dir.path().to_path_buf();
        std::thread::scope(|s| {
            let walker = s.spawn(|| dir_size_cancellable(&path, &cancel));
            cancel.store(true, Ordering::Relaxed);
            assert_eq!(walker.join().unwrap(), None);
        });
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
    fn background_operations_never_replace_an_unexpected_destination() {
        let dir = tempdir().unwrap();
        let src = dir.path().join("src");
        let dst = dir.path().join("dst");
        fs::write(&src, b"source").unwrap();
        fs::write(&dst, b"existing").unwrap();
        assert!(copy_recursive(&src, &dst).is_err());
        assert!(move_one(&src, &dst).is_err());
        assert_eq!(fs::read(src).unwrap(), b"source");
        assert_eq!(fs::read(dst).unwrap(), b"existing");
    }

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
