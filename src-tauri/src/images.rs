//! Image tools. Conversion, resize and quality compression shell out to
//! `sips` — it ships with every macOS, knows every ImageIO format and needs
//! no bundled codec. Metadata stripping goes through ImageIO directly:
//! `CGImageDestinationAddImageFromSource` with no properties dictionary
//! copies pixel data but drops EXIF/GPS/IPTC — the reason people upload
//! photos to random websites today.

use crate::util::{blocking, unique_dest};
use std::path::{Path, PathBuf};
use std::process::Command;

fn stem_of(path: &Path) -> String {
    path.file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "image".into())
}

fn out_for(source: &Path, suffix: &str, ext: &str) -> PathBuf {
    unique_dest(
        source.parent().unwrap_or(source),
        &format!("{}{}.{}", stem_of(source), suffix, ext),
    )
}

/// Run `sips` with stderr captured so failures say something useful.
fn sips(args: &[String]) -> Result<(), String> {
    let out = Command::new("sips")
        .args(args)
        .output()
        .map_err(|e| format!("cannot run sips: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    let msg = stderr.lines().next().unwrap_or("conversion failed");
    Err(format!("sips: {}", msg.trim()))
}

fn convert_one(
    src: &Path,
    format: &str,
    quality: Option<u8>,
    max_dim: Option<u32>,
    suffix: &str,
    ext: &str,
) -> Result<PathBuf, String> {
    let dest = out_for(src, suffix, ext);
    let mut args = vec!["-s".into(), "format".into(), format.into()];
    if let Some(q) = quality {
        args.push("-s".into());
        args.push("formatOptions".into());
        args.push(q.clamp(1, 100).to_string());
    }
    if let Some(m) = max_dim {
        args.push("-Z".into());
        args.push(m.clamp(1, 20000).to_string());
    }
    args.push(src.to_string_lossy().to_string());
    args.push("--out".into());
    args.push(dest.to_string_lossy().to_string());
    sips(&args)?;
    Ok(dest)
}

// ── Metadata stripping via ImageIO (macOS) ─────────────────

#[cfg(target_os = "macos")]
pub(crate) fn strip_in_place(src: &Path, dest: &Path) -> Result<(), String> {
    use objc2::rc::autoreleasepool;
    use objc2_core_foundation::CFURL;
    use objc2_foundation::{NSString, NSURL};
    use objc2_image_io::{CGImageDestination, CGImageSource};

    autoreleasepool(|_| {
        let in_url = NSURL::fileURLWithPath(&NSString::from_str(&src.to_string_lossy()));
        let out_url = NSURL::fileURLWithPath(&NSString::from_str(&dest.to_string_lossy()));
        // NSURL is toll-free bridged to CFURL.
        let in_cf: &CFURL = unsafe { &*(&*in_url as *const NSURL as *const CFURL) };
        let out_cf: &CFURL = unsafe { &*(&*out_url as *const NSURL as *const CFURL) };

        let source = unsafe { CGImageSource::with_url(in_cf, None) }
            .ok_or_else(|| format!("cannot read \"{}\"", src.display()))?;
        let uti = unsafe { source.r#type() }
            .ok_or_else(|| "cannot determine image type".to_string())?;
        let count = unsafe { source.count() };
        let dst = unsafe { CGImageDestination::with_url(out_cf, &uti, count.max(1), None) }
            .ok_or_else(|| format!("cannot write \"{}\"", dest.display()))?;
        for i in 0..count.max(1) {
            // No properties dict → no EXIF/GPS/IPTC carried over.
            unsafe { dst.add_image_from_source(&source, i, None) };
        }
        if unsafe { dst.finalize() } {
            Ok(())
        } else {
            Err(format!("could not write \"{}\"", dest.display()))
        }
    })
}

#[cfg(not(target_os = "macos"))]
fn strip_in_place(_src: &Path, _dest: &Path) -> Result<(), String> {
    Err("metadata stripping is only available on macOS".into())
}

// ── Commands ────────────────────────────────────────────────

/// Convert format, optionally resize to fit a max dimension, optionally set
/// encode quality (jpeg/heic only — sips ignores it elsewhere).
#[tauri::command]
pub async fn image_convert(
    path: String,
    format: String,
    quality: Option<u8>,
    max_dim: Option<u32>,
) -> Result<String, String> {
    blocking(move || {
        let src = Path::new(&path);
        // ImageIO decodes WebP but ships no encoder, so sips would fail with
        // "Can't write format: org.webmproject.webp" after creating nothing.
        if format.eq_ignore_ascii_case("webp") {
            return Err("macOS can't write WebP images; pick another format".into());
        }
        let ext = match format.as_str() {
            "jpeg" => "jpg",
            f => f,
        };
        convert_one(src, &format, quality, max_dim, "", ext)
            .map(|p| p.to_string_lossy().to_string())
    })
    .await
}

/// Iteratively lower JPEG quality (then shrink dimensions) until the output
/// fits `target_kb`. Always produces a JPEG — that's what "must be under
/// 1 MB" upload forms accept.
#[tauri::command]
pub async fn image_compress(path: String, target_kb: u64) -> Result<String, String> {
    blocking(move || {
        let src = Path::new(&path);
        let target = target_kb.saturating_mul(1024).max(16 * 1024);
        let dest = out_for(src, " optimized", "jpg");
        let tmp = src
            .parent()
            .unwrap_or(src)
            .join(format!(".fm-compress-{}-{}.jpg", std::process::id(), stem_of(src)));

        let mut shrink = 0u32;
        let mut result: Result<PathBuf, String> =
            Err("compression produced nothing".into());
        'outer: for _round in 0..4 {
            for q in [85u8, 65, 50, 35, 22, 12] {
                let mut args = vec![
                    "-s".into(),
                    "format".into(),
                    "jpeg".into(),
                    "-s".into(),
                    "formatOptions".into(),
                    q.to_string(),
                ];
                if shrink > 0 {
                    let base = 2000u32.saturating_sub(shrink * 500);
                    args.push("-Z".into());
                    args.push(base.to_string());
                }
                args.push(src.to_string_lossy().to_string());
                args.push("--out".into());
                args.push(tmp.to_string_lossy().to_string());
                sips(&args)?;
                let size = std::fs::metadata(&tmp).map(|m| m.len()).unwrap_or(u64::MAX);
                if size <= target {
                    std::fs::rename(&tmp, &dest).map_err(|e| e.to_string())?;
                    result = Ok(dest.clone());
                    break 'outer;
                }
                result = Err(format!(
                    "smallest result is {}; target was {} bytes",
                    size, target
                ));
            }
            shrink += 1;
        }
        let _ = std::fs::remove_file(&tmp);
        result.map(|p| p.to_string_lossy().to_string())
    })
    .await
}

/// Re-write the image through ImageIO with no metadata properties.
#[tauri::command]
pub async fn image_strip_metadata(path: String) -> Result<String, String> {
    blocking(move || {
        let src = Path::new(&path);
        let ext = src
            .extension()
            .map(|e| e.to_string_lossy().to_string())
            .unwrap_or_else(|| "jpg".into());
        let dest = out_for(src, " clean", &ext);
        strip_in_place(src, &dest).map(|_| dest.to_string_lossy().to_string())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn out_for_dedupes() {
        let dir = tempdir().unwrap();
        let src = dir.path().join("photo.png");
        std::fs::write(&src, b"x").unwrap();
        let a = out_for(&src, "", "jpg");
        std::fs::write(&a, b"x").unwrap();
        let b = out_for(&src, "", "jpg");
        assert_ne!(a, b);
    }
}
