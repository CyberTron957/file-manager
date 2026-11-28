//! Reading a folder's metadata in a handful of system calls, and walking
//! trees with several threads.
//!
//! macOS's `getattrlistbulk` returns the name, type, dates and size of many
//! entries per call. The portable readdir + lstat path costs a call per entry
//! on top (plus getattrlist for Date Added), which is most of what a large
//! folder takes to list and nearly all of a folder-size walk.

use std::ffi::OsString;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Condvar, Mutex};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    File,
    Dir,
    Symlink,
    /// Sockets, FIFOs, devices.
    Other,
}

#[derive(Debug, Clone)]
pub struct Entry {
    pub name: OsString,
    pub kind: Kind,
    /// Logical size (`st_size`) of anything that isn't a folder; 0 for one.
    /// A link's is the length of its target path, as `lstat` reports.
    pub size: u64,
    /// Unix seconds; 0 when the volume doesn't say.
    pub modified: u64,
    pub created: u64,
    /// Finder's Date Added.
    pub added: u64,
}

/// Threads for work that is mostly waiting on the file system.
pub fn io_threads() -> usize {
    std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(2, 8)
}

/// `f` over `items` on a few threads, in order, dropping the `None`s.
/// Worth it when each item costs a system call or more; small inputs stay on
/// the calling thread, since starting threads costs more than they'd save.
pub fn par_filter_map<T: Sync, R: Send>(items: &[T], f: impl Fn(&T) -> Option<R> + Sync) -> Vec<R> {
    const SERIAL_BELOW: usize = 128;
    if items.len() < SERIAL_BELOW {
        return items.iter().filter_map(&f).collect();
    }
    let chunk = items.len().div_ceil(io_threads());
    std::thread::scope(|s| {
        let parts: Vec<_> = items
            .chunks(chunk)
            .map(|c| s.spawn(|| c.iter().filter_map(&f).collect::<Vec<R>>()))
            .collect();
        parts.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect()
    })
}

/// Every entry of `dir` (never `.` or `..`). Err when the folder can't be
/// opened or the volume can't answer in bulk; callers then fall back to
/// `std::fs::read_dir`.
#[cfg(target_os = "macos")]
pub fn read_dir(dir: &Path) -> io::Result<Vec<Entry>> {
    let mut out = Vec::new();
    for_each_entry(dir, |e| out.push(e))?;
    Ok(out)
}

#[cfg(not(target_os = "macos"))]
pub fn read_dir(_dir: &Path) -> io::Result<Vec<Entry>> {
    Err(io::Error::from(io::ErrorKind::Unsupported))
}

#[cfg(target_os = "macos")]
mod sys {
    // From <sys/attr.h> and <sys/vnode.h>; the libc crate leaves these out.
    pub const ATTR_CMN_ERROR: u32 = 0x2000_0000;
    pub const VREG: u32 = 1;
    pub const VDIR: u32 = 2;
    pub const VLNK: u32 = 5;
}

#[cfg(target_os = "macos")]
fn for_each_entry(dir: &Path, mut each: impl FnMut(Entry)) -> io::Result<()> {
    use std::os::unix::ffi::{OsStrExt, OsStringExt};

    struct Fd(libc::c_int);
    impl Drop for Fd {
        fn drop(&mut self) {
            unsafe { libc::close(self.0) };
        }
    }

    let c = std::ffi::CString::new(dir.as_os_str().as_bytes())
        .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
    let fd = unsafe { libc::open(c.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let fd = Fd(fd);

    let mut list = libc::attrlist {
        bitmapcount: libc::ATTR_BIT_MAP_COUNT,
        reserved: 0,
        commonattr: libc::ATTR_CMN_RETURNED_ATTRS
            | sys::ATTR_CMN_ERROR
            | libc::ATTR_CMN_NAME
            | libc::ATTR_CMN_OBJTYPE
            | libc::ATTR_CMN_CRTIME
            | libc::ATTR_CMN_MODTIME
            | libc::ATTR_CMN_ADDEDTIME,
        volattr: 0,
        dirattr: 0,
        fileattr: libc::ATTR_FILE_DATALENGTH,
        forkattr: 0,
    };
    // u64s keep the buffer 8-byte aligned; reads below are unaligned anyway.
    let mut buf = vec![0u64; 32 * 1024];
    let bytes = buf.len() * 8;

    fn u32_at(b: &[u8], at: usize) -> Option<u32> {
        Some(u32::from_ne_bytes(b.get(at..at + 4)?.try_into().ok()?))
    }
    fn i64_at(b: &[u8], at: usize) -> Option<i64> {
        Some(i64::from_ne_bytes(b.get(at..at + 8)?.try_into().ok()?))
    }

    loop {
        let n = unsafe {
            libc::getattrlistbulk(
                fd.0,
                &mut list as *mut _ as *mut libc::c_void,
                buf.as_mut_ptr() as *mut libc::c_void,
                bytes,
                0,
            )
        };
        if n < 0 {
            return Err(io::Error::last_os_error());
        }
        if n == 0 {
            return Ok(());
        }
        let b: &[u8] = unsafe { std::slice::from_raw_parts(buf.as_ptr() as *const u8, bytes) };
        let mut start = 0usize;
        for _ in 0..n {
            let bad = || io::Error::new(io::ErrorKind::InvalidData, "short getattrlistbulk record");
            let len = u32_at(b, start).ok_or_else(bad)? as usize;
            if len == 0 || start + len > bytes {
                return Err(bad());
            }
            let rec = &b[start..start + len];
            start += len;

            // length, then the attribute_set_t of what was actually returned.
            let common = u32_at(rec, 4).ok_or_else(bad)?;
            let file = u32_at(rec, 4 + 12).ok_or_else(bad)?;
            let mut at = 4 + std::mem::size_of::<libc::attribute_set_t>();

            let mut error = 0;
            if common & sys::ATTR_CMN_ERROR != 0 {
                error = u32_at(rec, at).ok_or_else(bad)?;
                at += 4;
            }
            let mut name: Option<OsString> = None;
            if common & libc::ATTR_CMN_NAME != 0 {
                // attrreference_t: offset from this field, then length with the NUL.
                let off = u32_at(rec, at).ok_or_else(bad)? as i32 as isize;
                let nlen = u32_at(rec, at + 4).ok_or_else(bad)? as usize;
                let from = (at as isize + off) as usize;
                let raw = rec.get(from..from + nlen).ok_or_else(bad)?;
                let raw = raw.split(|&c| c == 0).next().unwrap_or(raw);
                name = Some(OsString::from_vec(raw.to_vec()));
                at += 8;
            }
            let Some(name) = name else { continue };
            if error != 0 {
                // This entry's attributes couldn't be read: ask for it alone.
                if let Some(e) = entry_by_stat(dir, name) {
                    each(e);
                }
                continue;
            }

            let mut kind = Kind::Other;
            if common & libc::ATTR_CMN_OBJTYPE != 0 {
                kind = match u32_at(rec, at).ok_or_else(bad)? {
                    sys::VREG => Kind::File,
                    sys::VDIR => Kind::Dir,
                    sys::VLNK => Kind::Symlink,
                    _ => Kind::Other,
                };
                at += 4;
            }
            // timespec: seconds, then nanoseconds.
            let mut secs = |bit: u32| -> io::Result<u64> {
                if common & bit == 0 {
                    return Ok(0);
                }
                let s = i64_at(rec, at).ok_or_else(bad)?;
                at += std::mem::size_of::<libc::timespec>();
                Ok(s.max(0) as u64)
            };
            let created = secs(libc::ATTR_CMN_CRTIME)?;
            let modified = secs(libc::ATTR_CMN_MODTIME)?;
            let added = secs(libc::ATTR_CMN_ADDEDTIME)?;
            let mut size = 0;
            if file & libc::ATTR_FILE_DATALENGTH != 0 {
                size = i64_at(rec, at).ok_or_else(bad)?.max(0) as u64;
            }
            if kind == Kind::Dir {
                size = 0;
            }
            each(Entry { name, kind, size, modified, created, added });
        }
    }
}

/// One entry the slow way, for when the bulk read flagged it.
#[cfg(target_os = "macos")]
fn entry_by_stat(dir: &Path, name: OsString) -> Option<Entry> {
    use std::os::unix::fs::MetadataExt;
    let m = std::fs::symlink_metadata(dir.join(&name)).ok()?;
    let ft = m.file_type();
    let kind = if ft.is_dir() {
        Kind::Dir
    } else if ft.is_file() {
        Kind::File
    } else if ft.is_symlink() {
        Kind::Symlink
    } else {
        Kind::Other
    };
    Some(Entry {
        name,
        kind,
        size: if kind == Kind::Dir { 0 } else { m.len() },
        modified: m.mtime().max(0) as u64,
        created: m
            .created()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0),
        added: 0,
    })
}

/// The entries directly in `dir`, by kind and size: the bulk read, or
/// `std::fs::read_dir` where that isn't available. Links aren't followed.
fn sizes_in(dir: &Path, mut each: impl FnMut(&std::ffi::OsStr, Kind, u64)) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        let mut delivered = false;
        let r = for_each_entry(dir, |e| {
            delivered = true;
            each(&e.name, e.kind, e.size)
        });
        match r {
            Ok(()) => return Ok(()),
            // Partway through: what was read has been counted; don't count it twice.
            Err(e) if delivered => return Err(e),
            Err(_) => {}
        }
    }
    for entry in std::fs::read_dir(dir)?.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_dir() {
            each(&entry.file_name(), Kind::Dir, 0);
        } else if let Ok(m) = entry.metadata() {
            let kind = if ft.is_symlink() {
                Kind::Symlink
            } else if ft.is_file() {
                Kind::File
            } else {
                Kind::Other
            };
            each(&entry.file_name(), kind, m.len());
        }
    }
    Ok(())
}

/// The total size of every file beneath each of `roots`, each counted on
/// its own, walked on several threads at once. Linked folders aren't
/// followed (a link counts its own size); a folder that can't be read counts
/// as empty. None when `cancel` is set before the walk finishes.
pub fn tree_sizes(roots: &[PathBuf], cancel: &AtomicBool) -> Option<Vec<u64>> {
    struct Queue {
        /// Folders still to read, with the root each one counts toward.
        jobs: Vec<(usize, PathBuf)>,
        /// Threads reading a folder right now (each may add more jobs).
        busy: usize,
    }
    let totals: Vec<AtomicU64> = roots.iter().map(|_| AtomicU64::new(0)).collect();
    let queue = Mutex::new(Queue {
        jobs: roots.iter().cloned().enumerate().rev().collect(),
        busy: 0,
    });
    let wake = Condvar::new();

    let work = || loop {
        let (root, dir) = {
            let mut q = queue.lock().unwrap();
            loop {
                if cancel.load(Ordering::Relaxed) {
                    wake.notify_all();
                    return;
                }
                if let Some(job) = q.jobs.pop() {
                    q.busy += 1;
                    break job;
                }
                if q.busy == 0 {
                    wake.notify_all();
                    return;
                }
                q = wake.wait(q).unwrap();
            }
        };
        let mut sum = 0u64;
        let mut subdirs = Vec::new();
        let _ = sizes_in(&dir, |name, kind, size| {
            if kind == Kind::Dir {
                subdirs.push(dir.join(name));
            } else {
                sum += size;
            }
        });
        totals[root].fetch_add(sum, Ordering::Relaxed);
        let mut q = queue.lock().unwrap();
        q.busy -= 1;
        let more = !subdirs.is_empty();
        q.jobs.extend(subdirs.into_iter().map(|d| (root, d)));
        if more || q.busy == 0 {
            wake.notify_all();
        }
    };

    std::thread::scope(|s| {
        for _ in 1..io_threads() {
            s.spawn(&work);
        }
        work();
    });
    if cancel.load(Ordering::Relaxed) {
        return None;
    }
    Some(totals.into_iter().map(|t| t.into_inner()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::UNIX_EPOCH;
    use tempfile::tempdir;

    fn secs(t: std::io::Result<std::time::SystemTime>) -> u64 {
        t.ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0)
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn read_dir_reports_what_lstat_does() {
        let dir = tempdir().unwrap();
        let d = dir.path();
        fs::write(d.join("Report.PDF"), vec![0u8; 42]).unwrap();
        fs::write(d.join(".hidden"), b"x").unwrap();
        fs::write(d.join("café ☕ notes.txt"), vec![1u8; 7]).unwrap();
        fs::create_dir(d.join("sub")).unwrap();
        std::os::unix::fs::symlink(d.join("Report.PDF"), d.join("link")).unwrap();
        std::os::unix::fs::symlink(d.join("missing"), d.join("dangling")).unwrap();

        let mut got = read_dir(d).unwrap();
        got.sort_by(|a, b| a.name.cmp(&b.name));
        let mut want: Vec<_> = fs::read_dir(d).unwrap().map(|e| e.unwrap().file_name()).collect();
        want.sort();
        assert_eq!(got.iter().map(|e| e.name.clone()).collect::<Vec<_>>(), want);

        for e in &got {
            let m = fs::symlink_metadata(d.join(&e.name)).unwrap();
            let ft = m.file_type();
            let kind = if ft.is_dir() {
                Kind::Dir
            } else if ft.is_symlink() {
                Kind::Symlink
            } else {
                Kind::File
            };
            assert_eq!(e.kind, kind, "{:?}", e.name);
            assert_eq!(e.size, if ft.is_dir() { 0 } else { m.len() }, "{:?}", e.name);
            assert_eq!(e.modified, secs(m.modified()), "{:?}", e.name);
            assert_eq!(e.created, secs(m.created()), "{:?}", e.name);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn read_dir_takes_several_calls_for_a_big_folder() {
        // 5,000 records don't fit one 256 KB buffer, so the loop must refill it.
        let dir = tempdir().unwrap();
        for i in 0..5_000 {
            fs::write(dir.path().join(format!("a fairly long file name number {i:05}.txt")), b"").unwrap();
        }
        let got = read_dir(dir.path()).unwrap();
        assert_eq!(got.len(), 5_000);
        let mut names: Vec<_> = got.into_iter().map(|e| e.name).collect();
        names.sort();
        names.dedup();
        assert_eq!(names.len(), 5_000, "no entry may be read twice");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn read_dir_of_an_empty_or_missing_folder() {
        let dir = tempdir().unwrap();
        assert!(read_dir(dir.path()).unwrap().is_empty());
        assert!(read_dir(&dir.path().join("nope")).is_err());
        fs::write(dir.path().join("file"), b"").unwrap();
        assert!(read_dir(&dir.path().join("file")).is_err(), "a file is not a folder");
    }

    #[test]
    fn par_filter_map_keeps_order_and_drops_nones() {
        let items: Vec<u32> = (0..10_000).collect();
        let out = par_filter_map(&items, |&i| (i % 3 != 0).then_some(i * 2));
        let want: Vec<u32> = items.iter().filter(|&&i| i % 3 != 0).map(|&i| i * 2).collect();
        assert_eq!(out, want);
        assert_eq!(par_filter_map(&items[..5], |&i| Some(i)), vec![0, 1, 2, 3, 4]);
    }

    #[cfg(unix)]
    #[test]
    fn tree_sizes_counts_each_root_on_its_own() {
        let dir = tempdir().unwrap();
        let d = dir.path();
        fs::create_dir_all(d.join("a/deep/er")).unwrap();
        fs::create_dir_all(d.join("b")).unwrap();
        fs::create_dir_all(d.join("empty")).unwrap();
        fs::write(d.join("a/one.bin"), vec![0u8; 100]).unwrap();
        fs::write(d.join("a/deep/er/two.bin"), vec![0u8; 250]).unwrap();
        fs::write(d.join("b/three.bin"), vec![0u8; 7]).unwrap();
        // A linked folder counts as the link, never what it points to.
        std::os::unix::fs::symlink(d.join("a"), d.join("b/link")).unwrap();
        let link_len = fs::symlink_metadata(d.join("b/link")).unwrap().len();

        let roots = vec![d.join("a"), d.join("b"), d.join("empty"), d.join("ghost")];
        let sizes = tree_sizes(&roots, &AtomicBool::new(false)).unwrap();
        assert_eq!(sizes, vec![350, 7 + link_len, 0, 0]);
        assert_eq!(tree_sizes(&[], &AtomicBool::new(false)).unwrap(), Vec::<u64>::new());
    }

    #[test]
    fn tree_sizes_stops_when_cancelled() {
        let dir = tempdir().unwrap();
        fs::create_dir_all(dir.path().join("a/b")).unwrap();
        assert_eq!(tree_sizes(&[dir.path().join("a")], &AtomicBool::new(true)), None);
    }
}
