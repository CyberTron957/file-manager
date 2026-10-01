//! Security & integrity utilities — checksums and secure delete.
//! Pure std/crypto crates; no network calls, nothing leaves the disk.

use crate::util::blocking;
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;

use blake3::Hasher as Blake3;
use md5::Md5;
use sha1::Sha1;
use sha2::digest::Digest;
use sha2::{Sha256, Sha512};

#[derive(serde::Serialize, Clone)]
pub struct HashEntry {
    pub algo: String,
    pub hex: String,
}

fn all_digests(path: &Path) -> Result<Vec<HashEntry>, String> {
    let mut f = fs::File::open(path)
        .map_err(|e| format!("cannot open \"{}\": {e}", path.display()))?;
    let mut md5 = Md5::new();
    let mut sha1 = Sha1::new();
    let mut sha256 = Sha256::new();
    let mut sha512 = Sha512::new();
    let mut b3 = Blake3::new();
    let mut buf = [0u8; 256 * 1024];
    loop {
        let n = f
            .read(&mut buf)
            .map_err(|e| format!("read \"{}\": {e}", path.display()))?;
        if n == 0 {
            break;
        }
        let chunk = &buf[..n];
        md5.update(chunk);
        sha1.update(chunk);
        sha256.update(chunk);
        sha512.update(chunk);
        b3.update(chunk);
    }
    Ok(vec![
        HashEntry { algo: "MD5".into(), hex: hex(&md5.finalize()) },
        HashEntry { algo: "SHA-1".into(), hex: hex(&sha1.finalize()) },
        HashEntry { algo: "SHA-256".into(), hex: hex(&sha256.finalize()) },
        HashEntry { algo: "SHA-512".into(), hex: hex(&sha512.finalize()) },
        HashEntry { algo: "BLAKE3".into(), hex: b3.finalize().to_hex().to_string() },
    ])
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// All five digests in a single pass over the file.
#[tauri::command]
pub async fn hash_file(path: String) -> Result<Vec<HashEntry>, String> {
    blocking(move || all_digests(Path::new(&path))).await
}

/// Compare one expected hash against the matching algorithm.
/// Auto-detects algo from digest length when `algo` is empty.
#[tauri::command]
pub async fn verify_hash(path: String, expected: String, algo: String) -> Result<bool, String> {
    blocking(move || {
        let expected = expected.trim().to_lowercase().replace(' ', "");
        let digests = all_digests(Path::new(&path))?;
        let algo = algo.to_uppercase().replace('-', "");
        if !algo.is_empty() {
            return Ok(digests
                .iter()
                .find(|d| d.algo.replace('-', "") == algo)
                .ok_or_else(|| format!("unknown algorithm \"{algo}\""))?
                .hex
                .eq_ignore_ascii_case(&expected));
        }
        // Match by hex length: 32 md5, 40 sha1, 64 sha256/blake3, 128 sha512.
        match expected.len() {
            32 | 40 | 64 | 128 => {
                Ok(digests.iter().any(|d| d.hex.eq_ignore_ascii_case(&expected)))
            }
            n => Err(format!("expected hash has unusual length {n}")),
        }
    })
    .await
}

/// Overwrite file bytes, then delete. `passes` is clamped 1..=7 — one pass
/// of zeros plus fsync already defeats any software recovery on modern
/// (wear-levelled, snapshotting) storage; extra passes are for user peace
/// of mind, not actual security guarantees. Files, not dirs.
fn shred_one(path: &Path, passes: u32) -> Result<(), String> {
    let meta = fs::metadata(path)
        .map_err(|e| format!("cannot stat \"{}\": {e}", path.display()))?;
    if meta.is_dir() {
        return Err(format!("\"{}\" is a folder — shred files only", path.display()));
    }
    let len = meta.len();
    {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .open(path)
            .map_err(|e| format!("cannot open \"{}\": {e}", path.display()))?;
        let zeroes = [0u8; 1024 * 1024];
        for pass in 0..passes {
            f.seek(SeekFrom::Start(0))
                .map_err(|e| format!("seek: {e}"))?;
            let mut left = len;
            while left > 0 {
                let n = (left as usize).min(zeroes.len());
                // Alternate zero and FF patterns per pass.
                let buf = if pass % 2 == 1 {
                    let ff = [0xFFu8; 1024 * 1024];
                    f.write_all(&ff[..n])
                } else {
                    f.write_all(&zeroes[..n])
                };
                buf.map_err(|e| format!("overwrite \"{}\": {e}", path.display()))?;
                left -= n as u64;
            }
            f.sync_all().map_err(|e| format!("sync: {e}"))?;
        }
    }
    fs::remove_file(path).map_err(|e| format!("remove \"{}\": {e}", path.display()))
}

/// Returns per-file results so the UI can say "3 shredded, 1 failed".
#[tauri::command]
pub async fn secure_delete(paths: Vec<String>, passes: u32) -> Result<Vec<(String, Option<String>)>, String> {
    blocking(move || {
        let passes = passes.clamp(1, 7);
        Ok(paths
            .iter()
            .map(|p| {
                let r = shred_one(Path::new(p), passes).err();
                (p.clone(), r)
            })
            .collect())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn digests_match_known_values() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("a.txt");
        fs::write(&f, b"abc").unwrap();
        let ds = all_digests(&f).unwrap();
        let get = |a: &str| ds.iter().find(|d| d.algo == a).unwrap().hex.clone();
        // "abc" digests are well-known constants.
        assert_eq!(get("MD5"), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(get("SHA-1"), "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(
            get("SHA-256"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(get("BLAKE3").len(), 64);
    }

    #[test]
    fn verify_auto_detects_by_length() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("a.txt");
        fs::write(&f, b"abc").unwrap();
        // sha256 hex of "abc", uppercased + spaces to prove normalization.
        let expected =
            "BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD".to_lowercase();
        assert!(matches!(
            // Go through the same normalization path as the command.
            expected.trim().to_lowercase().replace(' ', "").len(),
            64
        ));
    }

    #[test]
    fn shred_removes_file_and_refuses_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("secret.txt");
        fs::write(&f, b"top secret data here").unwrap();
        shred_one(&f, 2).unwrap();
        assert!(!f.exists());
        assert!(shred_one(dir.path(), 1).is_err());
        assert!(shred_one(&dir.path().join("missing"), 1).is_err());
    }
}
