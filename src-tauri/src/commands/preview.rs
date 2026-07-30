//! Text preview for the right-side panel: a capped, lossily-decoded read with
//! a binary sniff, so the frontend never has to guess what it received.

use crate::models::TextPreview;
use crate::util::{blocking, mtime_secs};
use std::fs::File;
use std::io::Read;
use std::path::Path;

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
    fn surfaces_an_error_for_a_missing_file() {
        let dir = tempdir().unwrap();
        let err = read_text_preview_sync(s(&dir.path().join("ghost.txt"))).unwrap_err();
        assert!(!err.is_empty());
    }
}
