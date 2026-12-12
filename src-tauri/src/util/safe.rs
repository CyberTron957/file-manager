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
