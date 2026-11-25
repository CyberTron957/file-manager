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
        NSBitmapImageFileType, NSBitmapImageRep, NSColor, NSGraphicsContext, NSImage,
        NSImageCompressionFactor, NSRectFill,
    };
    use objc2_foundation::{
        NSDictionary, NSNumber, NSPoint, NSRect, NSSize, NSString, NSStringCompareOptions, NSURL,
    };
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
    pub fn pages_to_images(path: &Path, format: &str, dest_for: &Path, dpi: f64, quality: f64, only: Option<&[usize]>) -> Result<Vec<PathBuf>, String> {
        autoreleasepool(|_| {
            let doc = open_doc(path)?;
            let jpeg = matches!(format, "jpeg" | "jpg");
            let mut written = Vec::new();
            let dir = dest_for.to_path_buf();
            let stem = crate::pdf::stem_of(path);
            for i in 0..unsafe { doc.pageCount() } {
                if let Some(list) = only {
                    if !list.contains(&i) {
                        continue;
                    }
                }
                let page = unsafe { doc.pageAtIndex(i) }
                    .ok_or_else(|| format!("missing page {}", i + 1))?;
                let (w, h) = page_px(&page, dpi);
                let data = render_page(&page, w, h, jpeg.then_some(quality))?;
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

    /// Rebuild a document from an explicit page order (1-based, duplicates
    /// allowed = duplicate pages, omitted = deleted) plus per-page rotations
    /// keyed by the page's position in the NEW document and optional pages
    /// spliced in from another PDF at `insert.1` (0-based position).
    pub fn organize(
        path: &Path,
        order: &[usize],
        rotations: &[(usize, i64)],
        insert: Option<(&Path, usize, &[usize])>,
        dest: &Path,
    ) -> Result<PathBuf, String> {
        autoreleasepool(|_| {
            let doc = open_doc(path)?;
            let count = unsafe { doc.pageCount() };
            for &p in order {
                if p == 0 || p > count {
                    return Err(format!(
                        "page {p} doesn't exist — the document has {count} pages"
                    ));
                }
            }
            let out = unsafe { PDFDocument::new() };
            // Materialize the source pages once so repeated order entries
            // share them — PDFKit copies on insert anyway.
            for (slot, &p) in order.iter().enumerate() {
                if let Some((other_path, at, other_pages)) = insert {
                    if slot == at {
                        let other = open_doc(other_path)?;
                        let oc = unsafe { other.pageCount() };
                        for &op in other_pages {
                            if op >= oc {
                                return Err(format!(
                                    "inserted PDF has {oc} pages, page {} is out of range",
                                    op + 1
                                ));
                            }
                            let pg = unsafe { other.pageAtIndex(op) }
                                .ok_or("missing inserted page")?;
                            let idx = unsafe { out.pageCount() };
                            unsafe { out.insertPage_atIndex(&pg, idx) };
                        }
                    }
                }
                let page = unsafe { doc.pageAtIndex(p - 1) }
                    .ok_or_else(|| format!("missing page {p}"))?;
                let idx = unsafe { out.pageCount() };
                unsafe { out.insertPage_atIndex(&page, idx) };
            }
            // Insertion at the very end (at == order.len()).
            if let Some((other_path, at, other_pages)) = insert {
                if at >= order.len() {
                    let other = open_doc(other_path)?;
                    for &op in other_pages {
                        let pg = unsafe { other.pageAtIndex(op) }
                            .ok_or_else(|| format!("missing inserted page {}", op + 1))?;
                        let idx = unsafe { out.pageCount() };
                        unsafe { out.insertPage_atIndex(&pg, idx) };
                    }
                }
            }
            if unsafe { out.pageCount() } == 0 {
                return Err("organization would produce an empty PDF".into());
            }
            for &(pos, deg) in rotations {
                if let Some(page) = unsafe { out.pageAtIndex(pos) } {
                    let cur = unsafe { page.rotation() };
                    unsafe { page.setRotation((cur + deg as isize).rem_euclid(360)) };
                }
            }
            write_doc(&out, dest)
        })
    }

    /// Extract the document's text (PDFKit string) for compare/copy/ocr-free
    /// searchable PDFs.
    pub fn text_of(path: &Path) -> Result<String, String> {
        autoreleasepool(|_| {
            let doc = open_doc(path)?;
            Ok(unsafe { doc.string() }
                .map(|s| s.to_string())
                .unwrap_or_default())
        })
    }

    /// Text of the first `max` pages only: quick, for a glance at a long PDF.
    pub fn text_of_pages(path: &Path, max: usize) -> Result<String, String> {
        autoreleasepool(|_| {
            let doc = open_doc(path)?;
            let n = unsafe { doc.pageCount() }.min(max);
            let mut out = String::new();
            for i in 0..n {
                if let Some(text) = unsafe { doc.pageAtIndex(i) }.and_then(|p| unsafe { p.string() }) {
                    out.push_str(&text.to_string());
                    out.push('\n');
                }
            }
            Ok(out)
        })
    }

    /// Permanently redact: every page that contains a match is rasterized
    /// and the match rectangles are painted solid black *into the pixels* —
    /// the underlying text is gone for real, not hidden under an annotation.
    /// Returns the output path and how many rectangles were burned in.
    pub fn redact(path: &Path, terms: &[String], dest: &Path) -> Result<(PathBuf, usize), String> {
        autoreleasepool(|_| {
            let doc = open_doc(path)?;
            let n = unsafe { doc.pageCount() };

            // Page index → rects in PDF points (origin bottom-left).
            let mut hits: std::collections::HashMap<usize, Vec<NSRect>> = Default::default();
            for term in terms.iter().filter(|t| !t.trim().is_empty()) {
                let t = NSString::from_str(term.trim());
                let sels = unsafe {
                    doc.findString_withOptions(
                        &t,
                        NSStringCompareOptions::CaseInsensitiveSearch,
                    )
                };
                for sel in sels.iter() {
                    // Per-line selections give tighter boxes than the whole
                    // multi-line match.
                    for line in unsafe { sel.selectionsByLine() }.iter() {
                        for page in unsafe { line.pages() }.iter() {
                            let idx = unsafe { doc.indexForPage(&page) } as usize;
                            let r = unsafe { line.boundsForPage(&page) };
                            if r.size.width > 0.0 && r.size.height > 0.0 {
                                hits.entry(idx).or_default().push(r);
                            }
                        }
                    }
                }
            }
            if hits.is_empty() {
                return Err("no matches found — nothing to redact".into());
            }

            let out = unsafe { PDFDocument::new() };
            let scale = 150.0f64 / 72.0; // render at 150dpi-equivalent
            for i in 0..n {
                let page = unsafe { doc.pageAtIndex(i) }
                    .ok_or_else(|| format!("missing page {}", i + 1))?;
                let rects = match hits.get(&(i as usize)) {
                    Some(r) => r.clone(),
                    None => {
                        let idx = unsafe { out.pageCount() };
                        unsafe { out.insertPage_atIndex(&page, idx) };
                        continue;
                    }
                };

                // Rasterize the page, then burn black rectangles over hits.
                let bounds = unsafe { page.boundsForBox(PDFDisplayBox::MediaBox) };
                let w = (bounds.size.width * scale).ceil().max(1.0) as usize;
                let h = (bounds.size.height * scale).ceil().max(1.0) as usize;
                let rep = unsafe {
                    NSBitmapImageRep::initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel(
                        NSBitmapImageRep::alloc(),
                        std::ptr::null_mut(),
                        w as isize,
                        h as isize,
                        8,
                        4,
                        true,
                        false,
                        &NSString::from_str("NSCalibratedRGBColorSpace"),
                        0,
                        0,
                    )
                }
                .ok_or("could not allocate redaction bitmap")?;

                let ctx = NSGraphicsContext::graphicsContextWithBitmapImageRep(&rep)
                    .ok_or("no graphics context")?;
                NSGraphicsContext::setCurrentContext(Some(&ctx));
                unsafe {
                    ctx.saveGraphicsState();
                    NSColor::whiteColor().setFill();
                    NSRectFill(NSRect::new(
                        NSPoint::new(0.0, 0.0),
                        NSSize::new(w as f64, h as f64),
                    ));
                    // Draw the rendered page — thumbnailOfSize gives pixels.
                    let img = page.thumbnailOfSize_forBox(
                        NSSize::new(w as f64, h as f64),
                        PDFDisplayBox::MediaBox,
                    );
                    img.drawInRect(NSRect::new(
                        NSPoint::new(0.0, 0.0),
                        NSSize::new(w as f64, h as f64),
                    ));
                    NSColor::blackColor().setFill();
                    for r in &rects {
                        // A bitmap graphics context is unflipped (origin
                        // bottom-left), the same as PDF space; only the
                        // media box offset and the scale differ.
                        let x = (r.origin.x - bounds.origin.x) * scale;
                        let y = (r.origin.y - bounds.origin.y) * scale;
                        let rw = r.size.width * scale;
                        let rh = r.size.height * scale;
                        // Pad a little so glyph edges can't peek out.
                        let pad = 2.0;
                        NSRectFill(NSRect::new(
                            NSPoint::new(x - pad, y - pad),
                            NSSize::new(rw + 2.0 * pad, rh + 2.0 * pad),
                        ));
                    }
                    ctx.restoreGraphicsState();
                }

                let tiff = rep
                    .TIFFRepresentation()
                    .ok_or("could not encode redacted page")?;
                let img = NSImage::initWithData(NSImage::alloc(), &tiff)
                    .ok_or("redacted page image failed")?;
                // The page takes the image's size in points: keep the
                // original page size, not one point per pixel.
                img.setSize(bounds.size);
                let rpage = unsafe { PDFPage::initWithImage(PDFPage::alloc(), &img) }
                    .ok_or("could not rebuild redacted page")?;
                let idx = unsafe { out.pageCount() };
                unsafe { out.insertPage_atIndex(&rpage, idx) };
            }
            let count = hits.values().map(|v| v.len()).sum();
            write_doc(&out, dest).map(|p| (p, count))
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

    /// Build a new PDF from (path, 0-based page, extra rotation) items —
    /// pages may come from several documents, repeat, or be rotated
    /// independently (each page is copied before it's inserted).
    #[cfg(test)]
    pub fn rotations(path: &Path) -> Result<Vec<isize>, String> {
        autoreleasepool(|_| {
            let doc = open_doc(path)?;
            Ok((0..unsafe { doc.pageCount() })
                .filter_map(|i| unsafe { doc.pageAtIndex(i) })
                .map(|p| unsafe { p.rotation() })
                .collect())
        })
    }

    pub fn compose(items: &[(String, usize, i64)], dest: &Path) -> Result<PathBuf, String> {
        autoreleasepool(|_| {
            let mut docs: std::collections::HashMap<&str, Retained<PDFDocument>> = Default::default();
            let out = unsafe { PDFDocument::new() };
            for (path, page, rot) in items {
                if !docs.contains_key(path.as_str()) {
                    docs.insert(path.as_str(), open_doc(Path::new(path))?);
                }
                let doc = &docs[path.as_str()];
                let count = unsafe { doc.pageCount() };
                let pg = unsafe { doc.pageAtIndex(*page) }.ok_or_else(|| {
                    format!("page {} doesn't exist — \"{}\" has {count} pages", page + 1,
                        Path::new(path).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default())
                })?;
                let copy: Retained<PDFPage> = objc2_foundation::NSCopying::copy(&*pg);
                let cur = unsafe { copy.rotation() };
                unsafe { copy.setRotation((cur + *rot as isize).rem_euclid(360)) };
                let idx = unsafe { out.pageCount() };
                unsafe { out.insertPage_atIndex(&copy, idx) };
            }
            if unsafe { out.pageCount() } == 0 {
                return Err("there are no pages to save".into());
            }
            write_doc(&out, dest)
        })
    }

    #[cfg(test)]
    mod redact_tests {
        use super::*;

        /// A real text PDF (selectable words) made by the system's printing
        /// filter, so redaction is tested against an actual text layer.
        fn text_pdf(dir: &Path) -> Option<PathBuf> {
            let txt = dir.join("letter.txt");
            std::fs::write(&txt, "Codename Falcon\n\nNothing secret on this line.\n").unwrap();
            let out = std::process::Command::new("/usr/sbin/cupsfilter").arg(&txt).output().ok()?;
            if !out.status.success() || out.stdout.len() < 100 {
                return None;
            }
            let pdf = dir.join("letter.pdf");
            std::fs::write(&pdf, &out.stdout).unwrap();
            Some(pdf)
        }

        #[test]
        fn redaction_covers_the_word_and_keeps_the_page_size() {
            let dir = tempfile::tempdir().unwrap();
            let Some(src) = text_pdf(dir.path()) else { return };
            autoreleasepool(|_| {
                let doc = open_doc(&src).unwrap();
                let page = unsafe { doc.pageAtIndex(0) }.unwrap();
                let bounds = unsafe { page.boundsForBox(PDFDisplayBox::MediaBox) };
                let sel = unsafe { doc.findString_withOptions(&NSString::from_str("Falcon"), NSStringCompareOptions::CaseInsensitiveSearch) };
                let first = sel.iter().next().expect("the fixture has the word");
                let r = unsafe { first.boundsForPage(&page) };

                let dest = dir.path().join("out.pdf");
                let (out, n) = redact(&src, &["Falcon".into()], &dest).unwrap();
                assert!(n >= 1);
                let red = open_doc(&out).unwrap();
                let rp = unsafe { red.pageAtIndex(0) }.unwrap();
                let rb = unsafe { rp.boundsForBox(PDFDisplayBox::MediaBox) };
                // Same page size in points (it used to come out ~2× bigger).
                assert!((rb.size.width - bounds.size.width).abs() < 1.0, "{:?} vs {:?}", rb.size, bounds.size);
                assert!((rb.size.height - bounds.size.height).abs() < 1.0);
                // The word is gone from the text layer.
                assert!(!text_of(&out).unwrap_or_default().contains("Falcon"));

                // And the pixels where the word was are black. Render at one
                // pixel per point; image rows run top to bottom.
                let png = render_page(&rp, rb.size.width, rb.size.height, None).unwrap();
                let img = image::load_from_memory(&png).unwrap().to_rgba8();
                let sx = img.width() as f64 / rb.size.width;
                let sy = img.height() as f64 / rb.size.height;
                let cx = ((r.origin.x - bounds.origin.x + r.size.width / 2.0) * sx) as u32;
                let cy = ((bounds.size.height - (r.origin.y - bounds.origin.y + r.size.height / 2.0)) * sy) as u32;
                let px = img.get_pixel(cx.min(img.width() - 1), cy.min(img.height() - 1));
                assert!(px[0] < 60 && px[1] < 60 && px[2] < 60, "expected black over the word, got {px:?} at {cx},{cy}");
            });
        }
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
    pub fn pages_to_images(_p: &Path, _f: &str, _d: &Path, _dpi: f64, _q: f64, _o: Option<&[usize]>) -> Result<Vec<PathBuf>, String> { unsupported() }
    pub fn images_to_pdf(_p: &[String], _d: &Path) -> Result<PathBuf, String> { unsupported() }
    pub fn organize(_p: &Path, _o: &[usize], _r: &[(usize, i64)], _i: Option<(&Path, usize, &[usize])>, _d: &Path) -> Result<PathBuf, String> { unsupported() }
    pub fn compose(_i: &[(String, usize, i64)], _d: &Path) -> Result<PathBuf, String> { unsupported() }
    pub fn text_of(_p: &Path) -> Result<String, String> { unsupported() }
    pub fn text_of_pages(_p: &Path, _m: usize) -> Result<String, String> { unsupported() }
    pub fn redact(_p: &Path, _t: &[String], _d: &Path) -> Result<(PathBuf, usize), String> { unsupported() }
}

/// Regexes for auto-detect mode — things users actually want to redact.
/// Kept conservative to avoid false-positive-heavy hits.
fn auto_terms(text: &str) -> Vec<String> {
    let patterns = [
        // emails
        r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}",
        // SSN-ish 123-45-6789
        r"\b\d{3}-\d{2}-\d{4}\b",
        // credit-card-ish 4×4 groups
        r"\b(?:\d{4}[- ]?){3}\d{4}\b",
        // US phone shapes
        // (the country code and "(" sit before the word boundary, so they
        // must be matched outside it or "+1 (" is left unredacted)
        r"(?:\+\d{1,3}[-. ]?)?\(?\b\d{3}\)?[-. ]?\d{3}[-. ]\d{4}\b",
        // AWS-style access key
        r"\bAKIA[0-9A-Z]{16}\b",
    ];
    let mut found = Vec::new();
    for pat in patterns {
        if let Ok(re) = regex::Regex::new(pat) {
            for m in re.find_iter(text) {
                let s = m.as_str().to_string();
                if !found.contains(&s) {
                    found.push(s);
                }
            }
        }
    }
    found
}

/// Plain-text extraction for `docs.rs` (PDF text layer).
pub fn doc_text(path: &Path) -> Result<String, String> {
    imp::text_of(path)
}

/// Text of a PDF's first `max_pages` pages.
pub fn doc_text_pages(path: &Path, max_pages: usize) -> Result<String, String> {
    imp::text_of_pages(path, max_pages)
}

pub(crate) fn parse_ranges_pub(spec: &str, pages: usize) -> Result<Vec<usize>, String> {
    parse_ranges(spec, pages)
}
pub(crate) fn compose_pub(items: &[(String, usize, i64)], dest: &Path) -> Result<PathBuf, String> {
    imp::compose(items, dest)
}
#[cfg(all(test, target_os = "macos"))]
pub(crate) fn page_rotations(path: &Path) -> Result<Vec<isize>, String> {
    imp::rotations(path)
}
pub(crate) fn page_count_pub(path: &Path) -> Result<usize, String> {
    imp::page_count(path)
}
pub(crate) fn extract_pub(path: &Path, idxs: &[usize], dest: &Path) -> Result<PathBuf, String> {
    imp::extract(path, idxs, dest)
}
#[allow(dead_code)]
pub(crate) fn images_to_pdf_pub(paths: &[String], dest: &Path) -> Result<PathBuf, String> {
    imp::images_to_pdf(paths, dest)
}

/// Single image → one-page PDF, for `docs.rs` conversion routing.
pub fn images_to_pdf_sync(path: &Path, dest: &Path) -> Result<PathBuf, String> {
    imp::images_to_pdf(&[path.to_string_lossy().to_string()], dest)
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

#[derive(serde::Serialize)]
pub struct CompressResult {
    pub path: String,
    pub before: u64,
    pub after: u64,
    pub settings: String,
}

/// Preset ladder for target-size mode — coarse to fine. We rasterize at a
/// few (dpi, quality) points and keep the first that fits; otherwise the
/// smallest attempt wins.
const TARGET_LADDER: &[(u32, f32)] = &[
    (150, 0.6),
    (120, 0.55),
    (100, 0.5),
    (90, 0.4),
    (72, 0.35),
    (60, 0.3),
];

#[tauri::command]
pub async fn pdf_compress(
    path: String,
    dpi: u32,
    quality: f32,
    target_kb: Option<u32>,
) -> Result<CompressResult, String> {
    blocking(move || {
        let src = Path::new(&path);
        let before = std::fs::metadata(src).map(|m| m.len()).unwrap_or(0);
        let target = target_kb.map(|k| k as u64 * 1024);

        let candidates: Vec<(u32, f32)> = match target {
            Some(_) => TARGET_LADDER.to_vec(),
            None => vec![(dpi, quality)],
        };

        let mut smallest: Option<(PathBuf, u64, String)> = None;
        let mut last_err = String::new();
        for (d, q) in candidates {
            let dest = dest_for(src, "compressed", "pdf");
            match imp::compress(src, d, q, &dest) {
                Ok(p) => {
                    let size = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
                    let label = format!("{d} dpi · {:.0}% jpeg", q * 100.0);
                    let fits = target.map(|t| size <= t).unwrap_or(false);
                    let keep = match &smallest {
                        Some((_, s, _)) => size < *s,
                        None => true,
                    };
                    if !fits && !keep {
                        // Can't beat the current best — drop this attempt.
                        let _ = std::fs::remove_file(&p);
                        continue;
                    }
                    if fits {
                        if let Some((old, _, _)) = &smallest {
                            let _ = std::fs::remove_file(old);
                        }
                        return Ok(CompressResult {
                            path: p.to_string_lossy().to_string(),
                            before,
                            after: size,
                            settings: label,
                        });
                    }
                    if let Some((old, _, _)) = smallest.replace((p, size, label)) {
                        let _ = std::fs::remove_file(old);
                    }
                }
                Err(e) => last_err = e,
            }
        }

        match smallest {
            // Fixed settings that made the file bigger (typical for text or
            // vector PDFs, which rasterizing only bloats): don't leave a
            // worse copy behind. An empty path tells the UI nothing was kept.
            Some((p, size, label)) if target.is_none() && size >= before => {
                let _ = std::fs::remove_file(&p);
                Ok(CompressResult { path: String::new(), before, after: size, settings: label })
            }
            Some((p, size, label)) => Ok(CompressResult {
                path: p.to_string_lossy().to_string(),
                before,
                after: size,
                settings: if target.is_some() {
                    format!("{label} — target not reachable")
                } else {
                    label
                },
            }),
            None => Err(if last_err.is_empty() {
                "compression produced no output".into()
            } else {
                last_err
            }),
        }
    })
    .await
}

/// Reorder/delete/duplicate/rotate pages and splice in pages from another
/// PDF. `order` lists 1-based pages of the source in their new sequence —
/// omissions delete, repeats duplicate. `rotations` are (new_index0, deg).
#[tauri::command]
pub async fn pdf_organize(
    path: String,
    order: Vec<usize>,
    rotations: Vec<(usize, i64)>,
    insert_path: Option<String>,
    insert_at: Option<usize>,
    insert_ranges: Option<String>,
) -> Result<String, String> {
    blocking(move || {
        let src = Path::new(&path);
        let dest = dest_for(src, "organized", "pdf");
        let insert = match (insert_path, insert_at, insert_ranges) {
            (Some(p), at, ranges) => {
                let other = PathBuf::from(&p);
                let oc = imp::page_count(&other)?;
                let idxs = match ranges {
                    Some(r) if !r.trim().is_empty() => parse_ranges(&r, oc)?,
                    _ => (0..oc).collect(),
                };
                Some((other, at.unwrap_or(order.len()), idxs))
            }
            _ => None,
        };
        let insert_ref = insert
            .as_ref()
            .map(|(p, at, idxs)| (p.as_path(), *at, idxs.as_slice()));
        imp::organize(src, &order, &rotations, insert_ref, &dest)
            .map(|p| p.to_string_lossy().to_string())
    })
    .await
}

#[derive(serde::Deserialize)]
pub struct ComposePage {
    pub path: String,
    /// 0-based page index in `path`.
    pub page: usize,
    /// Extra clockwise rotation, multiple of 90.
    #[serde(default)]
    pub rotate: i64,
}

/// Save a new PDF built from pages in any order, rotation and source file
/// (the visual page organizer). Written next to `base` as "<stem> <suffix>.pdf".
#[tauri::command]
pub async fn pdf_compose(pages: Vec<ComposePage>, base: String, suffix: Option<String>) -> Result<String, String> {
    blocking(move || {
        if pages.iter().any(|p| p.rotate % 90 != 0) {
            return Err("rotation must be a multiple of 90°".into());
        }
        let dest = dest_for(Path::new(&base), suffix.as_deref().unwrap_or("edited"), "pdf");
        let items: Vec<(String, usize, i64)> = pages.into_iter().map(|p| (p.path, p.page, p.rotate)).collect();
        imp::compose(&items, &dest).map(|p| p.to_string_lossy().to_string())
    })
    .await
}

#[tauri::command]
pub async fn pdf_text(path: String) -> Result<String, String> {
    blocking(move || imp::text_of(Path::new(&path))).await
}

#[tauri::command]
pub async fn pdf_page_count(path: String) -> Result<usize, String> {
    blocking(move || imp::page_count(Path::new(&path))).await
}

/// Detect sensitive-looking strings the user may want to redact.
#[tauri::command]
pub async fn pdf_detect_sensitive(path: String) -> Result<Vec<String>, String> {
    blocking(move || {
        let text = imp::text_of(Path::new(&path))?;
        Ok(auto_terms(&text))
    })
    .await
}

/// Permanently redact terms (plus auto-detected PII when `auto` is set).
/// Returns (output path, burned rect count).
#[tauri::command]
pub async fn pdf_redact(
    path: String,
    terms: Vec<String>,
    auto: bool,
) -> Result<(String, usize), String> {
    blocking(move || {
        let src = Path::new(&path);
        let mut all = terms;
        if auto {
            let text = imp::text_of(src)?;
            all.extend(auto_terms(&text));
        }
        if all.is_empty() {
            return Err("nothing to redact — enter terms or enable auto-detect".into());
        }
        let dest = dest_for(src, "redacted", "pdf");
        imp::redact(src, &all, &dest)
            .map(|(p, n)| (p.to_string_lossy().to_string(), n))
    })
    .await
}

#[tauri::command]
pub async fn pdf_to_images(
    path: String,
    format: String,
    dpi: Option<f64>,
    quality: Option<f64>,
    pages: Option<String>,
) -> Result<Vec<String>, String> {
    blocking(move || {
        let src = Path::new(&path);
        let dir = src.parent().ok_or_else(|| "no parent dir".to_string())?;
        let only = match pages.as_deref().map(str::trim) {
            Some(spec) if !spec.is_empty() => Some(parse_ranges(spec, imp::page_count(src)?)?),
            _ => None,
        };
        imp::pages_to_images(
            src,
            &format,
            dir,
            dpi.unwrap_or(150.0).clamp(36.0, 600.0),
            quality.unwrap_or(0.9).clamp(0.1, 1.0),
            only.as_deref(),
        )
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

#[cfg(test)]
mod auto_terms_tests {
    use super::auto_terms;

    #[test]
    fn phone_numbers_include_the_country_code_and_bracket() {
        let found = auto_terms("Call +1 (415) 555-0134 or 415-555-0199.");
        assert!(found.contains(&"+1 (415) 555-0134".to_string()), "{found:?}");
        assert!(found.contains(&"415-555-0199".to_string()), "{found:?}");
    }
}
