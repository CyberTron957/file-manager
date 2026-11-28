//! Duplicate file finder. Three passes, cheapest first: group by size,
//! fingerprint survivors with FNV-1a over the first+last 64 KiB, then
//! byte-compare only the files that still look identical. Byte-compare is
//! the authority — hash collisions can never produce a false duplicate.
//! The walk, the fingerprints and the compares each run on several threads:
//! all three mostly wait on the disk.

use crate::util::blocking;
use serde::Serialize;
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

#[derive(Debug, Serialize)]
pub struct DuplicateGroup {
    pub size: u64,
    pub paths: Vec<String>,
}

/// Every non-empty regular file under `root`, with its size. Links aren't
/// followed or collected: a link and its target are not duplicates.
fn collect(root: &Path) -> Vec<(PathBuf, u64)> {
    use crate::bulkdir::Kind;
    let parts = crate::bulkdir::walk(
        &[root.to_path_buf()],
        &AtomicBool::new(false),
        Vec::new,
        |files: &mut Vec<(PathBuf, u64)>, _, dir, e| {
            if e.kind == Kind::File && e.size > 0 {
                files.push((dir.join(&e.name), e.size));
            }
            true
        },
    );
    parts.unwrap_or_default().into_iter().flatten().collect()
}

/// An FNV-1a-style hash over the first and last 64 KiB, eight bytes at a
/// time — a cheap near-duplicate prefilter.
fn fingerprint(path: &Path, size: u64) -> Option<u64> {
    let mut f = File::open(path).ok()?;
    const CHUNK: u64 = 64 * 1024;
    const PRIME: u64 = 0x100000001b3;
    let mut hash = 0xcbf29ce484222325u64;
    let mut buf = vec![0u8; CHUNK.min(size) as usize];
    let mut absorb = |data: &[u8]| {
        let mut words = data.chunks_exact(8);
        for w in &mut words {
            let w = u64::from_le_bytes([w[0], w[1], w[2], w[3], w[4], w[5], w[6], w[7]]);
            hash = (hash ^ w).wrapping_mul(PRIME).rotate_left(23);
        }
        for &b in words.remainder() {
            hash = (hash ^ b as u64).wrapping_mul(PRIME);
        }
    };
    let n = f.read(&mut buf).ok()?;
    absorb(&buf[..n]);
    if size > CHUNK {
        if f.seek(SeekFrom::End(-(CHUNK as i64))).is_err() {
            return None;
        }
        let n = f.read(&mut buf).ok()?;
        absorb(&buf[..n]);
    }
    // Fold size in so files differing only at the tail still split early.
    absorb(&size.to_le_bytes());
    Some(hash)
}

fn files_equal(a: &Path, b: &Path, size: u64) -> bool {
    let (Ok(mut fa), Ok(mut fb)) = (File::open(a), File::open(b)) else {
        return false;
    };
    // Big reads, since these are often large media files, but no bigger
    // than the file.
    let len = (size as usize).clamp(1, 1 << 20);
    let (mut ba, mut bb) = (vec![0u8; len], vec![0u8; len]);
    loop {
        let (Ok(na), Ok(nb)) = (read_full(&mut fa, &mut ba), read_full(&mut fb, &mut bb)) else {
            return false;
        };
        if na != nb || ba[..na] != bb[..nb] {
            return false;
        }
        if na == 0 {
            return true;
        }
    }
}

/// Fill `buf` unless the file ends first (a single read may return less).
fn read_full(f: &mut File, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut got = 0;
    while got < buf.len() {
        match f.read(&mut buf[got..]) {
            Ok(0) => break,
            Ok(n) => got += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(got)
}

/// Split a same-fingerprint candidate list into groups of truly identical
/// files by pairwise byte-compare against each group's representative.
fn byte_groups(candidates: Vec<PathBuf>, size: u64) -> Vec<Vec<PathBuf>> {
    let mut groups: Vec<Vec<PathBuf>> = Vec::new();
    'outer: for path in candidates {
        for g in &mut groups {
            if files_equal(&g[0], &path, size) {
                g.push(path);
                continue 'outer;
            }
        }
        groups.push(vec![path]);
    }
    groups.into_iter().filter(|g| g.len() > 1).collect()
}

pub fn run(root: &Path) -> Vec<DuplicateGroup> {
    use crate::bulkdir::{par_filter_map, par_filter_map_heavy};

    let mut by_size: HashMap<u64, Vec<PathBuf>> = HashMap::new();
    for (p, size) in collect(root) {
        by_size.entry(size).or_default().push(p);
    }

    // Fingerprint pass: only files sharing a size can be dupes, and only
    // same-fingerprint ones among those.
    let same_size: Vec<(u64, PathBuf)> = by_size
        .into_iter()
        .filter(|(_, group)| group.len() > 1)
        .flat_map(|(size, group)| group.into_iter().map(move |p| (size, p)))
        .collect();
    let prints = par_filter_map(&same_size, |(size, p)| Some((*size, fingerprint(p, *size)?, p.clone())));
    let mut by_fp: HashMap<(u64, u64), Vec<PathBuf>> = HashMap::new();
    for (size, fp, p) in prints {
        by_fp.entry((size, fp)).or_default().push(p);
    }
    let candidates: Vec<(u64, Vec<PathBuf>)> =
        by_fp.into_iter().filter(|(_, c)| c.len() > 1).map(|((size, _), c)| (size, c)).collect();

    let mut out: Vec<DuplicateGroup> = par_filter_map_heavy(&candidates, |&(size, ref c)| {
        let groups = byte_groups(c.clone(), size);
        Some(
            groups
                .into_iter()
                .map(|g| DuplicateGroup { size, paths: g.iter().map(|p| p.to_string_lossy().to_string()).collect() })
                .collect::<Vec<_>>(),
        )
    })
    .into_iter()
    .flatten()
    .collect();
    // Largest recoverable waste first; ties in a stable order.
    for g in &mut out {
        g.paths.sort();
    }
    out.sort_by(|a, b| {
        (b.size * b.paths.len() as u64).cmp(&(a.size * a.paths.len() as u64)).then_with(|| a.paths.cmp(&b.paths))
    });
    out
}

#[tauri::command]
pub async fn find_duplicates(path: String) -> Result<Vec<DuplicateGroup>, String> {
    blocking(move || Ok(run(Path::new(&path)))).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn write(dir: &Path, name: &str, data: &[u8]) {
        std::fs::write(dir.join(name), data).unwrap();
    }

    #[test]
    fn finds_exact_duplicates() {
        let dir = tempdir().unwrap();
        write(dir.path(), "a.bin", &[7u8; 5000]);
        write(dir.path(), "b.bin", &[7u8; 5000]);
        write(dir.path(), "c.bin", &[9u8; 5000]);
        write(dir.path(), "tiny.bin", &[1u8; 10]);

        let groups = run(dir.path());
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].paths.len(), 2);
        assert_eq!(groups[0].size, 5000);
    }

    #[test]
    fn no_false_positives_on_same_size() {
        let dir = tempdir().unwrap();
        write(dir.path(), "a.bin", &[1u8; 4096]);
        write(dir.path(), "b.bin", &[2u8; 4096]);
        assert!(run(dir.path()).is_empty());
    }

    #[test]
    fn finds_dupes_in_subdirs_and_skips_empty() {
        let dir = tempdir().unwrap();
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        write(dir.path(), "x.txt", b"same");
        write(dir.path(), "sub/y.txt", b"same");
        write(dir.path(), "empty1", b"");
        write(dir.path(), "empty2", b"");

        let groups = run(dir.path());
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].paths.len(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn big_files_that_differ_late_are_not_dupes_and_links_are_skipped() {
        let dir = tempdir().unwrap();
        let d = dir.path();
        // 3 MB: several compare buffers, and the difference is past both
        // fingerprinted ends' reach only in the middle.
        let base: Vec<u8> = (0..3_000_000u32).map(|i| (i % 253) as u8).collect();
        let mut late = base.clone();
        late[1_700_000] ^= 1;
        write(d, "a.mov", &base);
        write(d, "b.mov", &base);
        write(d, "c.mov", &late);
        std::os::unix::fs::symlink(d.join("a.mov"), d.join("link.mov")).unwrap();
        // Plenty of small groups so the passes really run on several threads.
        for i in 0..200u32 {
            let data = format!("group {i} ").repeat(1 + i as usize);
            write(d, &format!("x{i}"), data.as_bytes());
            write(d, &format!("y{i}"), data.as_bytes());
        }

        let groups = run(d);
        assert_eq!(groups.len(), 201);
        assert_eq!(groups[0].size, 3_000_000);
        let names: Vec<_> = groups[0].paths.iter().map(|p| Path::new(p).file_name().unwrap().to_string_lossy().to_string()).collect();
        assert_eq!(names, ["a.mov", "b.mov"]);
        assert!(groups[1..].iter().all(|g| g.paths.len() == 2));
    }

    #[test]
    fn sorts_largest_waste_first() {
        let dir = tempdir().unwrap();
        write(dir.path(), "s1", &[1u8; 10]);
        write(dir.path(), "s2", &[1u8; 10]);
        write(dir.path(), "b1", &[2u8; 9000]);
        write(dir.path(), "b2", &[2u8; 9000]);
        let groups = run(dir.path());
        assert_eq!(groups[0].size, 9000);
    }
}
