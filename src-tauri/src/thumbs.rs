//! Thumbnails (ImageIO / QuickLook) + Spotlight content search (mdfind).
//!
//! Image formats are thumbnailed in-process through ImageIO; everything
//! else goes to QLThumbnailGenerator. Generation is bounded by a small
//! semaphore so a large folder cannot fan out into dozens of concurrent
//! generator jobs the way per-file `qlmanage` did, and finished thumbnails
//! are cached on disk under the app cache dir keyed by path/mtime/size.
//! Results are returned as raw image bytes over binary IPC — no base64.

use crate::util::blocking;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Condvar, Mutex, OnceLock};
use tauri::command;

/// Bump when the cache format or generation semantics change, so stale
/// entries key differently instead of being served forever.
const CACHE_VERSION: u32 = 1;

/// Extensions ImageIO can decode directly — it is ~50x cheaper than a
/// QuickLook round-trip, so these never leave the process.
const IMAGEIO_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "heic", "heif", "tif", "tiff",
    "dng", "cr2", "cr3", "nef", "arw", "raf", "orf", "rw2", "psd",
];

/// Counting semaphore for thumbnail generation. `available_parallelism/2`
/// (clamped to 2..=4) keeps generation parallel without saturating the CPU.
struct Permits {
    free: Mutex<usize>,
    cond: Condvar,
}

struct Permit<'a> {
    permits: &'a Permits,
}

impl Permits {
    fn acquire(&self) -> Permit<'_> {
        let mut free = self.free.lock().unwrap();
        while *free == 0 {
            free = self.cond.wait(free).unwrap();
        }
        *free -= 1;
        Permit { permits: self }
    }
}

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        *self.permits.free.lock().unwrap() += 1;
        self.permits.cond.notify_one();
    }
}

static GEN_PERMITS: OnceLock<Permits> = OnceLock::new();

fn gen_permits() -> &'static Permits {
    GEN_PERMITS.get_or_init(|| {
        let cores = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(2);
        Permits {
            free: Mutex::new((cores / 2).clamp(2, 4)),
            cond: Condvar::new(),
        }
    })
}

fn cache_key(path: &Path, size: u32, meta: &std::fs::Metadata) -> String {
    let mtime_nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut h = blake3::Hasher::new();
    h.update(path.to_string_lossy().as_bytes());
    h.update(&size.to_le_bytes());
    h.update(&mtime_nanos.to_le_bytes());
    h.update(&meta.len().to_le_bytes());
    h.update(&CACHE_VERSION.to_le_bytes());
    h.finalize().to_hex().to_string()
}

/// `thumbs/<first 2 hex>/<full hex>` — fan-out keeps any one directory small.
fn cache_file(cache_dir: &Path, key: &str) -> PathBuf {
    cache_dir.join(&key[..2]).join(key)
}

/// Atomic write: a uniquely named sibling temp file, then rename. The temp
/// suffix carries a counter so two threads generating the same key cannot
/// interleave writes into one file.
fn cache_write(cache_dir: &Path, key: &str, bytes: &[u8]) -> std::io::Result<()> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
    let sub = cache_dir.join(&key[..2]);
    std::fs::create_dir_all(&sub)?;
    let tmp = sub.join(format!("{}.{}.tmp", key, TMP_SEQ.fetch_add(1, Ordering::Relaxed)));
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, sub.join(key))
}

/// Trim the disk cache: when it exceeds `max_bytes`, delete oldest files
/// (by mtime) until it fits under `target_bytes`. Runs once at startup.
pub fn prune_thumb_cache(dir: &Path, max_bytes: u64, target_bytes: u64) {
    let mut files: Vec<(PathBuf, u64, std::time::SystemTime)> = Vec::new();
    let Ok(subs) = std::fs::read_dir(dir) else { return };
    for sub in subs.flatten() {
        if !sub.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        let Ok(rd) = std::fs::read_dir(sub.path()) else { continue };
        for e in rd.flatten() {
            let Ok(m) = e.metadata() else { continue };
            if m.is_file() {
                files.push((e.path(), m.len(), m.modified().unwrap_or(std::time::UNIX_EPOCH)));
            }
        }
    }
    let mut total: u64 = files.iter().map(|f| f.1).sum();
    if total <= max_bytes {
        return;
    }
    files.sort_by_key(|f| f.2);
    for (p, len, _) in files {
        if total <= target_bytes {
            break;
        }
        if std::fs::remove_file(&p).is_ok() {
            total = total.saturating_sub(len);
        }
    }
}

fn thumbnail_bytes(path: &Path, size: u32, cache_dir: &Path) -> Result<Vec<u8>, String> {
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    // An `.app` is a folder on disk but one file to the user — Quick Look
    // renders its icon (the Open With menu shows these).
    let is_app = meta.is_dir() && path.extension().is_some_and(|e| e.eq_ignore_ascii_case("app"));
    if !meta.is_file() && !is_app {
        return Err("not a file".into());
    }
    let key = cache_key(path, size, &meta);
    let file = cache_file(cache_dir, &key);
    if let Ok(bytes) = std::fs::read(&file) {
        return Ok(bytes);
    }
    let _permit = gen_permits().acquire();
    // A concurrent request may have populated the cache while we waited.
    if let Ok(bytes) = std::fs::read(&file) {
        return Ok(bytes);
    }
    let bytes = generate(path, size)?;
    let _ = cache_write(cache_dir, &key, &bytes);
    Ok(bytes)
}

fn generate(path: &Path, size: u32) -> Result<Vec<u8>, String> {
    let ext = path
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    platform_generate(path, &ext, size)
}

/// Render `path` at ~`size`px on the long edge. ImageIO handles the formats
/// it can decode; everything else falls through to QuickLook so PDFs,
/// office docs and videos still get real previews.
#[cfg(target_os = "macos")]
fn platform_generate(path: &Path, ext: &str, size: u32) -> Result<Vec<u8>, String> {
    if IMAGEIO_EXTS.contains(&ext) {
        if let Some(bytes) = imageio_thumb(path, size)? {
            return Ok(bytes);
        }
    }
    quicklook_thumb(path, size)
}

#[cfg(not(target_os = "macos"))]
fn platform_generate(_path: &Path, _ext: &str, _size: u32) -> Result<Vec<u8>, String> {
    Err("thumbnails are macOS-only".into())
}

/// A CGImage with real alpha data must stay PNG (JPEG has no alpha);
/// everything else encodes smaller as JPEG.
#[cfg(target_os = "macos")]
fn cgimage_has_alpha(img: &objc2_core_graphics::CGImage) -> bool {
    use objc2_core_graphics::{CGImage, CGImageAlphaInfo};
    !matches!(
        CGImage::alpha_info(Some(img)),
        CGImageAlphaInfo::None
            | CGImageAlphaInfo::NoneSkipFirst
            | CGImageAlphaInfo::NoneSkipLast
    )
}

/// Encode a CGImage to PNG (alpha) or JPEG q0.8 (opaque) in memory.
#[cfg(target_os = "macos")]
fn encode_cgimage(img: &objc2_core_graphics::CGImage) -> Result<Vec<u8>, String> {
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2_core_foundation::{CFDictionary, CFMutableData, CFString};
    use objc2_foundation::{NSDictionary, NSNumber, NSString};
    use objc2_image_io::{kCGImageDestinationLossyCompressionQuality, CGImageDestination};

    let jpeg = !cgimage_has_alpha(img);
    let uti = CFString::from_static_str(if jpeg { "public.jpeg" } else { "public.png" });
    let data = CFMutableData::new(None, 0).ok_or("cannot create data buffer")?;
    let dest = unsafe { CGImageDestination::with_data(&data, &uti, 1, None) }
        .ok_or("cannot create image destination")?;
    let props: Option<Retained<NSDictionary<NSString, AnyObject>>> = jpeg.then(|| {
        let q: Retained<AnyObject> = NSNumber::new_f64(0.8).into();
        NSDictionary::from_slices(
            &[unsafe { ns_key(kCGImageDestinationLossyCompressionQuality) }],
            &[&*q],
        )
    });
    // NSDictionary is toll-free bridged to CFDictionary.
    let opts = props
        .as_ref()
        .map(|d| unsafe { &*(&**d as *const _ as *const CFDictionary) });
    unsafe { dest.add_image(img, opts) };
    if !unsafe { dest.finalize() } {
        return Err("encode failed".into());
    }
    let len = data.length() as usize;
    let ptr = CFMutableData::mutable_byte_ptr(Some(&data));
    if len == 0 || ptr.is_null() {
        return Err("encode produced no data".into());
    }
    Ok(unsafe { std::slice::from_raw_parts(ptr, len) }.to_vec())
}

/// CFString constants (the ImageIO option keys) are toll-free bridged to
/// NSString, so they can key an NSDictionary without conversion.
#[cfg(target_os = "macos")]
fn ns_key(k: &'static objc2_core_foundation::CFString) -> &'static objc2_foundation::NSString {
    unsafe { &*(k as *const objc2_core_foundation::CFString as *const objc2_foundation::NSString) }
}

#[cfg(target_os = "macos")]
fn imageio_thumb(path: &Path, size: u32) -> Result<Option<Vec<u8>>, String> {
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::AnyObject;
    use objc2_core_foundation::{CFDictionary, CFURL};
    use objc2_foundation::{NSDictionary, NSNumber, NSString, NSURL};
    use objc2_image_io::{
        kCGImageSourceCreateThumbnailFromImageAlways,
        kCGImageSourceCreateThumbnailWithTransform, kCGImageSourceShouldCacheImmediately,
        kCGImageSourceThumbnailMaxPixelSize, CGImageSource,
    };

    autoreleasepool(|_| {
        let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
        let cf: &CFURL = unsafe { &*(&*url as *const NSURL as *const CFURL) };
        let Some(src) = (unsafe { CGImageSource::with_url(cf, None) }) else {
            return Ok(None);
        };
        let t: Retained<AnyObject> = NSNumber::new_bool(true).into();
        let px: Retained<AnyObject> = NSNumber::new_u32(size).into();
        let opts_ns = NSDictionary::from_slices(
            &[
                unsafe { ns_key(kCGImageSourceCreateThumbnailFromImageAlways) },
                unsafe { ns_key(kCGImageSourceThumbnailMaxPixelSize) },
                unsafe { ns_key(kCGImageSourceCreateThumbnailWithTransform) },
                unsafe { ns_key(kCGImageSourceShouldCacheImmediately) },
            ],
            &[&*t, &*px, &*t, &*t],
        );
        let opts: &CFDictionary = unsafe { &*(&*opts_ns as *const _ as *const CFDictionary) };
        let Some(img) = (unsafe { src.thumbnail_at_index(0, Some(opts)) }) else {
            return Ok(None);
        };
        encode_cgimage(&img).map(Some)
    })
}

#[cfg(target_os = "macos")]
fn quicklook_thumb(path: &Path, size: u32) -> Result<Vec<u8>, String> {
    use block2::RcBlock;
    use objc2::rc::autoreleasepool;
    use objc2::AllocAnyThread;
    use objc2_core_foundation::CGSize;
    use objc2_foundation::{NSError, NSString, NSURL};
    use objc2_quick_look_thumbnailing::{
        QLThumbnailGenerationRequest, QLThumbnailGenerationRequestRepresentationTypes,
        QLThumbnailGenerator, QLThumbnailRepresentation,
    };
    use std::sync::mpsc;
    use std::time::Duration;

    autoreleasepool(|_| {
        let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
        // Thumbnail only — never Icon; the frontend has its own type icons.
        // The exception is an application, whose icon is the point.
        let is_app = path.extension().is_some_and(|e| e.eq_ignore_ascii_case("app"));
        let kinds = if is_app {
            QLThumbnailGenerationRequestRepresentationTypes::Icon
        } else {
            QLThumbnailGenerationRequestRepresentationTypes::Thumbnail
        };
        let req = unsafe {
            QLThumbnailGenerationRequest::initWithFileAtURL_size_scale_representationTypes(
                QLThumbnailGenerationRequest::alloc(),
                &url,
                CGSize::new(size as f64, size as f64),
                1.0,
                kinds,
            )
        };
        let (tx, rx) = mpsc::channel::<Result<Vec<u8>, String>>();
        // The representation is only guaranteed alive inside the handler, so
        // the CGImage is encoded to bytes there and the bytes travel back.
        let block = RcBlock::new(
            move |rep: *mut QLThumbnailRepresentation, _err: *mut NSError| {
                let r = if rep.is_null() {
                    Err("no thumbnail".to_string())
                } else {
                    let img = unsafe { (*rep).CGImage() };
                    encode_cgimage(&img)
                };
                let _ = tx.send(r);
            },
        );
        let gen = unsafe { QLThumbnailGenerator::sharedGenerator() };
        unsafe { gen.generateBestRepresentationForRequest_completionHandler(&req, &block) };
        match rx.recv_timeout(Duration::from_secs(10)) {
            Ok(r) => r,
            Err(_) => Err("timeout".into()),
        }
    })
}

/// Raw image bytes (PNG or JPEG — the magic bytes self-identify) for `path`,
/// long edge ~`size`px clamped to 32..=512.
#[command]
pub async fn thumbnail(
    app: tauri::AppHandle,
    path: String,
    size: u32,
) -> Result<tauri::ipc::Response, String> {
    use tauri::Manager;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("thumbs");
    let size = size.clamp(32, 512);
    blocking(move || thumbnail_bytes(Path::new(&path), size, &cache_dir))
        .await
        .map(tauri::ipc::Response::new)
}

/// Fallback for directories Spotlight does not index (/tmp, external volumes,
/// hidden folders): `mdfind -onlyin` succeeds yet returns nothing there, so
/// an empty result cannot be trusted. Walk the tree instead, matching file
/// names and text content, both case-insensitive. Bounded so a huge or deep
/// tree cannot stall the search: at most 20k files visited, 8 MiB read per
/// file, 300 matches returned.
fn fallback_search(dir: &Path, needle: &[u8], out: &mut Vec<String>, visited: &mut usize) {
    if out.len() >= 300 || *visited >= 20_000 {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for entry in rd.flatten() {
        if out.len() >= 300 || *visited >= 20_000 {
            return;
        }
        let path = entry.path();
        // Do not follow symlinks — a link loop would walk forever.
        if entry.file_type().map(|t| t.is_symlink()).unwrap_or(false) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            fallback_search(&path, needle, out, visited);
            continue;
        }
        if !meta.is_file() {
            continue;
        }
        *visited += 1;
        if let Some(name) = entry.file_name().to_str() {
            if name.to_lowercase().contains(std::str::from_utf8(needle).unwrap_or_default()) {
                out.push(path.to_string_lossy().to_string());
                continue;
            }
        }
        if meta.len() > 8 * 1024 * 1024 {
            continue;
        }
        let Ok(bytes) = std::fs::read(&path) else { continue };
        // Case-insensitive byte scan; cheap because only lowercasing ASCII
        // bytes keeps non-ASCII needle semantics exact-match.
        let mut hay = bytes;
        hay.make_ascii_lowercase();
        if hay.windows(needle.len()).any(|w| w == needle) {
            out.push(path.to_string_lossy().to_string());
        }
    }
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
        if paths.is_empty() {
            let mut visited = 0usize;
            fallback_search(&d, q.to_lowercase().as_bytes(), &mut paths, &mut visited);
        }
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
    fn fallback_finds_name_and_content() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("hello-file.txt"), b"nothing here").unwrap();
        fs::write(dir.path().join("plain.txt"), b"contains hello deep inside").unwrap();
        fs::write(dir.path().join("nope.bin"), b"\x00\x01binary").unwrap();
        fs::create_dir(dir.path().join("sub")).unwrap();
        fs::write(dir.path().join("sub/deep.txt"), b"HELLO upper").unwrap();

        let mut out = Vec::new();
        let mut visited = 0usize;
        fallback_search(dir.path(), b"hello", &mut out, &mut visited);
        assert_eq!(out.len(), 3);
        assert!(out.iter().any(|p| p.ends_with("hello-file.txt")));
        assert!(out.iter().any(|p| p.ends_with("plain.txt")));
        assert!(out.iter().any(|p| p.ends_with("deep.txt")));
    }

    #[test]
    fn fallback_skips_symlink_dirs() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("a.txt"), b"x").unwrap();
        std::os::unix::fs::symlink(dir.path(), dir.path().join("loop")).unwrap();
        let mut out = Vec::new();
        let mut visited = 0usize;
        fallback_search(dir.path(), b"zzz", &mut out, &mut visited);
        assert_eq!(visited, 1); // the loop link was not followed
    }

    #[test]
    fn thumbnail_errors_on_missing_file() {
        let dir = tempdir().unwrap();
        let r = thumbnail_bytes(Path::new("/nonexistent/file.xyz"), 128, dir.path());
        assert!(r.is_err());
    }

    // ── Generation & disk cache (macOS) ────────────────────

    #[cfg(target_os = "macos")]
    mod macos {
        use super::*;
        use base64::Engine;
        use std::time::{Duration, UNIX_EPOCH};

        const OPAQUE_JPEG_B64: &str = "/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAQKADAAQAAAABAAAAMAAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAMABAAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQABP/aAAwDAQACEQMRAD8A8rooor+Zz+IwooooAKKKKACiiigD/9Dyuiiiv5nP4jCiiigAooooAKKKKAP/0fK6KKK/mc/iMKKKKACiiigAooooA//Z";
        const ALPHA_PNG_B64: &str = "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAYAAAChS3wfAAAAeUlEQVR4nO3QMREAIAzAwCqpfym4Ahk/kOH3XObs3p+NDtAaoAO0BugArQE6QGuADtAaoAO0BugArQE6QGuADtAaoAO0BugArQE6QGuADtAaoAO0BugArQE6QGuADtAaoAO0BugArQE6QHvIfyVpu7WVdAAAAABJRU5ErkJggg==";
        const MINIMAL_PDF: &[u8] = b"%PDF-1.4\n\
            1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n\
            2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n\
            3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] \
            /Contents 4 0 R /Resources << >> >> endobj\n\
            4 0 obj << /Length 30 >> stream\n\
            0.9 0.2 0.2 rg 0 0 200 200 re f\n\
            endstream endobj\n\
            trailer << /Root 1 0 R >>\n%%EOF\n";

        fn b64(s: &str) -> Vec<u8> {
            base64::engine::general_purpose::STANDARD.decode(s).unwrap()
        }

        fn write_file(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf {
            let p = dir.join(name);
            fs::write(&p, bytes).unwrap();
            p
        }

        /// Decode `bytes` through ImageIO and report its pixel dimensions.
        fn dims(bytes: &[u8]) -> (usize, usize) {
            use objc2_core_foundation::{CFData, CFIndex};
            use objc2_core_graphics::CGImage;
            use objc2_image_io::CGImageSource;
            let data = unsafe {
                CFData::new(None, bytes.as_ptr() as *mut _, bytes.len() as CFIndex)
            }
            .expect("cfdata");
            let src = unsafe { CGImageSource::with_data(&data, None) }.expect("source");
            let img = unsafe { src.image_at_index(0, None) }.expect("image");
            (CGImage::width(Some(&img)), CGImage::height(Some(&img)))
        }

        #[test]
        fn opaque_image_yields_jpeg_within_size() {
            let dir = tempdir().unwrap();
            let cache = tempdir().unwrap();
            let img = write_file(dir.path(), "photo.jpg", &b64(OPAQUE_JPEG_B64));

            let bytes = thumbnail_bytes(&img, 64, cache.path()).unwrap();

            assert_eq!(&bytes[..2], &[0xFF, 0xD8], "opaque image must encode JPEG");
            let (w, h) = dims(&bytes);
            assert!(w.max(h) <= 64, "long edge {w}x{h} exceeds requested size");
        }

        #[test]
        fn alpha_image_yields_png() {
            let dir = tempdir().unwrap();
            let cache = tempdir().unwrap();
            let img = write_file(dir.path(), "icon.png", &b64(ALPHA_PNG_B64));

            let bytes = thumbnail_bytes(&img, 64, cache.path()).unwrap();

            assert_eq!(&bytes[..4], &[0x89, 0x50, 0x4E, 0x47], "alpha must stay PNG");
        }

        #[test]
        fn quicklook_path_thumbnails_a_pdf() {
            let dir = tempdir().unwrap();
            let cache = tempdir().unwrap();
            let pdf = write_file(dir.path(), "doc.pdf", MINIMAL_PDF);

            let bytes = thumbnail_bytes(&pdf, 128, cache.path()).unwrap();

            let is_jpeg = bytes[..2] == [0xFF, 0xD8];
            let is_png = bytes[..4] == [0x89, 0x50, 0x4E, 0x47];
            assert!(is_jpeg || is_png, "expected encoded image bytes");
        }

        #[test]
        fn second_call_serves_the_disk_cache() {
            let dir = tempdir().unwrap();
            let cache = tempdir().unwrap();
            let img = write_file(dir.path(), "photo.jpg", &b64(OPAQUE_JPEG_B64));

            let first = thumbnail_bytes(&img, 64, cache.path()).unwrap();
            let key = cache_key(&img, 64, &fs::metadata(&img).unwrap());
            let file = cache_file(cache.path(), &key);
            assert!(file.exists(), "thumbnail should be written to the cache");
            let mtime = fs::metadata(&file).unwrap().modified().unwrap();

            let second = thumbnail_bytes(&img, 64, cache.path()).unwrap();
            assert_eq!(first, second);
            // Unchanged mtime proves the second call read rather than rewrote.
            assert_eq!(mtime, fs::metadata(&file).unwrap().modified().unwrap());
        }

        #[test]
        fn cache_key_changes_with_mtime() {
            let dir = tempdir().unwrap();
            let img = write_file(dir.path(), "photo.jpg", &b64(OPAQUE_JPEG_B64));
            let before = cache_key(&img, 64, &fs::metadata(&img).unwrap());

            let f = fs::File::options().write(true).open(&img).unwrap();
            f.set_modified(UNIX_EPOCH + Duration::from_secs(4_000_000_000))
                .unwrap();
            let after = cache_key(&img, 64, &fs::metadata(&img).unwrap());

            assert_ne!(before, after, "edited files must re-thumbnail");
        }

        #[test]
        fn prune_deletes_oldest_until_under_target() {
            let dir = tempdir().unwrap();
            let mk = |hex: &str, bytes: usize, age_secs: u64| -> PathBuf {
                let sub = dir.path().join(&hex[..2]);
                fs::create_dir_all(&sub).unwrap();
                let p = sub.join(hex);
                fs::write(&p, vec![0u8; bytes]).unwrap();
                fs::File::options()
                    .write(true)
                    .open(&p)
                    .unwrap()
                    .set_modified(UNIX_EPOCH + Duration::from_secs(age_secs))
                    .unwrap();
                p
            };
            let old = mk(&"a".repeat(64), 600, 1000);
            let mid = mk(&"b".repeat(64), 600, 2000);
            let new = mk(&"c".repeat(64), 600, 3000);

            prune_thumb_cache(dir.path(), 1200, 600);

            assert!(!old.exists(), "oldest file should be pruned first");
            assert!(!mid.exists(), "pruning continues until under target");
            assert!(new.exists(), "newest file survives");
        }

        #[test]
        fn prune_is_a_noop_under_max() {
            let dir = tempdir().unwrap();
            let p = {
                let sub = dir.path().join("aa");
                fs::create_dir_all(&sub).unwrap();
                let p = sub.join("a".repeat(64));
                fs::write(&p, vec![0u8; 100]).unwrap();
                p
            };
            prune_thumb_cache(dir.path(), 1024, 512);
            assert!(p.exists());
        }
    }
}
