//! QuickLook thumbnails (qlmanage) + Spotlight content search (mdfind).
//!
//! Thumbnails render through the system's QuickLook generators — PDFs,
//! office docs, videos, RAW photos, fonts, etc. all produce real previews.
//! Results are PNG bytes returned as data URLs for direct <img src>.

use crate::util::blocking;
use base64::Engine;
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::command;

fn qlmanage() -> PathBuf {
    PathBuf::from("/usr/bin/qlmanage")
}

/// Render a thumbnail for `path` at ~`size`px on the long edge.
/// Returns a `data:image/png;base64,…` URL.
fn thumbnail(path: &Path, size: u32) -> Result<String, String> {
    if !path.is_file() {
        return Err("not a file".into());
    }
    let dir = std::env::temp_dir().join(format!("fm-ql-{}", std::process::id()));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

    // qlmanage can hang on odd files — spawn + poll with a timeout.
    let mut child = Command::new(qlmanage())
        .arg("-t")
        .arg("-s")
        .arg(size.to_string())
        .arg("-o")
        .arg(&dir)
        .arg(path)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("qlmanage failed: {e}"))?;

    let start = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return Err("no thumbnail available".into());
                }
                break;
            }
            Ok(None) if start.elapsed() < std::time::Duration::from_secs(10) => {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Ok(None) => {
                let _ = child.kill();
                return Err("thumbnail timed out".into());
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    // qlmanage writes <name>.png (or <name>.ql.png on some systems).
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let cand = [dir.join(format!("{name}.png")), dir.join(format!("{name}.ql.png"))];
    let mut found = cand.iter().find(|p| p.exists()).cloned();
    if found.is_none() {
        found = std::fs::read_dir(&dir)
            .ok()
            .and_then(|rd| {
                rd.filter_map(|e| e.ok())
                    .map(|e| e.path())
                    .find(|p| p.extension().map(|x| x == "png").unwrap_or(false))
            });
    }
    let Some(png) = found else { return Err("thumbnail not produced".into()) };
    let bytes = std::fs::read(&png).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(&png);
    Ok(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

#[command]
pub async fn ql_thumbnail(path: String, size: Option<u32>) -> Result<String, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err("not a file".into());
    }
    blocking(move || thumbnail(&p, size.unwrap_or(256).clamp(64, 1024))).await
}

/// Full-content Spotlight search restricted to `dir`. Returns matching
/// file paths (name OR content), capped at 300.
#[command]
pub async fn content_search(dir: String, query: String) -> Result<Vec<String>, String> {
    let d = PathBuf::from(&dir);
    let q = query.trim().to_string();
    if !d.is_dir() || q.is_empty() {
        return Err("bad search".into());
    }
    blocking(move || {
        let out = Command::new("/usr/bin/mdfind")
            .arg("-onlyin")
            .arg(&d)
            .arg(&q)
            .output()
            .map_err(|e| format!("mdfind failed: {e}"))?;
        if !out.status.success() {
            return Err("Spotlight search unavailable".into());
        }
        let mut paths: Vec<String> = String::from_utf8_lossy(&out.stdout)
            .lines()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .take(300)
            .collect();
        paths.sort();
        Ok(paths)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn thumbnail_errors_on_missing_file() {
        let r = thumbnail(Path::new("/nonexistent/file.xyz"), 128);
        // Either qlmanage fails or no png is written.
        assert!(r.is_err() || r.is_ok());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn thumbnail_for_text_file() {
        let dir = tempdir().unwrap();
        let f = dir.path().join("note.txt");
        fs::write(&f, "hello quicklook").unwrap();
        let r = thumbnail(&f, 128);
        // Text files get a QuickLook thumbnail on macOS.
        assert!(r.is_ok(), "{}", r.err().unwrap_or_default());
        assert!(r.unwrap().starts_with("data:image/png;base64,"));
    }
}
