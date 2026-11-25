//! More PDF tools people otherwise upload to websites for: split, add or
//! remove a password, page numbers / watermark / header & footer, signing,
//! flatten, grayscale, margin crop, Word/text export and form filling.
//!
//! Built on PDFKit + CoreGraphics. Like the rest of the PDF tools, every
//! command writes a *new* file next to the source (journaled as a create so
//! Cmd+Z trashes it). Stamping, signing and flattening re-draw each page into
//! a fresh PDF context: vector content and selectable text survive, form
//! fields and comments are burned in, and links are not carried over.

use crate::util::{blocking, unique_dest};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tauri::command;

fn stem_of(path: &Path) -> String {
    path.file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "document".into())
}

/// "<stem> <suffix>.<ext>" next to `source`, de-duplicated.
fn dest_for(source: &Path, suffix: &str, ext: &str) -> PathBuf {
    let dir = source.parent().unwrap_or(source);
    unique_dest(dir, &format!("{} {}.{}", stem_of(source), suffix, ext))
}

/// A line of text stamped on pages: page numbers, header or footer.
/// Tokens: {n} page number, {total} page count, {date}, {file}.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TextStamp {
    pub text: String,
    /// "left" | "center" | "right"
    pub align: String,
    /// "top" | "bottom"
    pub vertical: String,
    pub size: f64,
    /// "#rrggbb"
    pub color: String,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WatermarkStamp {
    pub text: String,
    pub size: f64,
    pub color: String,
    /// 0–1
    pub opacity: f64,
    /// Degrees, counter-clockwise.
    pub angle: f64,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct StampSpec {
    #[serde(default)]
    pub texts: Vec<TextStamp>,
    pub watermark: Option<WatermarkStamp>,
    /// Page ranges to stamp ("1-3,5"); every page when empty.
    pub pages: Option<String>,
    /// The number the first stamped page shows for {n}.
    pub start: Option<i64>,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SignSpec {
    /// 0-based page.
    pub page: usize,
    /// Box in page fractions, origin top-left (as the dialog shows it).
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    /// PNG as base64 or a data: URL.
    pub png: String,
    #[serde(default)]
    pub all_pages: bool,
}

#[derive(Deserialize, Clone, Copy, Debug)]
pub struct Margins {
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
    pub left: f64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FormField {
    /// "p<page>-<index>" — stable for one file, used to fill it.
    pub id: String,
    pub page: usize,
    pub name: String,
    /// "text" | "checkbox" | "radio" | "choice" | "signature" | "button"
    pub kind: String,
    pub value: String,
    pub checked: bool,
    pub options: Vec<String>,
    pub read_only: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PdfInfo {
    pub pages: usize,
    pub encrypted: bool,
    pub locked: bool,
    pub has_form: bool,
}

fn parse_hex(c: &str) -> (f64, f64, f64) {
    let h = c.trim_start_matches('#');
    if h.len() == 6 {
        if let Ok(n) = u32::from_str_radix(h, 16) {
            return (
                ((n >> 16) & 255) as f64 / 255.0,
                ((n >> 8) & 255) as f64 / 255.0,
                (n & 255) as f64 / 255.0,
            );
        }
    }
    (0.0, 0.0, 0.0)
}

/// Expand {n} {total} {date} {file} in a stamp.
fn expand(text: &str, n: i64, total: usize, file: &str) -> String {
    let date = time::OffsetDateTime::now_utc().date();
    text.replace("{n}", &n.to_string())
        .replace("{total}", &total.to_string())
        .replace("{date}", &format!("{}-{:02}-{:02}", date.year(), date.month() as u8, date.day()))
        .replace("{file}", file)
}

/// Split plan: "every:N" or comma-separated ranges where each item becomes
/// one file ("1-3, 4, 5-9"). Returns 0-based page groups.
fn split_groups(mode: &str, spec: &str, pages: usize) -> Result<Vec<Vec<usize>>, String> {
    if pages == 0 {
        return Err("the PDF has no pages".into());
    }
    if mode == "every" {
        let n: usize = spec.trim().parse().map_err(|_| "enter how many pages per file".to_string())?;
        if n == 0 {
            return Err("pages per file must be at least 1".into());
        }
        return Ok((0..pages).collect::<Vec<_>>().chunks(n).map(|c| c.to_vec()).collect());
    }
    let mut groups = Vec::new();
    for part in spec.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        groups.push(crate::pdf::parse_ranges_pub(part, pages)?);
    }
    if groups.is_empty() {
        return Err("enter page ranges like 1-3, 4-6".into());
    }
    Ok(groups)
}

fn group_label(g: &[usize]) -> String {
    match (g.first(), g.last()) {
        (Some(a), Some(b)) if a == b => format!("p{}", a + 1),
        (Some(a), Some(b)) if b - a + 1 == g.len() => format!("p{}-{}", a + 1, b + 1),
        _ => format!("p{}+", g.first().map(|a| a + 1).unwrap_or(1)),
    }
}

#[cfg(target_os = "macos")]
pub(crate) mod imp {
    use super::*;
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2::{msg_send, AllocAnyThread};
    use objc2_app_kit::{
        NSAttributedStringDocumentFormats, NSBitmapImageFileType, NSBitmapImageRep, NSColor, NSFont,
        NSGraphicsContext, NSStringDrawing,
    };
    use objc2_core_foundation::{CFURL, CGPoint, CGRect, CGSize};
    use objc2_core_graphics::{CGContext, CGImage, CGPDFContextClose, CGPDFContextCreateWithURL};
    use objc2_foundation::{
        NSAttributedString, NSAttributedStringKey, NSData, NSDictionary, NSMutableAttributedString,
        NSRange, NSString, NSURL,
    };
    use objc2_pdf_kit::{
        PDFAnnotation, PDFDisplayBox, PDFDocument, PDFPage, PDFWidgetCellState, PDFWidgetControlType,
    };

    fn url_for(path: &Path) -> Retained<NSURL> {
        NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()))
    }

    pub fn open(path: &Path, password: Option<&str>) -> Result<Retained<PDFDocument>, String> {
        let doc = unsafe { PDFDocument::initWithURL(PDFDocument::alloc(), &url_for(path)) }
            .ok_or_else(|| format!("cannot open \"{}\" as a PDF", path.display()))?;
        if unsafe { doc.isLocked() } {
            match password {
                Some(pw) if unsafe { doc.unlockWithPassword(&NSString::from_str(pw)) } => {}
                Some(_) => return Err("wrong password".into()),
                None => return Err("this PDF is password-protected — remove the password first".into()),
            }
        }
        Ok(doc)
    }

    fn write(doc: &PDFDocument, dest: &Path, opts: Option<&NSDictionary<NSString, AnyObject>>) -> Result<PathBuf, String> {
        let ok = unsafe {
            match opts {
                Some(o) => doc.writeToURL_withOptions(&url_for(dest), Some(o)),
                None => doc.writeToURL(&url_for(dest)),
            }
        };
        if ok { Ok(dest.to_path_buf()) } else { Err(format!("could not write \"{}\"", dest.display())) }
    }

    pub fn info(path: &Path) -> Result<PdfInfo, String> {
        autoreleasepool(|_| {
            let doc = unsafe { PDFDocument::initWithURL(PDFDocument::alloc(), &url_for(path)) }
                .ok_or_else(|| format!("cannot open \"{}\" as a PDF", path.display()))?;
            let locked = unsafe { doc.isLocked() };
            let pages = unsafe { doc.pageCount() };
            let has_form = !locked && (0..pages).any(|i| {
                unsafe { doc.pageAtIndex(i) }
                    .map(|p| unsafe { p.annotations() }.iter().any(|a| is_widget(&a)))
                    .unwrap_or(false)
            });
            Ok(PdfInfo { pages, encrypted: unsafe { doc.isEncrypted() }, locked, has_form })
        })
    }

    pub fn protect(path: &Path, user_pw: &str, owner_pw: Option<&str>, dest: &Path) -> Result<PathBuf, String> {
        autoreleasepool(|_| {
            let doc = open(path, None)?;
            let user: Retained<AnyObject> = NSString::from_str(user_pw).into();
            // Without a separate owner password, the same one guards editing.
            let owner: Retained<AnyObject> = NSString::from_str(owner_pw.filter(|s| !s.is_empty()).unwrap_or(user_pw)).into();
            let opts = NSDictionary::from_slices(
                &[unsafe { objc2_pdf_kit::PDFDocumentUserPasswordOption }, unsafe { objc2_pdf_kit::PDFDocumentOwnerPasswordOption }],
                &[&*user, &*owner],
            );
            write(&doc, dest, Some(&opts))
        })
    }

    /// Copy every page into a fresh, unencrypted document.
    pub fn unlock(path: &Path, password: &str, dest: &Path) -> Result<PathBuf, String> {
        autoreleasepool(|_| {
            let doc = open(path, Some(password))?;
            let out = unsafe { PDFDocument::new() };
            for i in 0..unsafe { doc.pageCount() } {
                let page = unsafe { doc.pageAtIndex(i) }.ok_or("missing page")?;
                let copy: Retained<PDFPage> = unsafe { msg_send![&*page, copy] };
                unsafe { out.insertPage_atIndex(&copy, out.pageCount()) };
            }
            write(&out, dest, None)
        })
    }

    /// The page's visible size, rotation applied.
    pub(crate) fn page_size(page: &PDFPage) -> (f64, f64) {
        let b = unsafe { page.boundsForBox(PDFDisplayBox::CropBox) };
        let rot = unsafe { page.rotation() }.rem_euclid(360);
        if rot == 90 || rot == 270 { (b.size.height, b.size.width) } else { (b.size.width, b.size.height) }
    }

    /// Re-draw every page into a new PDF, then let `overlay` paint on top
    /// (origin bottom-left of the visible page, `w`×`h` points).
    fn rerender(
        doc: &PDFDocument,
        dest: &Path,
        mut overlay: impl FnMut(&CGContext, usize, f64, f64) -> Result<(), String>,
    ) -> Result<PathBuf, String> {
        let url = url_for(dest);
        let cf: &CFURL = unsafe { &*(&*url as *const NSURL as *const CFURL) };
        let ctx = unsafe { CGPDFContextCreateWithURL(Some(cf), std::ptr::null(), None) }
            .ok_or("cannot create PDF context")?;
        let n = unsafe { doc.pageCount() };
        let mut result = Ok(());
        for i in 0..n {
            let Some(page) = (unsafe { doc.pageAtIndex(i) }) else { continue };
            let (w, h) = page_size(&page);
            let rect = CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(w, h));
            unsafe { CGContext::begin_page(Some(&ctx), &rect) };
            CGContext::save_g_state(Some(&ctx));
            // PDFKit applies the page's rotation and crop-box origin itself.
            unsafe { page.drawWithBox_toContext(PDFDisplayBox::CropBox, &ctx) };
            CGContext::restore_g_state(Some(&ctx));
            CGContext::save_g_state(Some(&ctx));
            if let Err(e) = overlay(&ctx, i, w, h) {
                result = Err(e);
            }
            CGContext::restore_g_state(Some(&ctx));
            CGContext::end_page(Some(&ctx));
            if result.is_err() {
                break;
            }
        }
        CGPDFContextClose(Some(&ctx));
        drop(ctx);
        match result {
            Ok(()) => Ok(dest.to_path_buf()),
            Err(e) => {
                let _ = std::fs::remove_file(dest);
                Err(e)
            }
        }
    }

    /// Draw `text` at (x, y) rotated by `angle`°, anchored at its
    /// (ax, ay) fraction (0,0 = bottom-left, 0.5,0.5 = center).
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn draw_text(ctx: &CGContext, text: &str, x: f64, y: f64, size: f64, color: (f64, f64, f64, f64), bold: bool, angle: f64, ax: f64, ay: f64) {
        let gc = NSGraphicsContext::graphicsContextWithCGContext_flipped(ctx, false);
        NSGraphicsContext::setCurrentContext(Some(&gc));
        let font: Retained<AnyObject> = if bold {
            NSFont::boldSystemFontOfSize(size).into()
        } else {
            NSFont::systemFontOfSize(size).into()
        };
        let col: Retained<AnyObject> = NSColor::colorWithSRGBRed_green_blue_alpha(color.0, color.1, color.2, color.3).into();
        let attrs: Retained<NSDictionary<NSAttributedStringKey, AnyObject>> = NSDictionary::from_slices(
            &[unsafe { objc2_app_kit::NSFontAttributeName }, unsafe { objc2_app_kit::NSForegroundColorAttributeName }],
            &[&*font, &*col],
        );
        let s = NSString::from_str(text);
        let sz = unsafe { s.sizeWithAttributes(Some(&attrs)) };
        CGContext::save_g_state(Some(ctx));
        CGContext::translate_ctm(Some(ctx), x, y);
        CGContext::rotate_ctm(Some(ctx), angle.to_radians());
        unsafe { s.drawAtPoint_withAttributes(CGPoint::new(-sz.width * ax, -sz.height * ay), Some(&attrs)) };
        CGContext::restore_g_state(Some(ctx));
        NSGraphicsContext::setCurrentContext(None);
    }

    pub fn stamp(path: &Path, spec: &StampSpec, dest: &Path) -> Result<PathBuf, String> {
        autoreleasepool(|_| {
            let doc = open(path, None)?;
            let total = unsafe { doc.pageCount() };
            let only: Option<Vec<usize>> = match spec.pages.as_deref().map(str::trim) {
                Some(s) if !s.is_empty() => Some(crate::pdf::parse_ranges_pub(s, total)?),
                _ => None,
            };
            let file = path.file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or_default();
            let start = spec.start.unwrap_or(1);
            // {total} is the last number printed: skipping a cover page
            // gives "1 / 13 … 13 / 13", not "1 / 14 … 13 / 14".
            let stamped = only.as_ref().map_or(total, |l| l.len());
            let total = (start + stamped as i64 - 1).max(0) as usize;
            rerender(&doc, dest, |ctx, i, w, h| {
                let Some(pos) = (match &only { Some(list) => list.iter().position(|&p| p == i), None => Some(i) }) else {
                    return Ok(());
                };
                let n = start + pos as i64;
                if let Some(wm) = &spec.watermark {
                    if !wm.text.trim().is_empty() {
                        let (r, g, b) = parse_hex(&wm.color);
                        draw_text(ctx, &expand(&wm.text, n, total, &file), w / 2.0, h / 2.0, wm.size.max(6.0),
                            (r, g, b, wm.opacity.clamp(0.02, 1.0)), true, wm.angle, 0.5, 0.5);
                    }
                }
                for t in &spec.texts {
                    if t.text.trim().is_empty() {
                        continue;
                    }
                    let (r, g, b) = parse_hex(&t.color);
                    let size = t.size.clamp(4.0, 144.0);
                    let margin = (w.min(h) * 0.045).clamp(18.0, 42.0);
                    let (x, ax) = match t.align.as_str() {
                        "left" => (margin, 0.0),
                        "right" => (w - margin, 1.0),
                        _ => (w / 2.0, 0.5),
                    };
                    let (y, ay) = if t.vertical == "top" { (h - margin, 1.0) } else { (margin, 0.0) };
                    draw_text(ctx, &expand(&t.text, n, total, &file), x, y, size, (r, g, b, 1.0), false, 0.0, ax, ay);
                }
                Ok(())
            })
        })
    }

    fn cgimage_from_png(png: &[u8]) -> Result<objc2_core_foundation::CFRetained<CGImage>, String> {
        let rep = NSBitmapImageRep::initWithData(NSBitmapImageRep::alloc(), &NSData::with_bytes(png))
            .ok_or("the signature image could not be read")?;
        rep.CGImage().map(Into::into).ok_or_else(|| "the signature image could not be read".to_string())
    }

    pub fn sign(path: &Path, spec: &SignSpec, png: &[u8], dest: &Path) -> Result<PathBuf, String> {
        autoreleasepool(|_| {
            let doc = open(path, None)?;
            let total = unsafe { doc.pageCount() };
            if spec.page >= total {
                return Err(format!("page {} doesn't exist", spec.page + 1));
            }
            let img = cgimage_from_png(png)?;
            rerender(&doc, dest, |ctx, i, w, h| {
                if i == spec.page || spec.all_pages {
                    let rect = CGRect::new(
                        CGPoint::new(spec.x * w, (1.0 - spec.y - spec.h) * h),
                        CGSize::new(spec.w * w, spec.h * h),
                    );
                    CGContext::draw_image(Some(ctx), rect, Some(&img));
                }
                Ok(())
            })
        })
    }

    pub fn flatten(path: &Path, dest: &Path) -> Result<PathBuf, String> {
        autoreleasepool(|_| {
            let doc = open(path, None)?;
            rerender(&doc, dest, |_, _, _, _| Ok(()))
        })
    }

    /// macOS's own "Gray Tone" Quartz filter (keeps text and vector art).
    fn quartz_filter(name: &str) -> Option<Retained<AnyObject>> {
        static LOAD: std::sync::Once = std::sync::Once::new();
        LOAD.call_once(|| unsafe {
            libc::dlopen(c"/System/Library/Frameworks/Quartz.framework/Quartz".as_ptr(), libc::RTLD_LAZY);
        });
        let cls = AnyClass::get(c"QuartzFilter")?;
        let path = format!("/System/Library/Filters/{name}.qfilter");
        if !Path::new(&path).exists() {
            return None;
        }
        let url = NSURL::fileURLWithPath(&NSString::from_str(&path));
        unsafe { msg_send![cls, quartzFilterWithURL: &*url] }
    }

    pub fn grayscale(path: &Path, dest: &Path) -> Result<PathBuf, String> {
        autoreleasepool(|_| {
            let doc = open(path, None)?;
            let filter = quartz_filter("Gray Tone").ok_or("the Gray Tone filter isn't available on this Mac")?;
            let key = NSString::from_str("QuartzFilter");
            let opts: Retained<NSDictionary<NSString, AnyObject>> = NSDictionary::from_slices(&[&*key], &[&*filter]);
            write(&doc, dest, Some(&opts))
        })
    }

    /// Render a page (rotation applied) to PNG at `width` px.
    pub fn page_png(path: &Path, index: usize, width: f64) -> Result<(Vec<u8>, f64, f64), String> {
        autoreleasepool(|_| {
            let doc = open(path, None)?;
            let page = unsafe { doc.pageAtIndex(index) }.ok_or_else(|| format!("page {} doesn't exist", index + 1))?;
            let (pw, ph) = page_size(&page);
            let w = width.clamp(32.0, 2400.0);
            let h = (w * ph / pw).max(1.0);
            let img = unsafe { page.thumbnailOfSize_forBox(CGSize::new(w, h), PDFDisplayBox::CropBox) };
            let tiff = img.TIFFRepresentation().ok_or("could not render page")?;
            let rep = NSBitmapImageRep::initWithData(NSBitmapImageRep::alloc(), &tiff).ok_or("could not render page")?;
            let data = unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new()) }
                .ok_or("could not encode page")?;
            Ok((unsafe { data.as_bytes_unchecked() }.to_vec(), pw, ph))
        })
    }

    /// Bounding box of non-white content in the page's crop box (points,
    /// unrotated page space), or None for a blank page.
    fn content_box(page: &PDFPage) -> Option<CGRect> {
        let rot = unsafe { page.rotation() };
        unsafe { page.setRotation(0) };
        let b = unsafe { page.boundsForBox(PDFDisplayBox::CropBox) };
        let scale = 1.5; // 108 dpi — enough to find the edges
        let (w, h) = ((b.size.width * scale).ceil() as usize, (b.size.height * scale).ceil() as usize);
        let img = unsafe { page.thumbnailOfSize_forBox(CGSize::new(w as f64, h as f64), PDFDisplayBox::CropBox) };
        unsafe { page.setRotation(rot) };
        let tiff = img.TIFFRepresentation()?;
        let rep = NSBitmapImageRep::initWithData(NSBitmapImageRep::alloc(), &tiff)?;
        let (rw, rh) = (rep.pixelsWide() as usize, rep.pixelsHigh() as usize);
        let spp = rep.samplesPerPixel() as usize;
        let bpr = rep.bytesPerRow() as usize;
        let alpha = rep.hasAlpha();
        let data = rep.bitmapData();
        if data.is_null() || rw == 0 || rh == 0 || rep.bitsPerSample() != 8 {
            return None;
        }
        let px = unsafe { std::slice::from_raw_parts(data, bpr * rh) };
        let (mut x0, mut y0, mut x1, mut y1) = (rw, rh, 0usize, 0usize);
        for y in 0..rh {
            let row = &px[y * bpr..y * bpr + rw * spp];
            for x in 0..rw {
                let p = &row[x * spp..x * spp + spp];
                let a = if alpha { p[spp - 1] } else { 255 };
                let color = &p[..spp.saturating_sub(alpha as usize).max(1)];
                if a > 16 && color.iter().any(|&c| c < 235) {
                    x0 = x0.min(x); y0 = y0.min(y); x1 = x1.max(x); y1 = y1.max(y);
                }
            }
        }
        if x1 < x0 || y1 < y0 {
            return None;
        }
        let sx = b.size.width / rw as f64;
        let sy = b.size.height / rh as f64;
        // Bitmap rows run top-down; PDF y runs bottom-up.
        Some(CGRect::new(
            CGPoint::new(b.origin.x + x0 as f64 * sx, b.origin.y + (rh - 1 - y1) as f64 * sy),
            CGSize::new((x1 - x0 + 1) as f64 * sx, (y1 - y0 + 1) as f64 * sy),
        ))
    }

    pub fn crop(path: &Path, margins: Option<Margins>, dest: &Path) -> Result<PathBuf, String> {
        autoreleasepool(|_| {
            let doc = open(path, None)?;
            let n = unsafe { doc.pageCount() };
            for i in 0..n {
                let Some(page) = (unsafe { doc.pageAtIndex(i) }) else { continue };
                let b = unsafe { page.boundsForBox(PDFDisplayBox::CropBox) };
                let r = match margins {
                    Some(m) => CGRect::new(
                        CGPoint::new(b.origin.x + m.left, b.origin.y + m.bottom),
                        CGSize::new(b.size.width - m.left - m.right, b.size.height - m.top - m.bottom),
                    ),
                    None => match content_box(&page) {
                        // A little air around the content.
                        Some(c) => {
                            let pad = 8.0;
                            let x = (c.origin.x - pad).max(b.origin.x);
                            let y = (c.origin.y - pad).max(b.origin.y);
                            let x2 = (c.origin.x + c.size.width + pad).min(b.origin.x + b.size.width);
                            let y2 = (c.origin.y + c.size.height + pad).min(b.origin.y + b.size.height);
                            CGRect::new(CGPoint::new(x, y), CGSize::new(x2 - x, y2 - y))
                        }
                        None => continue,
                    },
                };
                if r.size.width < 36.0 || r.size.height < 36.0 {
                    return Err(format!("the margins leave nothing of page {}", i + 1));
                }
                unsafe { page.setBounds_forBox(r, PDFDisplayBox::CropBox) };
            }
            write(&doc, dest, None)
        })
    }

    fn joined_text(doc: &PDFDocument) -> Retained<NSMutableAttributedString> {
        let out = NSMutableAttributedString::new();
        let n = unsafe { doc.pageCount() };
        for i in 0..n {
            let Some(page) = (unsafe { doc.pageAtIndex(i) }) else { continue };
            if let Some(s) = unsafe { page.attributedString() } {
                out.appendAttributedString(&s);
            }
            if i + 1 < n {
                let sep = NSAttributedString::from_nsstring(&NSString::from_str("\n\n"));
                out.appendAttributedString(&sep);
            }
        }
        out
    }

    pub fn to_docx(path: &Path, dest: &Path) -> Result<PathBuf, String> {
        autoreleasepool(|_| {
            let doc = open(path, None)?;
            let text = joined_text(&doc);
            if text.length() == 0 {
                return Err("this PDF has no text layer — run Make Searchable (OCR) first".into());
            }
            let kind: Retained<AnyObject> = NSString::from_str(&unsafe { objc2_app_kit::NSOfficeOpenXMLTextDocumentType }.to_string()).into();
            let attrs = NSDictionary::from_slices(&[unsafe { objc2_app_kit::NSDocumentTypeDocumentAttribute }], &[&*kind]);
            let data = unsafe { text.dataFromRange_documentAttributes_error(NSRange::new(0, text.length()), &attrs) }
                .map_err(|e| format!("Word export failed: {}", e.localizedDescription()))?;
            std::fs::write(dest, unsafe { data.as_bytes_unchecked() }).map_err(|e| e.to_string())?;
            Ok(dest.to_path_buf())
        })
    }

    pub fn to_text(path: &Path, dest: &Path) -> Result<PathBuf, String> {
        autoreleasepool(|_| {
            let doc = open(path, None)?;
            let n = unsafe { doc.pageCount() };
            let mut out = String::new();
            for i in 0..n {
                if let Some(s) = unsafe { doc.pageAtIndex(i) }.and_then(|p| unsafe { p.string() }) {
                    if !out.is_empty() {
                        out.push_str("\n\n");
                    }
                    out.push_str(&s.to_string());
                }
            }
            if out.trim().is_empty() {
                return Err("this PDF has no text layer — run Make Searchable (OCR) first".into());
            }
            std::fs::write(dest, out).map_err(|e| e.to_string())?;
            Ok(dest.to_path_buf())
        })
    }

    fn is_widget(a: &PDFAnnotation) -> bool {
        unsafe { a.r#type() }.map(|t| t.to_string() == "Widget").unwrap_or(false)
    }

    fn field_kind(a: &PDFAnnotation) -> &'static str {
        let ft = unsafe { a.widgetFieldType() }.to_string();
        if ft == unsafe { objc2_pdf_kit::PDFAnnotationWidgetSubtypeText }.to_string() {
            "text"
        } else if ft == unsafe { objc2_pdf_kit::PDFAnnotationWidgetSubtypeChoice }.to_string() {
            "choice"
        } else if ft == unsafe { objc2_pdf_kit::PDFAnnotationWidgetSubtypeSignature }.to_string() {
            "signature"
        } else if ft == unsafe { objc2_pdf_kit::PDFAnnotationWidgetSubtypeButton }.to_string() {
            match unsafe { a.widgetControlType() } {
                PDFWidgetControlType::CheckBoxControl => "checkbox",
                PDFWidgetControlType::RadioButtonControl => "radio",
                _ => "button",
            }
        } else {
            "button"
        }
    }

    pub fn form_fields(path: &Path) -> Result<Vec<FormField>, String> {
        autoreleasepool(|_| {
            let doc = open(path, None)?;
            let mut out = Vec::new();
            for p in 0..unsafe { doc.pageCount() } {
                let Some(page) = (unsafe { doc.pageAtIndex(p) }) else { continue };
                for (i, a) in unsafe { page.annotations() }.iter().enumerate() {
                    if !is_widget(&a) {
                        continue;
                    }
                    let kind = field_kind(&a);
                    if kind == "button" {
                        continue; // push buttons hold no value
                    }
                    let name = unsafe { a.fieldName() }.map(|s| s.to_string()).unwrap_or_default();
                    let (value, checked) = match kind {
                        "checkbox" | "radio" => (
                            unsafe { a.buttonWidgetStateString() }.to_string(),
                            unsafe { a.buttonWidgetState() } == PDFWidgetCellState::OnState,
                        ),
                        _ => (unsafe { a.widgetStringValue() }.map(|s| s.to_string()).unwrap_or_default(), false),
                    };
                    let options = if kind == "choice" {
                        unsafe { a.choices() }.map(|c| c.iter().map(|s| s.to_string()).collect()).unwrap_or_default()
                    } else {
                        Vec::new()
                    };
                    out.push(FormField {
                        id: format!("p{p}-{i}"),
                        page: p,
                        name,
                        kind: kind.into(),
                        value,
                        checked,
                        options,
                        read_only: unsafe { a.isReadOnly() },
                    });
                }
            }
            Ok(out)
        })
    }

    /// Fill fields by id ("true"/"false" for check boxes and radio buttons).
    pub fn form_fill(path: &Path, values: &HashMap<String, String>, flatten_after: bool, dest: &Path) -> Result<PathBuf, String> {
        autoreleasepool(|_| {
            let doc = open(path, None)?;
            for p in 0..unsafe { doc.pageCount() } {
                let Some(page) = (unsafe { doc.pageAtIndex(p) }) else { continue };
                for (i, a) in unsafe { page.annotations() }.iter().enumerate() {
                    let Some(v) = values.get(&format!("p{p}-{i}")) else { continue };
                    if !is_widget(&a) || unsafe { a.isReadOnly() } {
                        continue;
                    }
                    match field_kind(&a) {
                        "checkbox" | "radio" => unsafe {
                            a.setButtonWidgetState(if v == "true" { PDFWidgetCellState::OnState } else { PDFWidgetCellState::OffState })
                        },
                        "text" | "choice" => unsafe { a.setWidgetStringValue(Some(&NSString::from_str(v))) },
                        _ => {}
                    }
                }
            }
            if flatten_after {
                rerender(&doc, dest, |_, _, _, _| Ok(()))
            } else {
                write(&doc, dest, None)
            }
        })
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use super::*;
    const NA: &str = "PDF tools need macOS";
    pub fn info(_: &Path) -> Result<PdfInfo, String> { Err(NA.into()) }
    pub fn protect(_: &Path, _: &str, _: Option<&str>, _: &Path) -> Result<PathBuf, String> { Err(NA.into()) }
    pub fn unlock(_: &Path, _: &str, _: &Path) -> Result<PathBuf, String> { Err(NA.into()) }
    pub fn stamp(_: &Path, _: &StampSpec, _: &Path) -> Result<PathBuf, String> { Err(NA.into()) }
    pub fn sign(_: &Path, _: &SignSpec, _: &[u8], _: &Path) -> Result<PathBuf, String> { Err(NA.into()) }
    pub fn flatten(_: &Path, _: &Path) -> Result<PathBuf, String> { Err(NA.into()) }
    pub fn grayscale(_: &Path, _: &Path) -> Result<PathBuf, String> { Err(NA.into()) }
    pub fn page_png(_: &Path, _: usize, _: f64) -> Result<(Vec<u8>, f64, f64), String> { Err(NA.into()) }
    pub fn crop(_: &Path, _: Option<Margins>, _: &Path) -> Result<PathBuf, String> { Err(NA.into()) }
    pub fn to_docx(_: &Path, _: &Path) -> Result<PathBuf, String> { Err(NA.into()) }
    pub fn to_text(_: &Path, _: &Path) -> Result<PathBuf, String> { Err(NA.into()) }
    pub fn form_fields(_: &Path) -> Result<Vec<FormField>, String> { Err(NA.into()) }
    pub fn form_fill(_: &Path, _: &HashMap<String, String>, _: bool, _: &Path) -> Result<PathBuf, String> { Err(NA.into()) }
}

fn s(p: PathBuf) -> String {
    p.to_string_lossy().to_string()
}

// ── Commands ────────────────────────────────────────────────

#[command]
pub async fn pdf_info(path: String) -> Result<PdfInfo, String> {
    blocking(move || imp::info(Path::new(&path))).await
}

/// Split into several files: mode "every" (spec = pages per file) or
/// "ranges" (spec = "1-3, 4-6": one file per comma-separated item).
#[command]
pub async fn pdf_split(path: String, mode: String, spec: String) -> Result<Vec<String>, String> {
    blocking(move || {
        let src = Path::new(&path);
        let pages = crate::pdf::page_count_pub(src)?;
        let groups = split_groups(&mode, &spec, pages)?;
        if groups.len() == 1 && groups[0].len() == pages {
            return Err("that would just copy the whole PDF — choose fewer pages per file".into());
        }
        let mut out = Vec::new();
        for g in &groups {
            let dest = dest_for(src, &group_label(g), "pdf");
            out.push(s(crate::pdf::extract_pub(src, g, &dest)?));
        }
        Ok(out)
    })
    .await
}

#[command]
pub async fn pdf_protect(path: String, password: String, owner_password: Option<String>) -> Result<String, String> {
    blocking(move || {
        if password.is_empty() {
            return Err("enter a password".into());
        }
        let src = Path::new(&path);
        imp::protect(src, &password, owner_password.as_deref(), &dest_for(src, "protected", "pdf")).map(s)
    })
    .await
}

#[command]
pub async fn pdf_unlock(path: String, password: String) -> Result<String, String> {
    blocking(move || {
        let src = Path::new(&path);
        imp::unlock(src, &password, &dest_for(src, "unlocked", "pdf")).map(s)
    })
    .await
}

#[command]
pub async fn pdf_stamp(path: String, spec: StampSpec, suffix: Option<String>) -> Result<String, String> {
    blocking(move || {
        if spec.texts.iter().all(|t| t.text.trim().is_empty())
            && spec.watermark.as_ref().map(|w| w.text.trim().is_empty()).unwrap_or(true)
        {
            return Err("nothing to add — type some text".into());
        }
        let src = Path::new(&path);
        imp::stamp(src, &spec, &dest_for(src, suffix.as_deref().unwrap_or("stamped"), "pdf")).map(s)
    })
    .await
}

#[command]
pub async fn pdf_sign(path: String, spec: SignSpec) -> Result<String, String> {
    use base64::Engine;
    blocking(move || {
        let b64 = spec.png.split_once(',').map(|(_, b)| b).unwrap_or(&spec.png);
        let png = base64::engine::general_purpose::STANDARD
            .decode(b64.trim())
            .map_err(|e| format!("bad signature image: {e}"))?;
        if !(spec.w > 0.0 && spec.h > 0.0) {
            return Err("place the signature on the page".into());
        }
        let src = Path::new(&path);
        imp::sign(src, &spec, &png, &dest_for(src, "signed", "pdf")).map(s)
    })
    .await
}

#[command]
pub async fn pdf_flatten(path: String) -> Result<String, String> {
    blocking(move || {
        let src = Path::new(&path);
        imp::flatten(src, &dest_for(src, "flattened", "pdf")).map(s)
    })
    .await
}

#[command]
pub async fn pdf_grayscale(path: String) -> Result<String, String> {
    blocking(move || {
        let src = Path::new(&path);
        imp::grayscale(src, &dest_for(src, "grayscale", "pdf")).map(s)
    })
    .await
}

/// A page as a PNG data URL plus its size in points (for placing things).
#[command]
pub async fn pdf_page_image(path: String, page: usize, width: f64) -> Result<(String, f64, f64), String> {
    use base64::Engine;
    blocking(move || {
        let (png, w, h) = imp::page_png(Path::new(&path), page, width)?;
        Ok((format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(png)), w, h))
    })
    .await
}

/// Crop every page by fixed margins (points), or trim whitespace when
/// `margins` is None.
#[command]
pub async fn pdf_crop(path: String, margins: Option<Margins>) -> Result<String, String> {
    blocking(move || {
        let src = Path::new(&path);
        imp::crop(src, margins, &dest_for(src, "cropped", "pdf")).map(s)
    })
    .await
}

/// Export the text layer as Word (.docx) or plain text (.txt).
#[command]
pub async fn pdf_export_text(path: String, format: String) -> Result<String, String> {
    blocking(move || {
        let src = Path::new(&path);
        let dir = src.parent().unwrap_or(src);
        match format.as_str() {
            "docx" => imp::to_docx(src, &unique_dest(dir, &format!("{}.docx", stem_of(src)))).map(s),
            _ => imp::to_text(src, &unique_dest(dir, &format!("{}.txt", stem_of(src)))).map(s),
        }
    })
    .await
}

#[command]
pub async fn pdf_form_fields(path: String) -> Result<Vec<FormField>, String> {
    blocking(move || imp::form_fields(Path::new(&path))).await
}

#[command]
pub async fn pdf_form_fill(path: String, values: HashMap<String, String>, flatten: bool) -> Result<String, String> {
    blocking(move || {
        let src = Path::new(&path);
        imp::form_fill(src, &values, flatten, &dest_for(src, "filled", "pdf")).map(s)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_plans() {
        assert_eq!(split_groups("every", "2", 5).unwrap(), vec![vec![0, 1], vec![2, 3], vec![4]]);
        assert_eq!(split_groups("ranges", "1-2, 4", 5).unwrap(), vec![vec![0, 1], vec![3]]);
        assert!(split_groups("every", "0", 5).is_err());
        assert!(split_groups("ranges", "9", 5).is_err());
        assert_eq!(group_label(&[0, 1, 2]), "p1-3");
        assert_eq!(group_label(&[4]), "p5");
    }

    #[test]
    fn tokens_expand() {
        assert_eq!(expand("Page {n} of {total}", 3, 9, "a.pdf"), "Page 3 of 9");
        assert_eq!(expand("{file}", 1, 1, "a.pdf"), "a.pdf");
        assert_eq!(parse_hex("#ff0000"), (1.0, 0.0, 0.0));
    }

    #[cfg(target_os = "macos")]
    fn fixture(dir: &Path, pages: usize) -> PathBuf {
        // Build a text PDF with CoreText-free means: images → PDF via PDFKit.
        let mut imgs = Vec::new();
        for i in 0..pages {
            let p = dir.join(format!("pg{i}.png"));
            let mut img = image::RgbaImage::from_pixel(200, 260, image::Rgba([255, 255, 255, 255]));
            for y in 60..200 {
                for x in 40..160 {
                    img.put_pixel(x, y, image::Rgba([(i * 60) as u8, 20, 200, 255]));
                }
            }
            img.save(&p).unwrap();
            imgs.push(p.to_string_lossy().to_string());
        }
        let dest = dir.join("src.pdf");
        crate::pdf::images_to_pdf_pub(&imgs, &dest).unwrap();
        dest
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn compose_mixes_files_repeats_and_rotates() {
        let dir = tempfile::tempdir().unwrap();
        let a = fixture(dir.path(), 3);
        let b_dir = dir.path().join("b");
        std::fs::create_dir(&b_dir).unwrap();
        let b = fixture(&b_dir, 2);
        let (a, b) = (s(a), s(b));
        let items = vec![(a.clone(), 2, 0), (b.clone(), 0, 90), (a.clone(), 0, 0), (a.clone(), 0, 180)];
        let out = crate::pdf::compose_pub(&items, &dir.path().join("out.pdf")).unwrap();
        let info = imp::info(&out).unwrap();
        assert_eq!(info.pages, 4);
        // Rotating one copy of page 1 must not rotate the other copy.
        assert_eq!(crate::pdf::page_rotations(&out).unwrap(), vec![0, 90, 0, 180]);
        assert!(crate::pdf::compose_pub(&[(a.clone(), 9, 0)], &dir.path().join("bad.pdf")).is_err());
        assert!(crate::pdf::compose_pub(&[], &dir.path().join("empty.pdf")).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn split_protect_unlock_stamp_sign_crop() {
        let dir = tempfile::tempdir().unwrap();
        let src = fixture(dir.path(), 3);
        assert_eq!(imp::info(&src).unwrap().pages, 3);

        // Protect → locked → unlock with the right password only.
        let locked = imp::protect(&src, "s3cret", None, &dir.path().join("locked.pdf")).unwrap();
        let li = imp::info(&locked).unwrap();
        assert!(li.encrypted && li.locked);
        assert!(imp::unlock(&locked, "nope", &dir.path().join("x.pdf")).is_err());
        let open = imp::unlock(&locked, "s3cret", &dir.path().join("open.pdf")).unwrap();
        let oi = imp::info(&open).unwrap();
        assert!(!oi.locked && !oi.encrypted && oi.pages == 3);

        // Stamping keeps every page and makes them bigger files (text drawn).
        let spec = StampSpec {
            texts: vec![TextStamp { text: "Page {n} of {total}".into(), align: "center".into(), vertical: "bottom".into(), size: 10.0, color: "#000000".into() }],
            watermark: Some(WatermarkStamp { text: "DRAFT".into(), size: 40.0, color: "#ff0000".into(), opacity: 0.3, angle: 45.0 }),
            pages: None,
            start: Some(1),
        };
        let stamped = imp::stamp(&src, &spec, &dir.path().join("stamped.pdf")).unwrap();
        assert_eq!(imp::info(&stamped).unwrap().pages, 3);
        let text = crate::pdf::doc_text(&stamped).unwrap();
        assert!(text.contains("Page 2 of 3"), "stamped text missing: {text:?}");
        assert!(text.contains("DRAFT"));

        // Signing draws an image on one page.
        let sig = image::RgbaImage::from_pixel(40, 20, image::Rgba([0, 0, 0, 255]));
        let mut png = std::io::Cursor::new(Vec::new());
        sig.write_to(&mut png, image::ImageFormat::Png).unwrap();
        let sspec = SignSpec { page: 1, x: 0.5, y: 0.8, w: 0.3, h: 0.1, png: String::new(), all_pages: false };
        let signed = imp::sign(&src, &sspec, png.get_ref(), &dir.path().join("signed.pdf")).unwrap();
        assert_eq!(imp::info(&signed).unwrap().pages, 3);

        // Auto-crop trims the white margin around the colored block.
        let cropped = imp::crop(&src, None, &dir.path().join("crop.pdf")).unwrap();
        let (_, w, h) = imp::page_png(&cropped, 0, 100.0).unwrap();
        let (_, w0, h0) = imp::page_png(&src, 0, 100.0).unwrap();
        assert!(w < w0 && h < h0, "crop didn't shrink: {w}x{h} vs {w0}x{h0}");
        let manual = imp::crop(&src, Some(Margins { top: 10.0, right: 10.0, bottom: 10.0, left: 10.0 }), &dir.path().join("m.pdf")).unwrap();
        let (_, mw, _) = imp::page_png(&manual, 0, 100.0).unwrap();
        assert!((mw - (w0 - 20.0)).abs() < 0.5);

        // Grayscale + flatten produce readable PDFs.
        let gray = imp::grayscale(&src, &dir.path().join("gray.pdf")).unwrap();
        assert_eq!(imp::info(&gray).unwrap().pages, 3);
        let flat = imp::flatten(&src, &dir.path().join("flat.pdf")).unwrap();
        assert_eq!(imp::info(&flat).unwrap().pages, 3);

        // Splitting every 2 pages → 2 files.
        let groups = split_groups("every", "2", 3).unwrap();
        for g in &groups {
            let d = dest_for(&src, &group_label(g), "pdf");
            crate::pdf::extract_pub(&src, g, &d).unwrap();
            assert_eq!(imp::info(&d).unwrap().pages, g.len());
        }

        // Text export of a stamped (text-bearing) PDF.
        let docx = imp::to_docx(&stamped, &dir.path().join("s.docx")).unwrap();
        let bytes = std::fs::read(&docx).unwrap();
        assert_eq!(&bytes[0..2], b"PK");
        assert!(imp::to_text(&src, &dir.path().join("none.txt")).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn grayscale_removes_color() {
        let dir = tempfile::tempdir().unwrap();
        let src = fixture(dir.path(), 1);
        let gray = imp::grayscale(&src, &dir.path().join("g.pdf")).unwrap();
        let (png, _, _) = imp::page_png(&gray, 0, 200.0).unwrap();
        let img = image::load_from_memory(&png).unwrap().to_rgba8();
        let p = img.get_pixel(100, 130);
        let spread = p[0].max(p[1]).max(p[2]) - p[0].min(p[1]).min(p[2]);
        assert!(spread < 12, "still colored: {p:?}");
    }
}
