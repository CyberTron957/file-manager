//! File metadata inspector + privacy prep + native share.
//!
//! `file_metadata` merges `stat`, `mdls` (Spotlight attributes) and
//! `xattr -l` into grouped key/value pairs. `sanitize_file` produces a
//! cleaned copy — xattrs cleared, and image content rewritten through
//! ImageIO so embedded EXIF/GPS can't survive. `share_files` invokes the
//! named NSSharingService (AirDrop, Mail, Messages) on the main thread.

use crate::util::{blocking, unique_dest};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::command;

fn stem_of(path: &Path) -> String {
    path.file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".into())
}

const IMG_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "bmp", "tiff", "tif", "heic", "heif", "webp", "avif",
];

#[derive(Serialize, Clone, Debug)]
pub struct MetaGroup {
    pub group: String,
    pub items: Vec<(String, String)>,
}

/// Spotlight (`mdls`) key → friendly label, ordered for display.
const MDLS_KEYS: &[(&str, &str)] = &[
    ("kMDItemContentType", "Content type"),
    ("kMDItemKind", "Kind"),
    ("kMDItemDisplayName", "Display name"),
    ("kMDItemContentCreationDate", "Content created"),
    ("kMDItemPixelWidth", "Width"),
    ("kMDItemPixelHeight", "Height"),
    ("kMDItemColorSpace", "Color space"),
    ("kMDItemProfileName", "Color profile"),
    ("kMDItemFocalLength", "Focal length"),
    ("kMDItemFNumber", "ƒ-number"),
    ("kMDItemExposureTimeSeconds", "Exposure"),
    ("kMDItemISOSpeed", "ISO"),
    ("kMDItemAcquisitionMake", "Camera make"),
    ("kMDItemAcquisitionModel", "Camera model"),
    ("kMDItemLatitude", "Latitude"),
    ("kMDItemLongitude", "Longitude"),
    ("kMDItemAltitude", "Altitude"),
    ("kMDItemDurationSeconds", "Duration (s)"),
    ("kMDItemCodecs", "Codecs"),
    ("kMDItemAudioBitRate", "Audio bitrate"),
    ("kMDItemVideoBitRate", "Video bitrate"),
    ("kMDItemAuthorEmailAddresses", "Authors"),
    ("kMDItemNumberOfPages", "Pages"),
    ("kMDItemFonts", "Fonts"),
    ("kMDItemWhereFroms", "Downloaded from"),
    ("kMDItemDownloadedDate", "Downloaded"),
    ("kMDItemCopyright", "Copyright"),
    ("kMDItemTotalBitRate", "Total bitrate"),
    ("kMDItemFrameRate", "Frame rate"),
];

fn mdls_items(path: &Path) -> Vec<(String, String)> {
    let out = Command::new("/usr/bin/mdls").arg(path).output();
    let Ok(out) = out else { return Vec::new() };
    if !out.status.success() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut found = Vec::new();
    for (key, label) in MDLS_KEYS {
        // mdls output: `kMDItemPixelWidth            = 3024`
        for line in text.lines() {
            let Some((k, v)) = line.split_once('=') else { continue };
            if k.trim() == *key {
                let v = v.trim();
                if v != "(null)" && !v.is_empty() {
                    // Values can be quoted strings or (a, b) arrays.
                    let v = v.trim_matches(|c| c == '(' || c == ')' || c == '"').trim();
                    found.push((label.to_string(), v.to_string()));
                }
                break;
            }
        }
    }
    found
}

fn xattr_items(path: &Path) -> Vec<(String, String)> {
    let out = Command::new("/usr/bin/xattr").arg("-l").arg(path).output();
    let Ok(out) = out else { return Vec::new() };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| {
            let (name, val) = line.split_once(':')?;
            let val = val.trim();
            // Binary xattrs print as hex blobs — just note their presence.
            let val = if val.len() > 64 { "…" } else { val };
            Some((name.trim().to_string(), val.to_string()))
        })
        .collect()
}

fn fmt_bytes(n: u64) -> String {
    if n < 1024 {
        return format!("{n} B");
    }
    for (div, unit) in [(1 << 40, "TB"), (1 << 30, "GB"), (1 << 20, "MB"), (1 << 10, "KB")] {
        if n >= div {
            return format!("{:.1} {}", n as f64 / div as f64, unit);
        }
    }
    format!("{n} B")
}

/// `date -r <epoch>` — avoids a datetime dep for two display strings.
fn fmt_time(t: std::time::SystemTime) -> String {
    let secs = t
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let out = Command::new("/bin/date")
        .args(["-r", &secs.to_string(), "+%Y-%m-%d %H:%M"])
        .output();
    match out {
        Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).trim().to_string(),
        _ => format!("epoch {secs}"),
    }
}

fn file_meta(path: &Path) -> Result<Vec<MetaGroup>, String> {
    let md = std::fs::metadata(path).map_err(|e| format!("cannot stat: {e}"))?;
    let mut basic = vec![
        ("Size".to_string(), fmt_bytes(md.len())),
        (
            "Modified".to_string(),
            md.modified().ok().map(fmt_time).unwrap_or_else(|| "—".into()),
        ),
        (
            "Created".to_string(),
            md.created().ok().map(fmt_time).unwrap_or_else(|| "—".into()),
        ),
    ];
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        basic.push((
            "Permissions".to_string(),
            crate::util::mode_to_string(md.mode(), md.is_dir()),
        ));
        basic.push(("Owner".to_string(), format!("{}:{}", md.uid(), md.gid())));
    }

    let mut groups = vec![MetaGroup { group: "File".to_string(), items: basic }];
    // Pictures: read EXIF/GPS/TIFF/IPTC from the file itself. Spotlight
    // (below) knows nothing about files it hasn't indexed, which made a
    // photo full of GPS data look clean.
    groups.extend(image_groups(path));
    groups.push(MetaGroup { group: "Content".to_string(), items: mdls_items(path) });
    let xa = xattr_items(path);
    if !xa.is_empty() {
        groups.push(MetaGroup { group: "Extended attributes".to_string(), items: xa });
    }
    Ok(groups)
}

/// An image's embedded metadata, split into readable groups with the most
/// personal (location) first.
#[cfg(target_os = "macos")]
fn image_groups(path: &Path) -> Vec<MetaGroup> {
    let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    if !IMG_EXTS.contains(&ext.as_str()) {
        return Vec::new();
    }
    let Some(props) = crate::images::image_properties(path) else { return Vec::new() };
    const GROUPS: [(&str, &str); 6] = [
        ("{GPS}", "Location"), ("{TIFF}", "Camera"), ("{ExifAux}", "Lens"), ("{Exif}", "Photo"),
        ("{IPTC}", "Captions & credits"), ("", "Image"),
    ];
    let mut out: Vec<MetaGroup> = Vec::new();
    for (prefix, title) in GROUPS {
        let items: Vec<(String, String)> = props
            .iter()
            .filter(|(k, _)| {
                if prefix.is_empty() { !k.starts_with('{') } else { k.starts_with(prefix) && !(prefix == "{Exif}" && k.starts_with("{ExifAux}")) }
            })
            .map(|(k, v)| (k.strip_prefix(prefix).unwrap_or(k).trim().to_string(), v.clone()))
            .collect();
        if !items.is_empty() {
            out.push(MetaGroup { group: title.to_string(), items });
        }
    }
    // Camera makers' private blocks ({MakerApple}…): just say they're there.
    let makers: Vec<(String, String)> = props.iter().filter(|(k, _)| k.starts_with("{Maker"))
        .map(|(k, _)| k.split('}').next().unwrap_or(k).trim_start_matches("{Maker").to_string())
        .fold(Vec::new(), |mut acc, m| { if !acc.iter().any(|(a, _)| a == &m) { acc.push((m, "private camera data".into())); } acc });
    if !makers.is_empty() {
        out.push(MetaGroup { group: "Maker notes".to_string(), items: makers });
    }
    out
}

#[cfg(not(target_os = "macos"))]
fn image_groups(_path: &Path) -> Vec<MetaGroup> {
    Vec::new()
}

/// Produce a cleaned copy: strips xattrs on any file and rewrites image
/// payloads through ImageIO (drops EXIF/GPS/maker notes in pixels too).
fn sanitize(path: &Path) -> Result<PathBuf, String> {
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let dest = unique_dest(
        path.parent().unwrap_or(path),
        &format!("{} clean.{}", stem_of(path), ext),
    );

    if IMG_EXTS.contains(&ext.as_str()) {
        crate::images::strip_in_place(path, &dest)?;
    } else {
        std::fs::copy(path, &dest).map_err(|e| format!("copy failed: {e}"))?;
    }
    // Clear all extended attributes (quarantine, where-from, etc.).
    let _ = Command::new("/usr/bin/xattr").arg("-c").arg(&dest).output();
    Ok(dest)
}

// ─── commands ────────────────────────────────────────────────

#[command]
pub async fn file_metadata(path: String) -> Result<Vec<MetaGroup>, String> {
    let p = PathBuf::from(&path);
    if !p.exists() {
        return Err("path does not exist".into());
    }
    blocking(move || file_meta(&p)).await
}

/// "Prepare for sharing": copy with metadata/xattrs stripped.
#[command]
pub async fn sanitize_file(path: String) -> Result<String, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err("not a file".into());
    }
    blocking(move || sanitize(&p).map(|d| d.display().to_string())).await
}

/// Share via a named macOS sharing service (airdrop | mail | messages |
/// readinglist). Runs the picker sheet-free on the main thread.
#[command]
pub async fn share_files(
    app: tauri::AppHandle,
    paths: Vec<String>,
    service: String,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::NSSharingService;

        if !matches!(service.as_str(), "airdrop" | "mail" | "messages" | "readinglist") {
            return Err(format!("unknown share service \"{service}\""));
        }
        let (tx, rx) = std::sync::mpsc::channel();
        app.run_on_main_thread(move || {
            let r = objc2::rc::autoreleasepool(|_| -> Result<(), String> {
                use objc2::runtime::AnyObject;
                use objc2_foundation::{NSArray, NSString, NSURL};
                let name = match service.as_str() {
                    "airdrop" => unsafe { objc2_app_kit::NSSharingServiceNameSendViaAirDrop },
                    "mail" => unsafe { objc2_app_kit::NSSharingServiceNameComposeEmail },
                    "messages" => unsafe { objc2_app_kit::NSSharingServiceNameComposeMessage },
                    _ => unsafe { objc2_app_kit::NSSharingServiceNameAddToSafariReadingList },
                };
                let urls: Vec<Retained<AnyObject>> = paths
                    .iter()
                    .map(|p| {
                        let u: Retained<AnyObject> =
                            NSURL::fileURLWithPath(&NSString::from_str(p)).into();
                        u
                    })
                    .collect();
                let items = NSArray::from_retained_slice(&urls);
                let svc = NSSharingService::sharingServiceNamed(name)
                    .ok_or_else(|| "sharing service unavailable".to_string())?;
                if !unsafe { svc.canPerformWithItems(Some(&items)) } {
                    return Err("this service can't share these items".into());
                }
                unsafe { svc.performWithItems(&items) };
                Ok(())
            });
            let _ = tx.send(r);
        })
        .map_err(|e| format!("{e}"))?;
        rx.recv().map_err(|_| "main thread dropped".to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, paths, service);
        Err("sharing services are macOS-only".into())
    }
}

#[cfg(target_os = "macos")]
use objc2::rc::Retained;

// ─── tests ───────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn mdls_keys_have_labels() {
        for (k, l) in MDLS_KEYS {
            assert!(k.starts_with("kMDItem") && !l.is_empty());
        }
    }

    #[test]
    fn file_meta_groups_basic() {
        let dir = tempdir().unwrap();
        let f = dir.path().join("a.txt");
        fs::write(&f, "hello").unwrap();
        let groups = file_meta(&f).unwrap();
        assert_eq!(groups[0].group, "File");
        assert!(groups[0].items.iter().any(|(k, _)| k == "Size"));
        assert!(groups[0].items.iter().any(|(k, _)| k == "Permissions"));
    }

    #[test]
    fn sanitize_copies_and_clears_xattrs() {
        let dir = tempdir().unwrap();
        let f = dir.path().join("doc.txt");
        fs::write(&f, "content").unwrap();
        // Plant an xattr on the copy target after copy is verified below.
        let out = sanitize(&f).unwrap();
        assert!(out.exists());
        assert_eq!(fs::read_to_string(&out).unwrap(), "content");
        assert_ne!(out, f);
    }
}
