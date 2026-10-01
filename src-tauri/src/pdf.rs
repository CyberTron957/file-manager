//! PDF tools built on PDFKit — merge, extract, rotate, rasterize-compress,
//! pages→images and images→PDF. Everything writes a *new* file (never
//! mutates the source) so every op lands in the undo journal as a Create
//! and Cmd+Z trashes the output.
//!
//! All PDFKit calls are unsafe Objective-C messaging; each op runs inside an
//! autoreleasepool on the blocking pool so autoreleased NSImages drain.

use crate::util::{blocking, unique_dest};
use std::path::{Path, PathBuf};

fn stem_of(path: &Path) -> String {
    path.file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "output".into())
}

/// "<stem> <suffix>.<ext>" next to `source`, de-duplicated.
fn dest_for(source: &Path, suffix: &str, ext: &str) -> PathBuf {
    let dir = source.parent().unwrap_or(source);
    unique_dest(dir, &format!("{} {}.{}", stem_of(source), suffix, ext))
}

/// "1-3,5,8-9" → sorted unique 0-based page indexes, bounds-checked.
fn parse_ranges(spec: &str, pages: usize) -> Result<Vec<usize>, String> {
    let mut idxs = Vec::new();
    for part in spec.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let (a, b) = match part.split_once('-') {
            Some((a, b)) => (a.trim(), b.trim()),
            None => (part, part),
        };
        let (lo, hi): (usize, usize) = match (a.parse(), b.parse()) {
            (Ok(lo), Ok(hi)) if lo > 0 && hi >= lo => (lo, hi),
            _ => return Err(format!("\"{part}\" is not a valid page range")),
        };
        idxs.extend((lo..=hi).map(|p| p - 1));
    }
    idxs.sort_unstable();
    idxs.dedup();
    if idxs.is_empty() {
        return Err("no pages selected".into());
    }
    if let Some(&last) = idxs.last() {
        if last >= pages {
            return Err(format!(
                "page {} is beyond the document's {pages} pages",
                last + 1
            ));
        }
    }
    Ok(idxs)
}

#[cfg(target_os = "macos")]
mod imp {
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::AnyObject;
    use objc2::AllocAnyThread;
    use objc2_app_kit::{
        NSBitmapImageFileType, NSBitmapImageRep, NSImage, NSImageCompressionFactor,
    };
    use objc2_foundation::{NSDictionary, NSNumber, NSSize, NSString, NSURL};
    use objc2_pdf_kit::{PDFDisplayBox, PDFDocument, PDFPage};
    use std::path::{Path, PathBuf};

    fn url_for(path: &Path) -> Retained<NSURL> {
        let s = NSString::from_str(&path.to_string_lossy());
        NSURL::fileURLWithPath(&s)
    }

    fn open_doc(path: &Path) -> Result<Retained<PDFDocument>, String> {
        let url = url_for(path);
        unsafe { PDFDocument::initWithURL(PDFDocument::alloc(), &url) }
            .ok_or_else(|| format!("cannot open \"{}\" as a PDF", path.display()))
    }

    pub fn page_count(path: &Path) -> Result<usize, String> {
        autoreleasepool(|_| Ok(unsafe { open_doc(path)?.pageCount() }))
    }

    fn write_doc(doc: &PDFDocument, dest: &Path) -> Result<PathBuf, String> {
        let url = url_for(dest);
        if unsafe { doc.writeToURL(&url) } {
            Ok(dest.to_path_buf())
        } else {
            Err(format!("could not write \"{}\"", dest.display()))
        }
    }

    /// Render one page to encoded image data at the given pixel width/height.
    fn render_page(page: &PDFPage, w: f64, h: f64, jpeg: Option<f64>) -> Result<Vec<u8>, String> {
        let img = unsafe { page.thumbnailOfSize_forBox(NSSize::new(w, h), PDFDisplayBox::MediaBox) };
        let tiff = img.TIFFRepresentation()
            .ok_or_else(|| "could not render page".to_string())?;
        let rep = NSBitmapImageRep::initWithData(NSBitmapImageRep::alloc(), &tiff)
            .ok_or_else(|| "could not decode page".to_string())?;
        let (file_type, props) = match jpeg {
            Some(q) => {
                let quality: Retained<AnyObject> =
                    NSNumber::new_f64(q.clamp(0.05, 1.0)).into();
                (
                    NSBitmapImageFileType::JPEG,
                    NSDictionary::from_slices(
                        &[unsafe { NSImageCompressionFactor }],
                        &[&*quality],
                    ),
                )
            }
            None => (
                NSBitmapImageFileType::PNG,
                NSDictionary::<objc2_app_kit::NSBitmapImageRepPropertyKey, AnyObject>::new(),
            ),
        };
        let data = unsafe { rep.representationUsingType_properties(file_type, &props) }
            .ok_or_else(|| "could not encode page".to_string())?;
        Ok(unsafe { data.as_bytes_unchecked() }.to_vec())
    }

    /// Pixel size for a page rendered at `dpi` (72 pt/inch), capped at 4000px.
    fn page_px(page: &PDFPage, dpi: f64) -> (f64, f64) {
        let bounds = unsafe { page.boundsForBox(PDFDisplayBox::MediaBox) };
        let scale =
            (dpi / 72.0).min(4000.0 / bounds.size.width.max(bounds.size.height).max(1.0));
        (
            (bounds.size.width * scale).max(1.0),
            (bounds.size.height * scale).max(1.0),
        )
    }

    pub fn merge(paths: &[String], dest: &Path) -> Result<PathBuf, String> {
        autoreleasepool(|_| {
            let out = unsafe { PDFDocument::new() };
            for src in paths {
                let doc = open_doc(Path::new(src))?;
                for i in 0..unsafe { doc.pageCount() } {
                    let page = unsafe { doc.pageAtIndex(i) }
                        .ok_or_else(|| format!("missing page {} in {src}", i + 1))?;
                    let at = unsafe { out.pageCount() };
                    unsafe { out.insertPage_atIndex(&page, at) };
                }
            }
            if unsafe { out.pageCount() } == 0 {
                return Err("merged document would be empty".into());
            }
            write_doc(&out, dest)
        })
    }

    pub fn extract(path: &Path, idxs: &[usize], dest: &Path) -> Result<PathBuf, String> {
        autoreleasepool(|_| {
            let doc = open_doc(path)?;
            let out = unsafe { PDFDocument::new() };
            for &i in idxs {
                let page = unsafe { doc.pageAtIndex(i) }
                    .ok_or_else(|| format!("missing page {}", i + 1))?;
                let at = unsafe { out.pageCount() };
                unsafe { out.insertPage_atIndex(&page, at) };
            }
            write_doc(&out, dest)
        })
    }

    pub fn rotate(path: &Path, degrees: i64, dest: &Path) -> Result<PathBuf, String> {
        autoreleasepool(|_| {
            let doc = open_doc(path)?;
            for i in 0..unsafe { doc.pageCount() } {
                if let Some(page) = unsafe { doc.pageAtIndex(i) } {
                    let cur = unsafe { page.rotation() };
                    unsafe { page.setRotation((cur + degrees as isize).rem_euclid(360)) };
                }
            }
            write_doc(&doc, dest)
        })
    }

    /// Rasterize each page at `dpi` into a JPEG inside a fresh PDF — the
    /// honest trade: "smaller file, text becomes pixels".
    pub fn compress(path: &Path, dpi: u32, quality: f32, dest: &Path) -> Result<PathBuf, String> {
        autoreleasepool(|_| {
            let doc = open_doc(path)?;
            let out = unsafe { PDFDocument::new() };
            let dpi = dpi.clamp(50, 300) as f64;
            for i in 0..unsafe { doc.pageCount() } {
                let page = unsafe { doc.pageAtIndex(i) }
                    .ok_or_else(|| format!("missing page {}", i + 1))?;
                let (w, h) = page_px(&page, dpi);
                let jpeg = render_page(&page, w, h, Some(quality as f64))?;
                let rimg = NSImage::initWithData(
                    NSImage::alloc(),
                    &objc2_foundation::NSData::with_bytes(&jpeg),
                )
                .ok_or_else(|| format!("could not load rendered page {}", i + 1))?;
                let rpage = unsafe { PDFPage::initWithImage(PDFPage::alloc(), &rimg) }
                    .ok_or_else(|| format!("could not build page {}", i + 1))?;
                let at = unsafe { out.pageCount() };
                unsafe { out.insertPage_atIndex(&rpage, at) };
            }
            write_doc(&out, dest)
        })
    }

    /// Render each page to PNG or JPEG files next to the source.
    pub fn pages_to_images(path: &Path, format: &str, dest_for: &Path) -> Result<Vec<PathBuf>, String> {
        autoreleasepool(|_| {
            let doc = open_doc(path)?;
            let jpeg = matches!(format, "jpeg" | "jpg");
            let mut written = Vec::new();
            let dir = dest_for.to_path_buf();
            let stem = crate::pdf::stem_of(path);
            for i in 0..unsafe { doc.pageCount() } {
                let page = unsafe { doc.pageAtIndex(i) }
                    .ok_or_else(|| format!("missing page {}", i + 1))?;
                let (w, h) = page_px(&page, 150.0);
                let data = render_page(&page, w, h, jpeg.then_some(0.9))?;
                let ext = if jpeg { "jpg" } else { "png" };
                let dest = crate::util::unique_dest(
                    &dir,
                    &format!("{stem}-p{:03}.{ext}", i + 1),
                );
                std::fs::write(&dest, &data)
                    .map_err(|e| format!("write {}: {e}", dest.display()))?;
                written.push(dest);
            }
            Ok(written)
        })
    }

    /// One page per image — the "select photos → make a PDF" flow.
    pub fn images_to_pdf(paths: &[String], dest: &Path) -> Result<PathBuf, String> {
        autoreleasepool(|_| {
            let out = unsafe { PDFDocument::new() };
            for src in paths {
                let s = NSString::from_str(src);
                let img = NSImage::initWithContentsOfFile(NSImage::alloc(), &s)
                    .ok_or_else(|| format!("cannot read image \"{src}\""))?;
                let page = unsafe { PDFPage::initWithImage(PDFPage::alloc(), &img) }
                    .ok_or_else(|| format!("cannot make a page from \"{src}\""))?;
                let at = unsafe { out.pageCount() };
                unsafe { out.insertPage_atIndex(&page, at) };
            }
            write_doc(&out, dest)
        })
    }
}

/// Non-macOS stub with the same surface so the commands compile everywhere.
#[cfg(not(target_os = "macos"))]
mod imp {
    use std::path::{Path, PathBuf};

    fn unsupported<T>() -> Result<T, String> {
        Err("PDF tools are only available on macOS".into())
    }
    pub fn page_count(_p: &Path) -> Result<usize, String> { unsupported() }
    pub fn merge(_p: &[String], _d: &Path) -> Result<PathBuf, String> { unsupported() }
    pub fn extract(_p: &Path, _i: &[usize], _d: &Path) -> Result<PathBuf, String> { unsupported() }
    pub fn rotate(_p: &Path, _deg: i64, _d: &Path) -> Result<PathBuf, String> { unsupported() }
    pub fn compress(_p: &Path, _dpi: u32, _q: f32, _d: &Path) -> Result<PathBuf, String> { unsupported() }
    pub fn pages_to_images(_p: &Path, _f: &str, _d: &Path) -> Result<Vec<PathBuf>, String> { unsupported() }
    pub fn images_to_pdf(_p: &[String], _d: &Path) -> Result<PathBuf, String> { unsupported() }
}

// ── Commands ────────────────────────────────────────────────

#[tauri::command]
pub async fn pdf_merge(paths: Vec<String>) -> Result<String, String> {
    blocking(move || {
        let first = Path::new(paths.first().ok_or_else(|| "no PDFs selected".to_string())?);
        let dir = first.parent().ok_or_else(|| "no parent dir".to_string())?;
        let dest = unique_dest(dir, "Merged.pdf");
        imp::merge(&paths, &dest).map(|p| p.to_string_lossy().to_string())
    })
    .await
}

#[tauri::command]
pub async fn pdf_extract(path: String, ranges: String) -> Result<String, String> {
    blocking(move || {
        let src = Path::new(&path);
        // Page count needed for validation; the impl re-checks against the doc.
        let idxs = {
            let doc_pages = imp::page_count(src)?;
            parse_ranges(&ranges, doc_pages)?
        };
        let dest = dest_for(src, "pages", "pdf");
        imp::extract(src, &idxs, &dest).map(|p| p.to_string_lossy().to_string())
    })
    .await
}

#[tauri::command]
pub async fn pdf_rotate(path: String, degrees: i64) -> Result<String, String> {
    blocking(move || {
        let src = Path::new(&path);
        let dest = dest_for(src, "rotated", "pdf");
        imp::rotate(src, degrees, &dest).map(|p| p.to_string_lossy().to_string())
    })
    .await
}

#[tauri::command]
pub async fn pdf_compress(path: String, dpi: u32, quality: f32) -> Result<String, String> {
    blocking(move || {
        let src = Path::new(&path);
        let dest = dest_for(src, "compressed", "pdf");
        imp::compress(src, dpi, quality, &dest).map(|p| p.to_string_lossy().to_string())
    })
    .await
}

#[tauri::command]
pub async fn pdf_to_images(path: String, format: String) -> Result<Vec<String>, String> {
    blocking(move || {
        let src = Path::new(&path);
        let dir = src.parent().ok_or_else(|| "no parent dir".to_string())?;
        imp::pages_to_images(src, &format, dir)
            .map(|v| v.iter().map(|p| p.to_string_lossy().to_string()).collect())
    })
    .await
}

#[tauri::command]
pub async fn images_to_pdf(paths: Vec<String>) -> Result<String, String> {
    blocking(move || {
        let first = Path::new(paths.first().ok_or_else(|| "no images selected".to_string())?);
        let dir = first.parent().ok_or_else(|| "no parent dir".to_string())?;
        let dest = unique_dest(dir, "Combined.pdf");
        imp::images_to_pdf(&paths, &dest).map(|p| p.to_string_lossy().to_string())
    })
    .await
}
