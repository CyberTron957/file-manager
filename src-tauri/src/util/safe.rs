//! Fail closed if a volume cannot perform an atomic name change.
use std::fs;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

fn rename(from: &Path, to: &Path, flags: u32) -> io::Result<()> {
    let src = std::ffi::CString::new(from.as_os_str().as_bytes())?;
    let dst = std::ffi::CString::new(to.as_os_str().as_bytes())?;
    if unsafe { libc::renamex_np(src.as_ptr(), dst.as_ptr(), flags) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub fn rename_new(from: &Path, to: &Path) -> io::Result<()> {
    rename(from, to, libc::RENAME_EXCL)
}

pub fn exchange(a: &Path, b: &Path) -> io::Result<()> {
    rename(a, b, libc::RENAME_SWAP)
}

pub fn sync_parent(path: &Path) -> io::Result<()> {
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    fs::File::open(parent)?.sync_all()
}

/// A compact identity for the entry itself, including a dangling link.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Stamp {
    dev: u64,
    ino: u64,
    size: u64,
    modified: (i64, i64),
}

impl Stamp {
    pub fn of(m: &fs::Metadata) -> Self {
        Self {
            dev: m.dev(),
            ino: m.ino(),
            size: m.len(),
            modified: (m.mtime(), m.mtime_nsec()),
        }
    }

    pub fn check(self, path: &Path, dir: bool) -> Result<(), String> {
        let m = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
        let current = Self::of(&m);
        let valid = if dir {
            m.is_dir() && self.dev == current.dev && self.ino == current.ino
        } else {
            self == current
        };
        if !valid {
            return Err(format!("Item changed during operation: {}", path.display()));
        }
        Ok(())
    }
}

/// Write in the destination directory with a private, exclusive name.
/// Applies to small editor and find/replace buffers, never whole transfers.
pub fn replace_bytes(path: &Path, before: &fs::Metadata, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    use std::os::fd::AsRawFd;
    if !before.is_file() {
        return Err("Expected a regular file".into());
    }
    let stamp = Stamp::of(before);
    let parent = path.parent().ok_or("Missing parent folder")?;
    let mut tmp = tempfile::Builder::new().prefix(".saving-").tempfile_in(parent)
        .map_err(|e| e.to_string())?;
    tmp.write_all(bytes).map_err(|e| e.to_string())?;
    let original = fs::File::open(path).map_err(|e| e.to_string())?;
    tmp.as_file().set_permissions(before.permissions()).map_err(|e| e.to_string())?;
    // Preserve ACLs and Finder tags without resetting the modification time.
    let status = unsafe {
        libc::fcopyfile(original.as_raw_fd(), tmp.as_raw_fd(), std::ptr::null_mut(),
                        libc::COPYFILE_ACL | libc::COPYFILE_XATTR)
    };
    if status != 0 {
        return Err(io::Error::last_os_error().to_string());
    }
    tmp.as_file().sync_all().map_err(|e| e.to_string())?;
    stamp.check(path, false)?;
    tmp.persist(path).map_err(|e| e.error.to_string())?;
    sync_parent(path).map_err(|e| format!("Saved, but directory sync failed: {e}"))
}

/// A new undo snapshot must be durable before replacing the live file.
/// Never overwrite the current backup while constructing the next one.
pub fn backup(dir: &Path, prefix: &str, bytes: &[u8]) -> io::Result<std::path::PathBuf> {
    use std::io::Write;
    let mut tmp = tempfile::Builder::new().prefix(prefix).tempfile_in(dir)?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    let (_, path) = tmp.keep().map_err(|e| e.error)?;
    sync_parent(&path)?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_edits_are_preserved() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("file");
        fs::write(&file, b"old").unwrap();
        let before = fs::metadata(&file).unwrap();
        fs::write(&file, b"external edit").unwrap();
        assert!(replace_bytes(&file, &before, b"new").is_err());
        assert_eq!(fs::read(file).unwrap(), b"external edit");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
