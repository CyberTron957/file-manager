//! Saving edited text files.
//!
//! Every save goes through a temporary file in the same directory followed by a
//! rename. That makes the replacement atomic from any other process's point of
//! view: a reader sees either the old file or the new one, never a half-written
//! one, and a crash mid-write cannot truncate the user's data.

use crate::models::SaveOutcome;
use crate::util::{blocking, mtime_secs};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// Distinguishes concurrent saves within this process; the pid covers other
/// processes sharing the directory.
static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// A hidden sibling name, so a temp file left behind by a crash does not show up
/// in the user's listing.
fn temp_path(parent: &Path, file_name: &str) -> PathBuf {
    let n = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    parent.join(format!(".{file_name}.tmp-{}-{n}", std::process::id()))
}

pub(crate) fn write_text_file_sync(
    path: String,
    content: String,
    expected_modified: Option<u64>,
) -> Result<SaveOutcome, String> {
    // Resolve symlinks so we write *through* the link. Renaming onto the link
    // path itself would replace it with a regular file, which would silently
    // detach a symlinked dotfile from the repository it points into.
    let target = fs::canonicalize(&path).unwrap_or_else(|_| PathBuf::from(&path));

    let meta = fs::metadata(&target).map_err(|e| e.to_string())?;
    if meta.is_dir() {
        return Err(format!("\"{path}\" is a directory"));
    }

    // Refuse when the file changed underneath us. The client sends the mtime it
    // read; a mismatch means another program (or an agent) wrote in between, and
    // overwriting would discard that work.
    let disk_modified = mtime_secs(&meta);
    if let Some(expected) = expected_modified {
        if disk_modified != expected {
            return Ok(SaveOutcome::Conflict { disk_modified });
        }
    }

    let parent = target
        .parent()
        .ok_or_else(|| format!("\"{path}\" has no parent directory"))?;
    let file_name = target
        .file_name()
        .ok_or_else(|| format!("\"{path}\" has no file name"))?
        .to_string_lossy()
        .to_string();

    // The temp file must share a filesystem with the target: `rename` is only
    // atomic within one, and across devices it fails outright.
    let tmp = temp_path(parent, &file_name);

    // Any failure past this point must not leave the temp file behind.
    let written = (|| -> std::io::Result<()> {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(content.as_bytes())?;
        // Flush to disk before the rename, so a crash immediately after cannot
        // leave a rename pointing at unwritten data.
        f.sync_all()?;
        Ok(())
    })();

    if let Err(e) = written {
        let _ = fs::remove_file(&tmp);
        return Err(e.to_string());
    }

    // Carry the original mode across, otherwise saving would silently drop the
    // executable bit on a script.
    #[cfg(unix)]
    if let Err(e) = fs::set_permissions(&tmp, meta.permissions()) {
        let _ = fs::remove_file(&tmp);
        return Err(e.to_string());
    }

    if let Err(e) = fs::rename(&tmp, &target) {
        let _ = fs::remove_file(&tmp);
        return Err(e.to_string());
    }

    let new_meta = fs::metadata(&target).map_err(|e| e.to_string())?;
    Ok(SaveOutcome::Saved {
        modified: mtime_secs(&new_meta),
        size: new_meta.len(),
    })
}

/// Writes `content` to `path`, replacing it atomically.
///
/// `expected_modified` is the mtime the client last read. When it no longer
/// matches the file on disk the save is refused and a `Conflict` is returned
/// instead; passing `None` forces the write.
#[tauri::command]
pub async fn write_text_file(
    path: String,
    content: String,
    expected_modified: Option<u64>,
) -> Result<SaveOutcome, String> {
    blocking(move || write_text_file_sync(path, content, expected_modified)).await
}

// ── Tests ──────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn s(p: &Path) -> String {
        p.to_string_lossy().to_string()
    }

    fn saved(outcome: &SaveOutcome) -> (u64, u64) {
        match outcome {
            SaveOutcome::Saved { modified, size } => (*modified, *size),
            SaveOutcome::Conflict { .. } => panic!("expected a save, got a conflict"),
        }
    }

    /// mtime has one-second resolution on some filesystems, so a test that needs
    /// a *different* mtime has to set it explicitly rather than rewrite quickly.
    fn set_mtime(path: &Path, secs: u64) {
        let t = std::time::UNIX_EPOCH + std::time::Duration::from_secs(secs);
        let f = fs::File::options().write(true).open(path).unwrap();
        f.set_modified(t).unwrap();
    }

    fn current_mtime(path: &Path) -> u64 {
        mtime_secs(&fs::metadata(path).unwrap())
    }

    #[test]
    fn writes_new_content_and_reports_the_size() {
        let dir = tempdir().unwrap();
        let p = dir.path().join("a.txt");
        fs::write(&p, "old").unwrap();

        let outcome = write_text_file_sync(s(&p), "brand new".into(), None).unwrap();
        let (_, size) = saved(&outcome);

        assert_eq!(fs::read_to_string(&p).unwrap(), "brand new");
        assert_eq!(size, 9);
    }

    #[test]
    fn accepts_a_save_when_the_expected_mtime_matches() {
        let dir = tempdir().unwrap();
        let p = dir.path().join("a.txt");
        fs::write(&p, "old").unwrap();

        let outcome = write_text_file_sync(s(&p), "new".into(), Some(current_mtime(&p))).unwrap();
        saved(&outcome);
        assert_eq!(fs::read_to_string(&p).unwrap(), "new");
    }

    #[test]
    fn refuses_a_save_when_the_file_changed_on_disk() {
        let dir = tempdir().unwrap();
        let p = dir.path().join("a.txt");
        fs::write(&p, "original").unwrap();
        set_mtime(&p, 1_000_000);

        // The client believes it read an older version.
        let outcome = write_text_file_sync(s(&p), "mine".into(), Some(999_999)).unwrap();

        match outcome {
            SaveOutcome::Conflict { disk_modified } => assert_eq!(disk_modified, 1_000_000),
            SaveOutcome::Saved { .. } => panic!("expected a conflict"),
        }
        // Crucially, the other program's content must survive.
        assert_eq!(fs::read_to_string(&p).unwrap(), "original");
    }

    #[test]
    fn forces_the_write_when_no_expected_mtime_is_given() {
        let dir = tempdir().unwrap();
        let p = dir.path().join("a.txt");
        fs::write(&p, "original").unwrap();
        set_mtime(&p, 1_000_000);

        let outcome = write_text_file_sync(s(&p), "forced".into(), None).unwrap();
        saved(&outcome);
        assert_eq!(fs::read_to_string(&p).unwrap(), "forced");
    }

    #[test]
    fn reports_a_fresh_mtime_the_client_can_save_against_again() {
        let dir = tempdir().unwrap();
        let p = dir.path().join("a.txt");
        fs::write(&p, "one").unwrap();
        set_mtime(&p, 1_000_000);

        let first = write_text_file_sync(s(&p), "two".into(), None).unwrap();
        let (returned, _) = saved(&first);
        assert_eq!(returned, current_mtime(&p), "returned mtime must match disk");

        // A second save using the returned token must not be seen as a conflict.
        let second = write_text_file_sync(s(&p), "three".into(), Some(returned)).unwrap();
        saved(&second);
        assert_eq!(fs::read_to_string(&p).unwrap(), "three");
    }

    #[cfg(unix)]
    #[test]
    fn preserves_the_executable_bit() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempdir().unwrap();
        let p = dir.path().join("script.sh");
        fs::write(&p, "#!/bin/sh\necho old\n").unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();

        write_text_file_sync(s(&p), "#!/bin/sh\necho new\n".into(), None).unwrap();

        let mode = fs::metadata(&p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o755, "a saved script must stay executable");
    }

    #[cfg(unix)]
    #[test]
    fn preserves_a_restrictive_mode() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempdir().unwrap();
        let p = dir.path().join("secret.env");
        fs::write(&p, "TOKEN=old").unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o600)).unwrap();

        write_text_file_sync(s(&p), "TOKEN=new".into(), None).unwrap();

        let mode = fs::metadata(&p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "a private file must not become world-readable");
    }

    #[cfg(unix)]
    #[test]
    fn writes_through_a_symlink_instead_of_replacing_it() {
        let dir = tempdir().unwrap();
        let real = dir.path().join("real.conf");
        fs::write(&real, "old").unwrap();
        let link = dir.path().join("link.conf");
        std::os::unix::fs::symlink(&real, &link).unwrap();

        write_text_file_sync(s(&link), "new".into(), None).unwrap();

        assert!(
            fs::symlink_metadata(&link).unwrap().file_type().is_symlink(),
            "the symlink itself must survive the save"
        );
        assert_eq!(fs::read_to_string(&real).unwrap(), "new");
    }

    #[test]
    fn leaves_no_temporary_files_behind() {
        let dir = tempdir().unwrap();
        let p = dir.path().join("a.txt");
        fs::write(&p, "old").unwrap();

        write_text_file_sync(s(&p), "new".into(), None).unwrap();

        let leftovers: Vec<String> = fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.contains(".tmp-"))
            .collect();
        assert!(leftovers.is_empty(), "unexpected temp files: {leftovers:?}");
    }

    #[test]
    fn writes_an_empty_document() {
        let dir = tempdir().unwrap();
        let p = dir.path().join("a.txt");
        fs::write(&p, "content").unwrap();

        let outcome = write_text_file_sync(s(&p), String::new(), None).unwrap();
        let (_, size) = saved(&outcome);
        assert_eq!(size, 0);
        assert_eq!(fs::read_to_string(&p).unwrap(), "");
    }

    #[test]
    fn round_trips_multibyte_content() {
        let dir = tempdir().unwrap();
        let p = dir.path().join("a.txt");
        fs::write(&p, "x").unwrap();

        let text = "héllo → 世界\n";
        let outcome = write_text_file_sync(s(&p), text.into(), None).unwrap();
        let (_, size) = saved(&outcome);

        assert_eq!(fs::read_to_string(&p).unwrap(), text);
        assert_eq!(size, text.len() as u64, "size is in bytes, not characters");
    }

    #[test]
    fn rejects_a_directory() {
        let dir = tempdir().unwrap();
        let err = write_text_file_sync(s(dir.path()), "x".into(), None).unwrap_err();
        assert!(err.contains("directory"), "unexpected error: {err}");
    }

    #[test]
    fn rejects_a_missing_file() {
        let dir = tempdir().unwrap();
        let err = write_text_file_sync(s(&dir.path().join("ghost.txt")), "x".into(), None)
            .unwrap_err();
        assert!(!err.is_empty());
    }
}
