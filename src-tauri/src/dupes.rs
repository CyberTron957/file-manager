//! Duplicate file finder. Three passes, cheapest first: group by size,
//! fingerprint survivors with FNV-1a over the first+last 64 KiB, then
//! byte-compare only the files that still look identical. Byte-compare is
//! the authority — hash collisions can never produce a false duplicate.

use crate::util::blocking;
use serde::Serialize;
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

#[derive(Debug, Serialize)]
pub struct DuplicateGroup {
    pub size: u64,
    pub paths: Vec<String>,
}

/// Walk `root`, collecting regular files (symlinks skipped — a link and its
/// target are not duplicates).
fn collect(root: &Path, out: &mut Vec<(PathBuf, u64)>) {
    let Ok(rd) = std::fs::read_dir(root) else { return };
    for entry in rd.flatten() {
        let p = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            // file_type() on DirEntry does NOT follow symlinks.
            if !entry.file_type().map(|t| t.is_symlink()).unwrap_or(false) {
                collect(&p, out);
            }
        } else if meta.is_file() && meta.len() > 0 {
            out.push((p, meta.len()));
        }
    }
}

/// FNV-1a over the first and last 64 KiB — a cheap near-duplicate prefilter.
fn fingerprint(path: &Path, size: u64) -> Option<u64> {
    let mut f = File::open(path).ok()?;
    const CHUNK: u64 = 64 * 1024;
    let mut hash = 0xcbf29ce484222325u64;
    let mut buf = vec![0u8; CHUNK.min(size) as usize];
    let mut absorb = |data: &[u8]| {
        for &b in data {
            hash ^= b as u64;
            hash = hash.wrapping_mul(0x100000001b3);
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

fn files_equal(a: &Path, b: &Path) -> bool {
    let (Ok(mut fa), Ok(mut fb)) = (File::open(a), File::open(b)) else {
        return false;
    };
    let (mut ba, mut bb) = ([0u8; 8192], [0u8; 8192]);
    loop {
        let na = fa.read(&mut ba).unwrap_or(0);
        let nb = fb.read(&mut bb).unwrap_or(0);
        if na != nb || ba[..na] != bb[..nb] {
            return false;
        }
        if na == 0 {
            return true;
        }
    }
}

/// Split a same-fingerprint candidate list into groups of truly identical
/// files by pairwise byte-compare against each group's representative.
fn byte_groups(candidates: Vec<PathBuf>) -> Vec<Vec<PathBuf>> {
    let mut groups: Vec<Vec<PathBuf>> = Vec::new();
    'outer: for path in candidates {
        for g in &mut groups {
            if files_equal(&g[0], &path) {
                g.push(path);
                continue 'outer;
            }
        }
        groups.push(vec![path]);
    }
    groups.into_iter().filter(|g| g.len() > 1).collect()
}

pub fn run(root: &Path) -> Vec<DuplicateGroup> {
    let mut files = Vec::new();
    collect(root, &mut files);

    let mut by_size: HashMap<u64, Vec<PathBuf>> = HashMap::new();
    for (p, size) in files {
        by_size.entry(size).or_default().push(p);
    }

    let mut out = Vec::new();
    for (size, group) in by_size {
        if group.len() < 2 {
            continue;
        }
        // Fingerprint pass: only same-fingerprint files can be dupes.
        let mut by_fp: HashMap<u64, Vec<PathBuf>> = HashMap::new();
        for p in group {
            if let Some(fp) = fingerprint(&p, size) {
                by_fp.entry(fp).or_default().push(p);
            }
        }
        for (_, candidates) in by_fp {
            if candidates.len() < 2 {
                continue;
            }
            for g in byte_groups(candidates) {
                out.push(DuplicateGroup {
                    size,
                    paths: g.iter().map(|p| p.to_string_lossy().to_string()).collect(),
                });
            }
        }
    }
    // Largest recoverable waste first.
    out.sort_by_key(|g| std::cmp::Reverse(g.size * g.paths.len() as u64));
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
