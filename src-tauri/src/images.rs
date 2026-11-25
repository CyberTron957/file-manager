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

/// Keys that say who made a picture, where, when or with what.
#[cfg(target_os = "macos")]
fn is_personal_key(key: &str) -> bool {
    // Whole groups: location, captions/credits, and camera makers' private tags.
    if ["{GPS}", "{IPTC}", "{ExifAux}", "{Maker"].iter().any(|g| key.starts_with(g)) {
        return true;
    }
    const TAGS: [&str; 19] = [
        "Make", "Model", "Artist", "Copyright", "Software", "HostComputer", "DateTime", "ImageDescription",
        "DateTimeOriginal", "DateTimeDigitized", "BodySerialNumber", "CameraOwnerName", "LensMake", "LensModel",
        "LensSerialNumber", "UserComment", "OffsetTime", "OffsetTimeOriginal", "OffsetTimeDigitized",
    ];
    let tag = key.rsplit(' ').next().unwrap_or(key);
    (key.starts_with("{TIFF}") || key.starts_with("{Exif}")) && TAGS.contains(&tag)
}

/// An image's own metadata (EXIF, GPS, TIFF, IPTC…) read straight from the
/// file with ImageIO, flattened to ("{GPS} Latitude", "37.77") pairs. Unlike
/// Spotlight this works for files that were never indexed.
#[cfg(target_os = "macos")]
pub(crate) fn image_properties(path: &Path) -> Option<Vec<(String, String)>> {
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::AnyObject;
    use objc2::msg_send;
    use objc2_core_foundation::CFURL;
    use objc2_foundation::{NSArray, NSDictionary, NSString, NSURL};
    use objc2_image_io::CGImageSource;

    fn walk(prefix: &str, dict: &NSDictionary<NSString, AnyObject>, out: &mut Vec<(String, String)>) {
        for key in dict.allKeys().iter() {
            let Some(value) = dict.objectForKey(&key) else { continue };
            let name = if prefix.is_empty() { key.to_string() } else { format!("{prefix} {key}") };
            if let Some(sub) = value.downcast_ref::<NSDictionary>() {
                // SAFETY: ImageIO property dictionaries are keyed by strings.
                let sub: &NSDictionary<NSString, AnyObject> = unsafe { &*(sub as *const NSDictionary as *const NSDictionary<NSString, AnyObject>) };
                walk(&name, sub, out);
            } else if let Some(arr) = value.downcast_ref::<NSArray>() {
                let parts: Vec<String> = arr.iter().map(|v| {
                    let d: Retained<NSString> = unsafe { msg_send![&*v, description] };
                    d.to_string()
                }).collect();
                out.push((name, parts.join(", ")));
            } else {
                let d: Retained<NSString> = unsafe { msg_send![&*value, description] };
                out.push((name, d.to_string()));
            }
        }
    }

    autoreleasepool(|_| {
        let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
        let cf: &CFURL = unsafe { &*(&*url as *const NSURL as *const CFURL) };
        let source = unsafe { CGImageSource::with_url(cf, None) }?;
        if unsafe { source.count() } == 0 {
            return None;
        }
        let props = unsafe { source.properties_at_index(0, None) }?;
        // CFDictionary is toll-free bridged to NSDictionary.
        let dict: &NSDictionary<NSString, AnyObject> = unsafe { &*(&*props as *const _ as *const NSDictionary<NSString, AnyObject>) };
        let mut out = Vec::new();
        walk("", dict, &mut out);
        out.sort();
        Some(out)
    })
}

/// The personal entries left in an image, e.g. ["{GPS} Latitude", "{TIFF} Make"].
#[cfg(target_os = "macos")]
pub(crate) fn personal_metadata(path: &Path) -> Vec<String> {
    image_properties(path)
        .unwrap_or_default()
        .into_iter()
        .map(|(k, _)| k)
        .filter(|k| is_personal_key(k))
        .collect()
}

/// Write the metadata-free copy into a private scratch folder, then move it
/// to `dest`: ImageIO leaves its own atomic-write scratch file
/// (".name-XXXX") beside whatever URL it writes to, and that must not land
/// next to the user's photos.
#[cfg(target_os = "macos")]
pub(crate) fn strip_in_place(src: &Path, dest: &Path) -> Result<(), String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    let scratch = std::env::temp_dir().join(format!("fm-strip-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
    std::fs::create_dir_all(&scratch).map_err(|e| e.to_string())?;
    let out = scratch.join(dest.file_name().unwrap_or_else(|| std::ffi::OsStr::new("clean")));
    let r = strip_into(src, &out).and_then(|_| {
        std::fs::rename(&out, dest)
            .or_else(|_| std::fs::copy(&out, dest).map(|_| ()))
            .map_err(|e| format!("write {}: {e}", dest.display()))
    });
    let _ = std::fs::remove_dir_all(&scratch);
    r
}

#[cfg(target_os = "macos")]
fn strip_into(src: &Path, dest: &Path) -> Result<(), String> {
    use objc2::rc::autoreleasepool;
    use objc2_core_foundation::{CFBoolean, CFDictionary, CFNumber, CFRetained, CFString, CFType, CFURL};
    use objc2_foundation::{NSString, NSURL};
    use objc2_image_io::{
        kCGImageDestinationLossyCompressionQuality, kCGImageDestinationMergeMetadata, kCGImageDestinationMetadata,
        kCGImageDestinationOrientation, kCGImageMetadataShouldExcludeGPS, kCGImageMetadataShouldExcludeXMP,
        kCGImagePropertyOrientation, CGImageDestination, CGImageSource, CGMutableImageMetadata,
    };

    let result = autoreleasepool(|_| -> Result<(), String> {
        let in_url = NSURL::fileURLWithPath(&NSString::from_str(&src.to_string_lossy()));
        let out_url = NSURL::fileURLWithPath(&NSString::from_str(&dest.to_string_lossy()));
        // NSURL is toll-free bridged to CFURL.
        let in_cf: &CFURL = unsafe { &*(&*in_url as *const NSURL as *const CFURL) };
        let out_cf: &CFURL = unsafe { &*(&*out_url as *const NSURL as *const CFURL) };

        let source = unsafe { CGImageSource::with_url(in_cf, None) }
            .ok_or_else(|| format!("cannot read \"{}\"", src.display()))?;
        let uti = unsafe { source.r#type() }
            .ok_or_else(|| "cannot determine image type".to_string())?;
        let count = unsafe { source.count() }.max(1);

        // Which way up the picture is isn't personal, and dropping it
        // would show portrait photos sideways.
        let orientation = unsafe { source.properties_at_index(0, None) }
            .and_then(|p| {
                let p: CFRetained<CFDictionary<CFString, CFType>> = unsafe { CFRetained::cast_unchecked(p) };
                p.get(unsafe { kCGImagePropertyOrientation })
            })
            .and_then(|v| v.downcast_ref::<CFNumber>().and_then(|n| n.as_i32()))
            .unwrap_or(1);
        let orient = CFNumber::new_i32(orientation);

        // 1. Lossless: copy the encoded image as is, with its metadata
        //    replaced by an empty set (nil properties would keep it all).
        let empty = unsafe { CGMutableImageMetadata::new() };
        let keys: [&CFString; 5] = unsafe {
            [kCGImageDestinationMetadata, kCGImageDestinationMergeMetadata, kCGImageMetadataShouldExcludeGPS,
             kCGImageMetadataShouldExcludeXMP, kCGImageDestinationOrientation]
        };
        let vals: [&CFType; 5] = [empty.as_ref(), CFBoolean::new(false).as_ref(), CFBoolean::new(true).as_ref(),
            CFBoolean::new(true).as_ref(), orient.as_ref()];
        let opts = CFDictionary::<CFString, CFType>::from_slices(&keys, &vals);
        let copied = unsafe { CGImageDestination::with_url(out_cf, &uti, count, None) }
            .map(|dst| unsafe { dst.copy_image_source(&source, Some(opts.as_ref()), std::ptr::null_mut()) })
            .unwrap_or(false);
        if copied && personal_metadata(dest).is_empty() {
            return Ok(());
        }

        // 2. Formats ImageIO can't copy losslessly, or metadata that
        //    survived: decode the pixels and write a fresh file. A decoded
        //    CGImage carries no metadata at all.
        let dst = unsafe { CGImageDestination::with_url(out_cf, &uti, count, None) }
            .ok_or_else(|| format!("cannot write \"{}\"", dest.display()))?;
        let quality = CFNumber::new_f64(0.95);
        let fkeys: [&CFString; 2] = unsafe { [kCGImagePropertyOrientation, kCGImageDestinationLossyCompressionQuality] };
        let fvals: [&CFType; 2] = [orient.as_ref(), quality.as_ref()];
        let frame_opts = CFDictionary::<CFString, CFType>::from_slices(&fkeys, &fvals);
        for i in 0..count {
            let img = unsafe { source.image_at_index(i, None) }
                .ok_or_else(|| format!("cannot decode \"{}\"", src.display()))?;
            unsafe { dst.add_image(&img, Some(frame_opts.as_ref())) };
        }
        if !unsafe { dst.finalize() } {
            return Err(format!("could not write \"{}\"", dest.display()));
        }
        Ok(())
    });
    result?;
    let left = personal_metadata(dest);
    if !left.is_empty() {
        let _ = std::fs::remove_file(dest);
        return Err(format!("couldn't remove {} from the copy", left.join(", ")));
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn strip_in_place(_src: &Path, _dest: &Path) -> Result<(), String> {
    Err("metadata stripping is only available on macOS".into())
}

// ── Pixel pipeline (WebP/AVIF, icons, editor saves) ────────

/// Extensions `sips` can write. Everything else (WebP, AVIF, JPEG XL…)
/// goes through our own encoders or falls back to PNG.
fn sips_writable(ext: &str) -> bool {
    matches!(
        ext,
        "jpg" | "jpeg" | "png" | "heic" | "heif" | "tif" | "tiff" | "bmp" | "gif" | "jp2"
            | "ico" | "icns" | "psd" | "tga"
    )
}

fn ext_of(p: &Path) -> String {
    p.extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default()
}

/// sips's `-s format` name for a file extension.
fn sips_format(ext: &str) -> &str {
    match ext {
        "jpg" => "jpeg",
        "tif" => "tiff",
        "heif" => "heic",
        e => e,
    }
}

/// A file in the system temp dir that deletes itself.
struct TempFile(PathBuf);

impl TempFile {
    fn new(ext: &str) -> Self {
        use std::sync::atomic::{AtomicU64, Ordering};
        static N: AtomicU64 = AtomicU64::new(0);
        let n = N.fetch_add(1, Ordering::Relaxed);
        TempFile(std::env::temp_dir().join(format!(
            "fm-img-{}-{n}.{ext}",
            std::process::id()
        )))
    }
}

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Pixel dimensions as ImageIO reports them.
fn pixel_size(src: &Path) -> Result<(u32, u32), String> {
    let out = Command::new("sips")
        .args(["-g", "pixelWidth", "-g", "pixelHeight"])
        .arg(src)
        .output()
        .map_err(|e| format!("cannot run sips: {e}"))?;
    let text = String::from_utf8_lossy(&out.stdout);
    let grab = |key: &str| {
        text.lines()
            .find_map(|l| l.trim().strip_prefix(key)?.trim().parse::<u32>().ok())
    };
    match (grab("pixelWidth:"), grab("pixelHeight:")) {
        (Some(w), Some(h)) if w > 0 && h > 0 => Ok((w, h)),
        _ => Err(format!("\"{}\" is not a readable image", src.display())),
    }
}

/// Decode any ImageIO-readable file to upright RGBA. PNG/JPEG decode
/// directly; HEIC, TIFF, WebP… are routed through a temporary PNG.
fn decode_rgba(src: &Path) -> Result<image::RgbaImage, String> {
    use image::{DynamicImage, ImageDecoder, ImageReader};
    let ext = ext_of(src);
    let tmp;
    let readable: &Path = if matches!(ext.as_str(), "png" | "jpg" | "jpeg") {
        src
    } else {
        tmp = TempFile::new("png");
        sips(&[
            "-s".into(), "format".into(), "png".into(),
            src.to_string_lossy().into(), "--out".into(), tmp.0.to_string_lossy().into(),
        ])?;
        &tmp.0
    };
    let mut dec = ImageReader::open(readable)
        .and_then(|r| r.with_guessed_format())
        .map_err(|e| format!("cannot read \"{}\": {e}", src.display()))?
        .into_decoder()
        .map_err(|e| format!("cannot decode \"{}\": {e}", src.display()))?;
    let orientation = dec.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut img = DynamicImage::from_decoder(dec)
        .map_err(|e| format!("cannot decode \"{}\": {e}", src.display()))?;
    img.apply_orientation(orientation);
    Ok(img.to_rgba8())
}

/// Shrink to fit within `max` px on the long side (never enlarges).
fn fit_within(img: image::RgbaImage, max: u32) -> image::RgbaImage {
    let (w, h) = img.dimensions();
    if w.max(h) <= max || max == 0 {
        return img;
    }
    let f = max as f64 / w.max(h) as f64;
    let (nw, nh) = (((w as f64 * f).round() as u32).max(1), ((h as f64 * f).round() as u32).max(1));
    image::imageops::resize(&img, nw, nh, image::imageops::FilterType::Lanczos3)
}

fn encode_webp(img: &image::RgbaImage, quality: u8) -> Result<Vec<u8>, String> {
    let (w, h) = img.dimensions();
    let q = quality.clamp(1, 100) as f32;
    let opaque = img.pixels().all(|p| p[3] == 255);
    let mem = if opaque {
        let rgb = image::DynamicImage::ImageRgba8(img.clone()).to_rgb8();
        webp::Encoder::from_rgb(rgb.as_raw(), w, h).encode_simple(false, q)
    } else {
        webp::Encoder::from_rgba(img.as_raw(), w, h).encode_simple(false, q)
    };
    mem.map(|m| m.to_vec()).map_err(|e| format!("WebP encoding failed: {e:?}"))
}

fn encode_avif(img: &image::RgbaImage, quality: u8) -> Result<Vec<u8>, String> {
    use rgb::FromSlice;
    let (w, h) = img.dimensions();
    let q = quality.clamp(1, 100) as f32;
    let px = img.as_raw().as_rgba();
    ravif::Encoder::new()
        .with_quality(q)
        .with_alpha_quality(q)
        .with_speed(7)
        .encode_rgba(ravif::Img::new(px, w as usize, h as usize))
        .map(|r| r.avif_file)
        .map_err(|e| format!("AVIF encoding failed: {e}"))
}

/// Encode RGBA to one of our own formats (WebP/AVIF/PNG).
fn encode_own(img: &image::RgbaImage, format: &str, quality: u8) -> Result<Vec<u8>, String> {
    match format {
        "webp" => encode_webp(img, quality),
        "avif" => encode_avif(img, quality),
        _ => {
            let mut out = std::io::Cursor::new(Vec::new());
            img.write_to(&mut out, image::ImageFormat::Png)
                .map_err(|e| format!("PNG encoding failed: {e}"))?;
            Ok(out.into_inner())
        }
    }
}

/// Write PNG bytes as `format` at `dest` (sips for ImageIO formats).
fn write_png_as(png: &[u8], format: &str, quality: Option<u8>, dest: &Path) -> Result<(), String> {
    match format {
        "png" => std::fs::write(dest, png).map_err(|e| format!("write {}: {e}", dest.display())),
        "webp" | "avif" => {
            let img = image::load_from_memory(png)
                .map_err(|e| format!("bad image data: {e}"))?
                .to_rgba8();
            let bytes = encode_own(&img, format, quality.unwrap_or(85))?;
            std::fs::write(dest, bytes).map_err(|e| format!("write {}: {e}", dest.display()))
        }
        f => {
            let tmp = TempFile::new("png");
            std::fs::write(&tmp.0, png).map_err(|e| e.to_string())?;
            let mut args: Vec<String> = vec!["-s".into(), "format".into(), sips_format(f).into()];
            if let Some(q) = quality {
                args.extend(["-s".into(), "formatOptions".into(), q.clamp(1, 100).to_string()]);
            }
            args.extend([tmp.0.to_string_lossy().into(), "--out".into(), dest.to_string_lossy().into()]);
            sips(&args)
        }
    }
}

fn png_bytes(img: &image::RgbaImage) -> Result<Vec<u8>, String> {
    encode_own(img, "png", 100)
}

/// Center the image on a transparent square canvas, capped at 1024 px —
/// every icon size is scaled from this one master.
fn icon_master(img: &image::RgbaImage) -> image::RgbaImage {
    let (w, h) = img.dimensions();
    let side = w.max(h);
    let mut canvas = image::RgbaImage::new(side, side);
    image::imageops::overlay(&mut canvas, img, ((side - w) / 2) as i64, ((side - h) / 2) as i64);
    if side > 1024 {
        image::imageops::resize(&canvas, 1024, 1024, image::imageops::FilterType::Lanczos3)
    } else {
        canvas
    }
}

/// The master scaled to `size` (callers pass the result of `icon_master`).
fn square_icon(master: &image::RgbaImage, size: u32) -> image::RgbaImage {
    if master.width() == size {
        return master.clone();
    }
    let filter = if master.width() / size.max(1) >= 8 {
        // Tiny sizes from a big master: Triangle is visually identical here
        // and an order of magnitude cheaper than Lanczos.
        image::imageops::FilterType::Triangle
    } else {
        image::imageops::FilterType::Lanczos3
    };
    image::imageops::resize(master, size, size, filter)
}

/// A Windows .ico holding one PNG per size (Vista+ format; every browser
/// and Windows version since 2007 reads it).
fn build_ico(img: &image::RgbaImage, sizes: &[u32]) -> Result<Vec<u8>, String> {
    let master = icon_master(img);
    let img = &master;
    let pngs: Vec<(u32, Vec<u8>)> = sizes
        .iter()
        .map(|&s| png_bytes(&square_icon(img, s)).map(|b| (s, b)))
        .collect::<Result<_, _>>()?;
    let mut out = Vec::new();
    out.extend_from_slice(&[0, 0, 1, 0]);
    out.extend_from_slice(&(pngs.len() as u16).to_le_bytes());
    let mut offset = 6 + 16 * pngs.len() as u32;
    for (s, data) in &pngs {
        let dim = if *s >= 256 { 0 } else { *s as u8 };
        out.extend_from_slice(&[dim, dim, 0, 0]);
        out.extend_from_slice(&1u16.to_le_bytes()); // planes
        out.extend_from_slice(&32u16.to_le_bytes()); // bpp
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&offset.to_le_bytes());
        offset += data.len() as u32;
    }
    for (_, data) in &pngs {
        out.extend_from_slice(data);
    }
    Ok(out)
}

fn make_icns(img: &image::RgbaImage, dest: &Path) -> Result<(), String> {
    let dir = std::env::temp_dir().join(format!(
        "fm-icon-{}-{}.iconset",
        std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)
    ));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let master = icon_master(img);
    let img = &master;
    let result = (|| {
        for base in [16u32, 32, 128, 256, 512] {
            std::fs::write(dir.join(format!("icon_{base}x{base}.png")), png_bytes(&square_icon(img, base))?)
                .map_err(|e| e.to_string())?;
            std::fs::write(
                dir.join(format!("icon_{base}x{base}@2x.png")),
                png_bytes(&square_icon(img, base * 2))?,
            )
            .map_err(|e| e.to_string())?;
        }
        let out = Command::new("iconutil")
            .args(["-c", "icns"])
            .arg(&dir)
            .arg("-o")
            .arg(dest)
            .output()
            .map_err(|e| format!("cannot run iconutil: {e}"))?;
        if out.status.success() {
            Ok(())
        } else {
            Err(format!("iconutil: {}", String::from_utf8_lossy(&out.stderr).trim()))
        }
    })();
    let _ = std::fs::remove_dir_all(&dir);
    result
}

/// A drop-in favicon folder: .ico, PNG sizes, Apple touch icon, Android
/// icons, a web manifest and the <link> tags to paste into <head>.
fn make_favicon_set(img: &image::RgbaImage, dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let master = icon_master(img);
    let img = &master;
    let w = |name: &str, bytes: Vec<u8>| {
        std::fs::write(dir.join(name), bytes).map_err(|e| format!("write {name}: {e}"))
    };
    w("favicon.ico", build_ico(img, &[16, 32, 48])?)?;
    w("favicon-16x16.png", png_bytes(&square_icon(img, 16))?)?;
    w("favicon-32x32.png", png_bytes(&square_icon(img, 32))?)?;
    w("apple-touch-icon.png", png_bytes(&square_icon(img, 180))?)?;
    w("android-chrome-192x192.png", png_bytes(&square_icon(img, 192))?)?;
    w("android-chrome-512x512.png", png_bytes(&square_icon(img, 512))?)?;
    w(
        "site.webmanifest",
        br##"{
  "name": "",
  "short_name": "",
  "icons": [
    { "src": "/android-chrome-192x192.png", "sizes": "192x192", "type": "image/png" },
    { "src": "/android-chrome-512x512.png", "sizes": "512x512", "type": "image/png" }
  ],
  "theme_color": "#ffffff",
  "background_color": "#ffffff",
  "display": "standalone"
}
"##.to_vec(),
    )?;
    w(
        "head.html",
        br#"<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png">
<link rel="icon" type="image/png" sizes="16x16" href="/favicon-16x16.png">
<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
<link rel="manifest" href="/site.webmanifest">
"#.to_vec(),
    )
}

/// Render a QR code as a crisp PNG: `scale` px per module, 4-module quiet zone.
fn qr_png(text: &str, scale: u32) -> Result<Vec<u8>, String> {
    let code = qrcode::QrCode::new(text.as_bytes()).map_err(|e| format!("cannot make a QR code: {e}"))?;
    let n = code.width() as u32;
    let colors = code.to_colors();
    let quiet = 4u32;
    let side = (n + quiet * 2) * scale;
    let mut img = image::RgbaImage::from_pixel(side, side, image::Rgba([255, 255, 255, 255]));
    for y in 0..n {
        for x in 0..n {
            if colors[(y * n + x) as usize] == qrcode::Color::Dark {
                for dy in 0..scale {
                    for dx in 0..scale {
                        img.put_pixel((x + quiet) * scale + dx, (y + quiet) * scale + dy, image::Rgba([0, 0, 0, 255]));
                    }
                }
            }
        }
    }
    png_bytes(&img)
}

fn mime_for(ext: &str) -> &'static str {
    match ext {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "bmp" => "image/bmp",
        "tif" | "tiff" => "image/tiff",
        "heic" | "heif" => "image/heic",
        "pdf" => "application/pdf",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        "json" => "application/json",
        "css" => "text/css",
        "js" => "text/javascript",
        "txt" => "text/plain",
        "html" | "htm" => "text/html",
        _ => "application/octet-stream",
    }
}

/// One step of the batch transform dialog.
#[derive(serde::Deserialize, Debug, Clone)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum ImageOp {
    /// Exact pixel size (the dialog keeps aspect itself when locked).
    Resize { width: u32, height: u32 },
    Scale { percent: f64 },
    Rotate { degrees: i32 },
    Flip { vertical: bool },
    /// Pad to a square and/or add an even border, filled with `color` (hex).
    Pad { square: bool, border: u32, color: String },
}

fn transform_one(src: &Path, op: &ImageOp) -> Result<PathBuf, String> {
    let ext = ext_of(src);
    let out_ext = if sips_writable(&ext) { ext.clone() } else { "png".to_string() };
    let num = |n: u32| n.clamp(1, 30000).to_string();
    let (suffix, mut args): (&str, Vec<String>) = match op {
        ImageOp::Resize { width, height } => {
            (" resized", vec!["-z".into(), num(*height), num(*width)])
        }
        ImageOp::Scale { percent } => {
            if !(*percent > 0.0 && *percent <= 1000.0) {
                return Err("scale must be between 1% and 1000%".into());
            }
            let (w, h) = pixel_size(src)?;
            let f = percent / 100.0;
            let nw = ((w as f64 * f).round() as u32).max(1);
            let nh = ((h as f64 * f).round() as u32).max(1);
            (" resized", vec!["-z".into(), num(nh), num(nw)])
        }
        ImageOp::Rotate { degrees } => {
            let d = degrees.rem_euclid(360);
            if d == 0 {
                return Err("rotate by a non-zero angle".into());
            }
            (" rotated", vec!["-r".into(), d.to_string()])
        }
        ImageOp::Flip { vertical } => (
            " flipped",
            vec!["-f".into(), if *vertical { "vertical" } else { "horizontal" }.into()],
        ),
        ImageOp::Pad { square, border, color } => {
            let (w, h) = pixel_size(src)?;
            let (mut tw, mut th) = if *square { (w.max(h), w.max(h)) } else { (w, h) };
            tw += border * 2;
            th += border * 2;
            if (tw, th) == (w, h) {
                return Err("nothing to pad — the image is already square".into());
            }
            let hex: String = color.trim_start_matches('#').chars().filter(|c| c.is_ascii_hexdigit()).collect();
            let hex = if hex.len() == 6 { hex } else { "FFFFFF".into() };
            (" padded", vec!["-p".into(), num(th), num(tw), "--padColor".into(), hex])
        }
    };
    let dest = out_for(src, suffix, &out_ext);
    args.extend(["-s".into(), "format".into(), sips_format(&out_ext).into()]);
    args.push(src.to_string_lossy().to_string());
    args.push("--out".into());
    args.push(dest.to_string_lossy().to_string());
    sips(&args)?;
    Ok(dest)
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
        // ImageIO decodes WebP/AVIF but ships no encoder for either — those
        // go through libwebp / rav1e instead of sips.
        let fmt = format.to_ascii_lowercase();
        if fmt == "webp" || fmt == "avif" {
            let mut img = decode_rgba(src)?;
            if let Some(m) = max_dim {
                img = fit_within(img, m.clamp(1, 20000));
            }
            let bytes = encode_own(&img, &fmt, quality.unwrap_or(80))?;
            let dest = out_for(src, "", &fmt);
            std::fs::write(&dest, bytes).map_err(|e| format!("write {}: {e}", dest.display()))?;
            return Ok(dest.to_string_lossy().to_string());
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

/// Resize / scale / rotate / flip / pad one image via sips (keeps the
/// source format and its metadata; WebP/AVIF sources come out as PNG).
#[tauri::command]
pub async fn image_transform(path: String, op: ImageOp) -> Result<String, String> {
    blocking(move || transform_one(Path::new(&path), &op).map(|p| p.to_string_lossy().to_string()))
        .await
}

/// Pixel size of an image, for the resize fields.
#[tauri::command]
pub async fn image_size(path: String) -> Result<(u32, u32), String> {
    blocking(move || pixel_size(Path::new(&path))).await
}

/// Save pixels rendered by the in-app editor (crop, markup, watermark,
/// stitch…) next to `source` as "<stem><suffix>.<ext>". `data` is a PNG
/// as base64 or a data: URL.
#[tauri::command]
pub async fn image_save_edited(
    source: String,
    data: String,
    format: String,
    quality: Option<u8>,
    suffix: Option<String>,
) -> Result<String, String> {
    use base64::Engine;
    blocking(move || {
        let b64 = data.split_once(',').map(|(_, b)| b).unwrap_or(&data);
        let png = base64::engine::general_purpose::STANDARD
            .decode(b64.trim())
            .map_err(|e| format!("bad image data: {e}"))?;
        let fmt = match format.to_ascii_lowercase().as_str() {
            "jpg" => "jpeg".to_string(),
            "tif" => "tiff".to_string(),
            f => f.to_string(),
        };
        let ext = match fmt.as_str() {
            "jpeg" => "jpg",
            f => f,
        };
        let src = Path::new(&source);
        let dest = out_for(src, suffix.as_deref().unwrap_or(" edited"), ext);
        write_png_as(&png, &fmt, quality, &dest)?;
        Ok(dest.to_string_lossy().to_string())
    })
    .await
}

/// Make an app/site icon: "icns" (macOS), "ico" (Windows, multi-size) or
/// "favicon" (a folder with everything a website needs).
#[tauri::command]
pub async fn image_make_icon(path: String, kind: String) -> Result<String, String> {
    blocking(move || {
        let src = Path::new(&path);
        let img = decode_rgba(src)?;
        match kind.as_str() {
            "icns" => {
                let dest = out_for(src, "", "icns");
                make_icns(&img, &dest)?;
                Ok(dest.to_string_lossy().to_string())
            }
            "ico" => {
                let dest = out_for(src, "", "ico");
                std::fs::write(&dest, build_ico(&img, &[16, 24, 32, 48, 64, 128, 256])?)
                    .map_err(|e| e.to_string())?;
                Ok(dest.to_string_lossy().to_string())
            }
            "favicon" => {
                let dir = unique_dest(src.parent().unwrap_or(src), &format!("{} favicon", stem_of(src)));
                make_favicon_set(&img, &dir)?;
                Ok(dir.to_string_lossy().to_string())
            }
            k => Err(format!("unknown icon kind \"{k}\"")),
        }
    })
    .await
}

/// The file as a `data:` URL (for pasting into HTML/CSS). Capped at 20 MB —
/// beyond that nobody wants it inline.
#[tauri::command]
pub async fn file_data_uri(path: String) -> Result<String, String> {
    use base64::Engine;
    blocking(move || {
        let p = Path::new(&path);
        let len = std::fs::metadata(p).map_err(|e| e.to_string())?.len();
        if len > 20 * 1024 * 1024 {
            return Err("file is over 20 MB — too big to inline".into());
        }
        let bytes = std::fs::read(p).map_err(|e| e.to_string())?;
        Ok(format!(
            "data:{};base64,{}",
            mime_for(&ext_of(p)),
            base64::engine::general_purpose::STANDARD.encode(bytes)
        ))
    })
    .await
}

/// Write a QR code PNG for `text` into `dir`.
#[tauri::command]
pub async fn qr_generate(text: String, dir: String, name: Option<String>) -> Result<String, String> {
    blocking(move || {
        if text.trim().is_empty() {
            return Err("enter some text or a link".into());
        }
        let png = qr_png(&text, 12)?;
        let base = name.filter(|n| !n.trim().is_empty()).unwrap_or_else(|| "QR code".into());
        let base = base.trim().trim_end_matches(".png").replace('/', "-");
        let dest = unique_dest(Path::new(&dir), &format!("{base}.png"));
        std::fs::write(&dest, png).map_err(|e| e.to_string())?;
        Ok(dest.to_string_lossy().to_string())
    })
    .await
}

/// PNG preview of a QR code as a data URL (live preview in the dialog).
#[tauri::command]
pub fn qr_preview(text: String) -> Result<String, String> {
    use base64::Engine;
    let png = qr_png(&text, 6)?;
    Ok(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(png)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    /// A JPEG carrying a GPS position and camera details, written with ImageIO.
    #[cfg(target_os = "macos")]
    fn jpeg_with_gps(dir: &std::path::Path) -> std::path::PathBuf {
        use objc2::rc::Retained;
        use objc2::runtime::AnyObject;
        use objc2_core_foundation::{CFDictionary, CFString, CFURL};
        use objc2_foundation::{NSDictionary, NSNumber, NSString, NSURL};
        use objc2_image_io::{CGImageDestination, CGImageSource};

        let png = dir.join("src.png");
        image::RgbaImage::from_pixel(40, 30, image::Rgba([200, 40, 40, 255])).save(&png).unwrap();
        let url = |p: &std::path::Path| NSURL::fileURLWithPath(&NSString::from_str(&p.to_string_lossy()));
        let in_url = url(&png);
        let in_cf: &CFURL = unsafe { &*(&*in_url as *const NSURL as *const CFURL) };
        let src = unsafe { CGImageSource::with_url(in_cf, None) }.unwrap();
        let img = unsafe { src.image_at_index(0, None) }.unwrap();
        let out = dir.join("gps photo.jpg");
        let out_url = url(&out);
        let out_cf: &CFURL = unsafe { &*(&*out_url as *const NSURL as *const CFURL) };
        let dst = unsafe { CGImageDestination::with_url(out_cf, &CFString::from_static_str("public.jpeg"), 1, None) }.unwrap();
        let k = |v: &str| NSString::from_str(v);
        let sv = |v: &str| -> Retained<AnyObject> { NSString::from_str(v).into() };
        let nv = |v: f64| -> Retained<AnyObject> { NSNumber::new_f64(v).into() };
        let (lat, latr, lon, lonr) = (k("Latitude"), k("LatitudeRef"), k("Longitude"), k("LongitudeRef"));
        let gps = NSDictionary::from_slices(&[&*lat, &*latr, &*lon, &*lonr], &[&*nv(37.775), &*sv("N"), &*nv(122.42), &*sv("W")]);
        let (make, model, artist) = (k("Make"), k("Model"), k("Artist"));
        let tiff = NSDictionary::from_slices(&[&*make, &*model, &*artist], &[&*sv("Apple"), &*sv("iPhone 15 Pro"), &*sv("Someone")]);
        let gps_any: Retained<AnyObject> = gps.into();
        let tiff_any: Retained<AnyObject> = tiff.into();
        let (gk, tk) = (k("{GPS}"), k("{TIFF}"));
        let props = NSDictionary::from_slices(&[&*gk, &*tk], &[&*gps_any, &*tiff_any]);
        let cfp: &CFDictionary = unsafe { &*(&*props as *const _ as *const CFDictionary) };
        unsafe { dst.add_image(&img, Some(cfp)) };
        assert!(unsafe { dst.finalize() });
        out
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn clean_copy_removes_gps_and_camera_details() {
        let dir = tempfile::tempdir().unwrap();
        let src = jpeg_with_gps(dir.path());
        let before = personal_metadata(&src);
        assert!(before.iter().any(|k| k.starts_with("{GPS}")), "fixture must carry GPS: {before:?}");
        assert!(before.iter().any(|k| k.contains("Make")), "{before:?}");
        // Hidden Details reads these straight from the file.
        assert!(image_properties(&src).unwrap().iter().any(|(k, v)| k == "{TIFF} Model" && v == "iPhone 15 Pro"));

        let dest = dir.path().join("gps photo clean.jpg");
        strip_in_place(&src, &dest).unwrap();
        assert_eq!(personal_metadata(&dest), Vec::<String>::new());
        let img = image::open(&dest).unwrap();
        assert_eq!((img.width(), img.height()), (40, 30));
        // ImageIO's atomic-write scratch file (".gps photo clean.jpg-XXXX") must not be left behind.
        let mut names: Vec<String> = std::fs::read_dir(dir.path()).unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string()).collect();
        names.sort();
        names.retain(|n| n != "src.png");
        assert_eq!(names, vec!["gps photo clean.jpg".to_string(), "gps photo.jpg".to_string()]);
    }

    fn fixture_png(dir: &Path, w: u32, h: u32, alpha: bool) -> PathBuf {
        let mut img = image::RgbaImage::new(w, h);
        for (x, y, p) in img.enumerate_pixels_mut() {
            *p = image::Rgba([(x * 255 / w) as u8, (y * 255 / h) as u8, 128, if alpha && x < w / 2 { 0 } else { 255 }]);
        }
        let p = dir.join(format!("fx-{w}x{h}.png"));
        img.save(&p).unwrap();
        p
    }

    #[test]
    fn webp_and_avif_round_trip() {
        let dir = tempdir().unwrap();
        let src = fixture_png(dir.path(), 64, 40, true);
        for fmt in ["webp", "avif"] {
            let img = decode_rgba(&src).unwrap();
            let bytes = encode_own(&img, fmt, 80).unwrap();
            assert!(bytes.len() > 20, "{fmt} produced nothing");
            if fmt == "webp" {
                assert_eq!(&bytes[0..4], b"RIFF");
                assert_eq!(&bytes[8..12], b"WEBP");
            } else {
                assert_eq!(&bytes[4..12], b"ftypavif");
            }
        }
    }

    #[test]
    fn heic_decodes_through_sips() {
        let dir = tempdir().unwrap();
        let src = fixture_png(dir.path(), 50, 30, false);
        let heic = dir.path().join("x.heic");
        sips(&["-s".into(), "format".into(), "heic".into(), src.to_string_lossy().into(), "--out".into(), heic.to_string_lossy().into()]).unwrap();
        let img = decode_rgba(&heic).unwrap();
        assert_eq!(img.dimensions(), (50, 30));
    }

    #[test]
    fn transforms_produce_expected_sizes() {
        let dir = tempdir().unwrap();
        let src = fixture_png(dir.path(), 80, 40, false);
        let r = transform_one(&src, &ImageOp::Resize { width: 20, height: 10 }).unwrap();
        assert_eq!(pixel_size(&r).unwrap(), (20, 10));
        let s = transform_one(&src, &ImageOp::Scale { percent: 50.0 }).unwrap();
        assert_eq!(pixel_size(&s).unwrap(), (40, 20));
        let rot = transform_one(&src, &ImageOp::Rotate { degrees: 90 }).unwrap();
        assert_eq!(pixel_size(&rot).unwrap(), (40, 80));
        let f = transform_one(&src, &ImageOp::Flip { vertical: false }).unwrap();
        assert_eq!(pixel_size(&f).unwrap(), (80, 40));
        let sq = transform_one(&src, &ImageOp::Pad { square: true, border: 0, color: "#ff0000".into() }).unwrap();
        assert_eq!(pixel_size(&sq).unwrap(), (80, 80));
        let b = transform_one(&src, &ImageOp::Pad { square: false, border: 5, color: "000000".into() }).unwrap();
        assert_eq!(pixel_size(&b).unwrap(), (90, 50));
        assert!(r.file_name().unwrap().to_string_lossy().contains("resized"));
    }

    #[test]
    fn ico_has_every_size() {
        let dir = tempdir().unwrap();
        let src = fixture_png(dir.path(), 300, 200, true);
        let img = decode_rgba(&src).unwrap();
        let ico = build_ico(&img, &[16, 32, 256]).unwrap();
        assert_eq!(&ico[0..6], &[0, 0, 1, 0, 3, 0]);
        assert_eq!(ico[6], 16);
        assert_eq!(ico[6 + 16], 32);
        assert_eq!(ico[6 + 32], 0); // 256 is stored as 0
        let icns = dir.path().join("a.icns");
        make_icns(&img, &icns).unwrap();
        assert_eq!(&std::fs::read(&icns).unwrap()[0..4], b"icns");
        let fav = dir.path().join("fav");
        make_favicon_set(&img, &fav).unwrap();
        for f in ["favicon.ico", "apple-touch-icon.png", "site.webmanifest", "head.html", "android-chrome-512x512.png"] {
            assert!(fav.join(f).exists(), "{f} missing");
        }
    }

    #[test]
    fn qr_png_is_square_and_scannable_size() {
        let png = qr_png("https://example.com", 4).unwrap();
        let img = image::load_from_memory(&png).unwrap();
        assert_eq!(img.width(), img.height());
        assert!(img.width() >= (21 + 8) * 4);
    }

    #[test]
    fn save_edited_writes_each_format() {
        let dir = tempdir().unwrap();
        let src = fixture_png(dir.path(), 30, 20, false);
        let png = std::fs::read(&src).unwrap();
        for fmt in ["png", "jpeg", "webp", "heic"] {
            let ext = if fmt == "jpeg" { "jpg" } else { fmt };
            let dest = out_for(&src, " edited", ext);
            write_png_as(&png, fmt, Some(80), &dest).unwrap();
            assert!(std::fs::metadata(&dest).unwrap().len() > 0, "{fmt}");
        }
    }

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

#[cfg(test)]
pub(crate) fn qr_png_for_tests(text: &str) -> Vec<u8> {
    qr_png(text, 8).unwrap()
}
