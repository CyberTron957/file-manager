//! Text preview for the right-side panel: a capped, lossily-decoded read with
//! a binary sniff, so the frontend never has to guess what it received.

use crate::models::TextPreview;
use crate::util::{blocking, mtime_secs};
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

/// Anything larger than this is read only up to the cap. 2 MB keeps a CodeMirror
/// instance responsive and covers all but the most unusual source files —
/// generated bundles and data dumps are exactly what should NOT render inline.
pub const MAX_PREVIEW_BYTES: u64 = 2 * 1024 * 1024;

/// How much of the file to sample when checking for a null byte. Full files
/// under the cap are sniffed in their entirety; this only bounds the sniff on
/// files that are also going to be truncated for size anyway.
const SNIFF_BYTES: usize = 8192;

pub(crate) fn read_text_preview_sync(path: String) -> Result<TextPreview, String> {
    let p = Path::new(&path);
    let meta = std::fs::metadata(p).map_err(|e| e.to_string())?;
    if meta.is_dir() {
        return Err(format!("\"{path}\" is a directory"));
    }
    let total_size = meta.len();
    let modified = mtime_secs(&meta);

    let mut file = File::open(p).map_err(|e| e.to_string())?;
    let cap = MAX_PREVIEW_BYTES.min(total_size) as usize;
    let mut buf = vec![0u8; cap];
    file.read_exact(&mut buf).map_err(|e| e.to_string())?;

    // A null byte anywhere in the sampled prefix is treated as binary — text
    // formats essentially never contain one. Checked before the UTF-8 decode
    // since lossy decoding "succeeds" on any byte sequence and would otherwise
    // mask the signal with replacement characters.
    let sniff_len = buf.len().min(SNIFF_BYTES);
    let is_binary = buf[..sniff_len].contains(&0);

    if is_binary {
        return Ok(TextPreview {
            content: String::new(),
            truncated: false,
            is_binary: true,
            line_count: 0,
            total_size,
            modified,
        });
    }

    let content = String::from_utf8_lossy(&buf).into_owned();
    // Newline count, plus one more only if the file doesn't end on one — the
    // usual "number of lines" convention, so a trailing newline doesn't
    // over-count and a missing one doesn't under-count.
    let line_count = if content.is_empty() {
        0
    } else {
        content.matches('\n').count() + if content.ends_with('\n') { 0 } else { 1 }
    };

    Ok(TextPreview {
        content,
        truncated: (cap as u64) < total_size,
        is_binary: false,
        line_count,
        total_size,
        modified,
    })
}

/// Reads a file for the preview panel: capped at [`MAX_PREVIEW_BYTES`],
/// lossily decoded as UTF-8, and sniffed for binary content up front so the
/// frontend can decide to render a "no preview available" state instead.
#[tauri::command]
pub async fn read_text_preview(path: String) -> Result<TextPreview, String> {
    blocking(move || read_text_preview_sync(path)).await
}

// ── Quick Look documents ────────────────────────────────────

/// What Quick Look rendered for a document the panel can't show natively
/// (Office, iWork, RTF…): the main file of the dumped preview bundle, which
/// the webview loads through the asset protocol. Its attachments sit next
/// to it, so relative references in an HTML preview resolve on their own.
#[derive(serde::Serialize, Clone, Debug)]
pub struct QuickLookPreview {
    /// Absolute path of the bundle's main file (`Preview.html`, `.pdf`…).
    pub file: String,
    /// `html`, `pdf`, `image` or `text` — how the frontend should show it.
    pub kind: String,
}

/// Previews kept on disk; older ones are pruned when a new one is made.
const QL_CACHE_KEEP: usize = 40;
/// A generator that hasn't finished by now isn't going to.
const QL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);

fn ql_kind(file: &Path) -> Option<&'static str> {
    let ext = file.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "html" | "htm" => "html",
        "pdf" => "pdf",
        "png" | "jpg" | "jpeg" | "tiff" | "tif" | "gif" | "heic" => "image",
        "txt" | "rtf" => "text",
        _ => return None,
    })
}

/// The main file inside a `.qlpreview` bundle: `Preview.<ext>`.
fn ql_main_file(bundle: &Path) -> Option<(PathBuf, &'static str)> {
    std::fs::read_dir(bundle).ok()?.flatten().find_map(|e| {
        let p = e.path();
        let stem = p.file_stem()?.to_str()?;
        if stem != "Preview" { return None; }
        ql_kind(&p).map(|k| (p, k))
    })
}

/// Delete all but the newest `keep` cached previews.
fn ql_prune(root: &Path, keep: usize) {
    let Ok(rd) = std::fs::read_dir(root) else { return };
    let mut dirs: Vec<(PathBuf, std::time::SystemTime)> = rd
        .flatten()
        .filter_map(|e| {
            let m = e.metadata().ok()?;
            m.is_dir().then(|| (e.path(), m.modified().unwrap_or(std::time::UNIX_EPOCH)))
        })
        .collect();
    if dirs.len() <= keep { return; }
    dirs.sort_by(|a, b| b.1.cmp(&a.1));
    for (d, _) in dirs.into_iter().skip(keep) {
        let _ = std::fs::remove_dir_all(d);
    }
}

pub(crate) fn quicklook_preview_sync(path: &Path, root: &Path) -> Result<Option<QuickLookPreview>, String> {
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    if meta.is_dir() { return Ok(None); }

    let mtime = meta.modified().ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos()).unwrap_or(0);
    let mut h = blake3::Hasher::new();
    h.update(path.to_string_lossy().as_bytes());
    h.update(&mtime.to_le_bytes());
    h.update(&meta.len().to_le_bytes());
    let out = root.join(&h.finalize().to_hex()[..32]);

    let found = |out: &Path| -> Option<QuickLookPreview> {
        let bundle = std::fs::read_dir(out).ok()?.flatten()
            .map(|e| e.path())
            .find(|p| p.extension().is_some_and(|x| x == "qlpreview"))?;
        let (file, kind) = ql_main_file(&bundle)?;
        Some(QuickLookPreview { file: file.to_string_lossy().into_owned(), kind: kind.into() })
    };
    if let Some(hit) = found(&out) {
        // Touch so pruning keeps what's in use.
        let _ = std::fs::File::open(&out).and_then(|f| f.set_modified(std::time::SystemTime::now()));
        return Ok(Some(hit));
    }

    // Generate into a scratch dir and rename into place, so a half-written
    // bundle is never served from the cache.
    let tmp = root.join(format!(".tmp-{}-{}", std::process::id(), mtime));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
    let mut child = std::process::Command::new("qlmanage")
        .arg("-p").arg("-o").arg(&tmp).arg(path)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("qlmanage: {e}"))?;
    let start = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if start.elapsed() > QL_TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = std::fs::remove_dir_all(&tmp);
                return Err("Quick Look took too long to render this file".into());
            }
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(25)),
            Err(e) => return Err(e.to_string()),
        }
    }
    if found(&tmp).is_none() {
        let _ = std::fs::remove_dir_all(&tmp);
        return Ok(None);
    }
    let _ = std::fs::remove_dir_all(&out);
    std::fs::rename(&tmp, &out).map_err(|e| e.to_string())?;
    ql_prune(root, QL_CACHE_KEEP);
    Ok(found(&out))
}

/// Renders a document through the system's Quick Look generators — the same
/// ones Finder's Space bar uses — so slides, documents and spreadsheets get a
/// real preview. `None` when no generator produces one (archives, disk
/// images, unknown binaries).
#[tauri::command]
pub async fn quicklook_preview(app: tauri::AppHandle, path: String) -> Result<Option<QuickLookPreview>, String> {
    use tauri::Manager;
    let root = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("qlpreview");
    blocking(move || {
        std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
        quicklook_preview_sync(Path::new(&path), &root)
    })
    .await
}

// ── Tests ──────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn s(p: &Path) -> String {
        p.to_string_lossy().to_string()
    }

    #[test]
    fn reads_a_small_text_file_whole() {
        let dir = tempdir().unwrap();
        let p = dir.path().join("hello.txt");
        fs::write(&p, "line one\nline two\n").unwrap();

        let preview = read_text_preview_sync(s(&p)).unwrap();
        assert_eq!(preview.content, "line one\nline two\n");
        assert!(!preview.truncated);
        assert!(!preview.is_binary);
        assert_eq!(preview.line_count, 2);
        assert_eq!(preview.total_size, 18);
    }

    #[test]
    fn reports_zero_lines_for_an_empty_file() {
        let dir = tempdir().unwrap();
        let p = dir.path().join("empty.txt");
        fs::write(&p, b"").unwrap();

        let preview = read_text_preview_sync(s(&p)).unwrap();
        assert_eq!(preview.content, "");
        assert_eq!(preview.line_count, 0);
        assert!(!preview.truncated);
    }

    #[test]
    fn counts_a_final_unterminated_line() {
        let dir = tempdir().unwrap();
        let p = dir.path().join("no_trailing_newline.txt");
        fs::write(&p, "a\nb\nc").unwrap();

        let preview = read_text_preview_sync(s(&p)).unwrap();
        assert_eq!(preview.line_count, 3);
    }

    #[test]
    fn truncates_a_file_larger_than_the_cap() {
        let dir = tempdir().unwrap();
        let p = dir.path().join("big.txt");
        let oversized = vec![b'a'; MAX_PREVIEW_BYTES as usize + 500];
        fs::write(&p, &oversized).unwrap();

        let preview = read_text_preview_sync(s(&p)).unwrap();
        assert!(preview.truncated);
        assert_eq!(preview.content.len(), MAX_PREVIEW_BYTES as usize);
        assert_eq!(preview.total_size, oversized.len() as u64);
    }

    #[test]
    fn flags_a_null_byte_as_binary_and_returns_no_content() {
        let dir = tempdir().unwrap();
        let p = dir.path().join("data.bin");
        let mut bytes = b"PNG".to_vec();
        bytes.push(0);
        bytes.extend_from_slice(b"trailer");
        fs::write(&p, &bytes).unwrap();

        let preview = read_text_preview_sync(s(&p)).unwrap();
        assert!(preview.is_binary);
        assert_eq!(preview.content, "");
        assert_eq!(preview.line_count, 0);
        // Binary detection must not hide the real size from the UI.
        assert_eq!(preview.total_size, bytes.len() as u64);
    }

    #[test]
    fn only_sniffs_the_null_byte_within_the_truncated_slice() {
        // A null byte living past both the sniff window and the read cap must
        // not be found — a file this large is already truncated, and scanning
        // beyond what was read would mean reading the rest of the file anyway.
        let dir = tempdir().unwrap();
        let p = dir.path().join("mixed.bin");
        let mut bytes = vec![b'a'; MAX_PREVIEW_BYTES as usize];
        bytes.push(0);
        fs::write(&p, &bytes).unwrap();

        let preview = read_text_preview_sync(s(&p)).unwrap();
        assert!(!preview.is_binary);
        assert!(preview.truncated);
    }

    #[test]
    fn decodes_invalid_utf8_lossily_instead_of_failing() {
        let dir = tempdir().unwrap();
        let p = dir.path().join("latin1.txt");
        // 0xFF is not valid UTF-8 on its own and contains no null byte.
        let bytes = vec![b'h', b'i', 0xFF, b'!'];
        fs::write(&p, &bytes).unwrap();

        let preview = read_text_preview_sync(s(&p)).unwrap();
        assert!(!preview.is_binary);
        assert!(preview.content.contains('\u{FFFD}'), "invalid bytes become U+FFFD");
    }

    #[test]
    fn rejects_a_directory() {
        let dir = tempdir().unwrap();
        let err = read_text_preview_sync(s(dir.path())).unwrap_err();
        assert!(err.contains("directory"), "unexpected error: {err}");
    }

    #[test]
    fn finds_the_main_file_of_a_quicklook_bundle() {
        let dir = tempdir().unwrap();
        let b = dir.path().join("Deck.pptx.qlpreview");
        fs::create_dir_all(&b).unwrap();
        fs::write(b.join("Attachment1.pdf"), b"%PDF").unwrap();
        fs::write(b.join("PreviewProperties.plist"), b"").unwrap();
        assert!(ql_main_file(&b).is_none(), "attachments alone are not a preview");
        fs::write(b.join("Preview.html"), b"<html>").unwrap();
        let (file, kind) = ql_main_file(&b).unwrap();
        assert!(file.ends_with("Preview.html"));
        assert_eq!(kind, "html");
    }

    #[test]
    fn prunes_all_but_the_newest_previews() {
        let dir = tempdir().unwrap();
        for i in 0..5 {
            let d = dir.path().join(format!("p{i}"));
            fs::create_dir_all(&d).unwrap();
            let t = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_000 + i);
            fs::File::open(&d).unwrap().set_modified(t).unwrap();
        }
        ql_prune(dir.path(), 2);
        let mut left: Vec<_> = fs::read_dir(dir.path()).unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        left.sort();
        assert_eq!(left, ["p3", "p4"]);
    }

    #[test]
    fn surfaces_an_error_for_a_missing_file() {
        let dir = tempdir().unwrap();
        let err = read_text_preview_sync(s(&dir.path().join("ghost.txt"))).unwrap_err();
        assert!(!err.is_empty());
    }
}
