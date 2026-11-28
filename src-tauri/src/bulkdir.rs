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
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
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
    pub accessed: u64,
    /// Bytes the file takes on disk, every fork included (`st_blocks` × 512):
    /// less than `size` for sparse or compressed files. 0 for a folder.
    pub alloc: u64,
}

/// Threads for work that is mostly waiting on the file system.
pub fn io_threads() -> usize {
    std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(2, 8)
}

/// `f` over `items` on a few threads, in order, dropping the `None`s.
/// Worth it when each item costs a system call or more; small inputs stay on
/// the calling thread, since starting threads costs more than they'd save.
pub fn par_filter_map<T: Sync, R: Send>(items: &[T], f: impl Fn(&T) -> Option<R> + Sync) -> Vec<R> {
    par_filter_map_from(128, items, f)
}

/// `par_filter_map` for items that each take long (reading whole files):
/// threads from two items up.
pub fn par_filter_map_heavy<T: Sync, R: Send>(items: &[T], f: impl Fn(&T) -> Option<R> + Sync) -> Vec<R> {
    par_filter_map_from(2, items, f)
}

fn par_filter_map_from<T: Sync, R: Send>(threads_from: usize, items: &[T], f: impl Fn(&T) -> Option<R> + Sync) -> Vec<R> {
    if items.len() < threads_from.max(2) {
        return items.iter().filter_map(&f).collect();
    }
    // Each thread takes the next item when it's free, so a few slow items
    // don't hold up one thread's whole share.
    let next = AtomicUsize::new(0);
    let work = || {
        let mut done = Vec::new();
        loop {
            let i = next.fetch_add(1, Ordering::Relaxed);
            let Some(item) = items.get(i) else { return done };
            if let Some(r) = f(item) {
                done.push((i, r));
            }
        }
    };
    let mut done: Vec<(usize, R)> = std::thread::scope(|s| {
        let helpers: Vec<_> = (1..io_threads().min(items.len())).map(|_| s.spawn(&work)).collect();
        let mut all = work();
        for h in helpers {
            all.extend(h.join().unwrap_or_default());
        }
        all
    });
    done.sort_unstable_by_key(|(i, _)| *i);
    done.into_iter().map(|(_, r)| r).collect()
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
            | libc::ATTR_CMN_ACCTIME
            | libc::ATTR_CMN_ADDEDTIME,
        volattr: 0,
        dirattr: 0,
        fileattr: libc::ATTR_FILE_ALLOCSIZE | libc::ATTR_FILE_DATALENGTH,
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
            // Attributes come in bit order.
            let created = secs(libc::ATTR_CMN_CRTIME)?;
            let modified = secs(libc::ATTR_CMN_MODTIME)?;
            let accessed = secs(libc::ATTR_CMN_ACCTIME)?;
            let added = secs(libc::ATTR_CMN_ADDEDTIME)?;
            let mut alloc = 0;
            if file & libc::ATTR_FILE_ALLOCSIZE != 0 {
                alloc = i64_at(rec, at).ok_or_else(bad)?.max(0) as u64;
                at += 8;
            }
            let mut size = 0;
            if file & libc::ATTR_FILE_DATALENGTH != 0 {
                size = i64_at(rec, at).ok_or_else(bad)?.max(0) as u64;
            }
            if kind == Kind::Dir {
                size = 0;
                alloc = 0;
            }
            each(Entry { name, kind, size, modified, created, added, accessed, alloc });
        }
    }
}

/// One entry the slow way: where the bulk read flagged it or isn't available.
fn entry_by_stat(dir: &Path, name: OsString) -> Option<Entry> {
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
    let secs = |t: io::Result<std::time::SystemTime>| {
        t.ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0)
    };
    #[cfg(unix)]
    let alloc = std::os::unix::fs::MetadataExt::blocks(&m) * 512;
    #[cfg(not(unix))]
    let alloc = m.len();
    let is_dir = kind == Kind::Dir;
    Some(Entry {
        name,
        kind,
        size: if is_dir { 0 } else { m.len() },
        modified: secs(m.modified()),
        created: secs(m.created()),
        added: 0,
        accessed: secs(m.accessed()),
        alloc: if is_dir { 0 } else { alloc },
    })
}

/// The entries directly in `dir`: the bulk read, or `std::fs::read_dir`
/// plus `lstat` where that isn't available. Links aren't followed.
fn entries_in(dir: &Path, mut each: impl FnMut(Entry)) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        let mut delivered = false;
        let r = for_each_entry(dir, |e| {
            delivered = true;
            each(e)
        });
        match r {
            Ok(()) => return Ok(()),
            // Partway through: what was read has been seen; don't repeat it.
            Err(e) if delivered => return Err(e),
            Err(_) => {}
        }
    }
    for entry in std::fs::read_dir(dir)?.flatten() {
        if let Some(e) = entry_by_stat(dir, entry.file_name()) {
            each(e);
        }
    }
    Ok(())
}

/// Every entry beneath each of `roots`, read on several threads at once.
///
/// `visit(acc, root, folder, entry)` sees each entry with the index of the
/// root it's under and the folder holding it, and returns whether to go into
/// it (only folders are gone into; linked folders never are). Each thread
/// folds what it sees into its own `init()`, so nothing is shared while
/// walking; the threads' results come back in no particular order, for the
/// caller to combine. A folder that can't be read is skipped. None when
/// `cancel` is set before the walk finishes.
pub fn walk<A: Send>(
    roots: &[PathBuf],
    cancel: &AtomicBool,
    init: impl Fn() -> A + Sync,
    visit: impl Fn(&mut A, usize, &Path, &Entry) -> bool + Sync,
) -> Option<Vec<A>> {
    struct Queue {
        /// Folders still to read, with the root each one is under.
        jobs: Vec<(usize, PathBuf)>,
        /// Threads reading a folder right now (each may add more jobs).
        busy: usize,
    }
    let queue = Mutex::new(Queue {
        jobs: roots.iter().cloned().enumerate().rev().collect(),
        busy: 0,
    });
    let wake = Condvar::new();

    let work = || {
        let mut acc = init();
        loop {
            let (root, dir) = {
                let mut q = queue.lock().unwrap();
                loop {
                    if cancel.load(Ordering::Relaxed) {
                        wake.notify_all();
                        return acc;
                    }
                    if let Some(job) = q.jobs.pop() {
                        q.busy += 1;
                        break job;
                    }
                    if q.busy == 0 {
                        wake.notify_all();
                        return acc;
                    }
                    q = wake.wait(q).unwrap();
                }
            };
            let mut subdirs = Vec::new();
            let _ = entries_in(&dir, |e| {
                if visit(&mut acc, root, &dir, &e) && e.kind == Kind::Dir {
                    subdirs.push(dir.join(&e.name));
                }
            });
            let mut q = queue.lock().unwrap();
            q.busy -= 1;
            let more = !subdirs.is_empty();
            q.jobs.extend(subdirs.into_iter().map(|d| (root, d)));
            if more || q.busy == 0 {
                wake.notify_all();
            }
        }
    };

    let results = std::thread::scope(|s| {
        let helpers: Vec<_> = (1..io_threads()).map(|_| s.spawn(&work)).collect();
        let mut all = vec![work()];
        all.extend(helpers.into_iter().filter_map(|h| h.join().ok()));
        all
    });
    if cancel.load(Ordering::Relaxed) {
        return None;
    }
    Some(results)
}

/// The total size of every file beneath each of `roots`, each counted on
/// its own. Linked folders aren't followed (a link counts its own size); a
/// folder that can't be read counts as empty. None when `cancel` is set
/// before the walk finishes.
pub fn tree_sizes(roots: &[PathBuf], cancel: &AtomicBool) -> Option<Vec<u64>> {
    let parts = walk(
        roots,
        cancel,
        || vec![0u64; roots.len()],
        |sums, root, _, e| {
            sums[root] += e.size;
            true
        },
    )?;
    Some(parts.into_iter().fold(vec![0u64; roots.len()], |mut all, part| {
        all.iter_mut().zip(part).for_each(|(a, p)| *a += p);
        all
    }))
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
        fs::write(d.join("big.bin"), vec![3u8; 300_000]).unwrap();
        // Sparse: 50 MB long, next to nothing on disk.
        fs::File::create(d.join("sparse.img")).unwrap().set_len(50 << 20).unwrap();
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
            assert_eq!(e.accessed, secs(m.accessed()), "{:?}", e.name);
            use std::os::unix::fs::MetadataExt;
            assert_eq!(e.alloc, if ft.is_dir() { 0 } else { m.blocks() * 512 }, "{:?}", e.name);
        }
        let sparse = got.iter().find(|e| e.name == "sparse.img").unwrap();
        assert!(sparse.alloc < sparse.size / 10, "{sparse:?}");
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
        assert_eq!(par_filter_map_heavy(&items[..3], |&i| (i != 1).then_some(i)), vec![0, 2]);
        assert_eq!(par_filter_map_heavy(&items[..1], |&i| Some(i)), vec![0]);
        assert!(par_filter_map_heavy(&items[..0], |&i| Some(i)).is_empty());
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

    #[cfg(unix)]
    #[test]
    fn walk_sees_every_entry_once_and_only_goes_where_told() {
        let dir = tempdir().unwrap();
        let d = dir.path();
        fs::create_dir_all(d.join("a/keep/deeper")).unwrap();
        fs::create_dir_all(d.join("a/skip/inside")).unwrap();
        fs::create_dir_all(d.join("b")).unwrap();
        fs::write(d.join("a/keep/deeper/f1"), b"").unwrap();
        fs::write(d.join("a/skip/inside/never"), b"").unwrap();
        fs::write(d.join("b/f2"), b"").unwrap();
        for i in 0..300 {
            fs::write(d.join(format!("b/many{i}")), b"").unwrap();
        }
        std::os::unix::fs::symlink(d.join("a"), d.join("b/link-to-a")).unwrap();

        let roots = vec![d.join("a"), d.join("b")];
        let parts = walk(
            &roots,
            &AtomicBool::new(false),
            Vec::new,
            |seen: &mut Vec<(usize, PathBuf)>, root, folder, e| {
                seen.push((root, folder.join(&e.name)));
                e.name != "skip"
            },
        )
        .unwrap();
        let mut seen: Vec<_> = parts.into_iter().flatten().collect();
        seen.sort();
        let rel = |p: &PathBuf| p.strip_prefix(d).unwrap().to_string_lossy().to_string();
        let a: Vec<_> = seen.iter().filter(|(r, _)| *r == 0).map(|(_, p)| rel(p)).collect();
        assert_eq!(a, ["a/keep", "a/keep/deeper", "a/keep/deeper/f1", "a/skip"]);
        let b: Vec<_> = seen.iter().filter(|(r, _)| *r == 1).map(|(_, p)| rel(p)).collect();
        assert_eq!(b.len(), 302, "f2, the link, 300 others; the link isn't followed");
        assert!(b.contains(&"b/link-to-a".to_string()));
    }

    #[test]
    fn tree_sizes_stops_when_cancelled() {
        let dir = tempdir().unwrap();
        fs::create_dir_all(dir.path().join("a/b")).unwrap();
        assert_eq!(tree_sizes(&[dir.path().join("a")], &AtomicBool::new(true)), None);
    }
}
