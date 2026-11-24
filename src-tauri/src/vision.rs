//! On-device Vision tools — OCR text extraction, searchable-PDF generation
//! and foreground-mask background removal. Everything runs locally via
//! the Vision framework; nothing is uploaded.
//!
//! The "searchable" PDF draws the recognized text into the page's content
//! stream and then paints the rasterized page image over it — the text is
//! invisible to the eye but extractable/selectable (OCRmyPDF-style layer).
//! Since render order can reveal text through semi-transparent edges, this
//! trades pixel-perfect hiding for zero CoreText plumbing — good enough for
//! search & copy.

use crate::pdf::doc_text;
use crate::util::{blocking, unique_dest};
use std::path::{Path, PathBuf};
use tauri::command;

fn stem_of(path: &Path) -> String {
    path.file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "output".into())
}

fn dest_for(source: &Path, suffix: &str, ext: &str) -> PathBuf {
    let dir = source.parent().unwrap_or(source);
    unique_dest(dir, &format!("{} {}.{}", stem_of(source), suffix, ext))
}

// ─── macOS implementation ────────────────────────────────────

#[cfg(target_os = "macos")]
mod imp {
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::AnyObject;
    use objc2::AllocAnyThread;
    use objc2_app_kit::{NSBitmapImageRep, NSFont, NSGraphicsContext, NSStringDrawing};
    use objc2_core_foundation::{CFRetained, CFString, CFURL, CGPoint, CGRect, CGSize};
    use objc2_core_graphics::CGImage;
    use objc2_foundation::{NSArray, NSAttributedStringKey, NSDictionary, NSString, NSURL};
    use objc2_image_io::{CGImageDestination, CGImageSource};
    use objc2_pdf_kit::{PDFDisplayBox, PDFDocument, PDFPage};
    use objc2_vision::{
        VNDetectBarcodesRequest, VNGenerateForegroundInstanceMaskRequest, VNImageRequestHandler,
        VNRecognizeTextRequest, VNRequest, VNRequestTextRecognitionLevel,
    };
    use std::path::{Path, PathBuf};

    use super::dest_for;

    fn url_for(path: &Path) -> Retained<NSURL> {
        NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()))
    }

    /// One recognized text line + its normalized (0-1, bottom-left) box.
    type Line = (String, CGRect);

    /// Run text recognition on a CGImage; returns lines in reading order.
    fn ocr_cgimage(img: &CGImage) -> Result<Vec<Line>, String> {
        unsafe {
            let handler = VNImageRequestHandler::initWithCGImage_options(
                VNImageRequestHandler::alloc(),
                img,
                &NSDictionary::new(),
            );
            let req = VNRecognizeTextRequest::new();
            req.setRecognitionLevel(VNRequestTextRecognitionLevel::Accurate);
            req.setUsesLanguageCorrection(true);
            let base: &VNRequest = &req;
            let reqs = NSArray::from_slice(&[base]);
            handler
                .performRequests_error(&reqs)
                .map_err(|e| format!("OCR failed: {}", e.localizedDescription()))?;
            let obs = req.results().unwrap_or_default();
            let mut lines = Vec::with_capacity(obs.len());
            for o in obs.iter() {
                if let Some(best) = o.topCandidates(1).firstObject() {
                    lines.push((best.string().to_string(), o.boundingBox()));
                }
            }
            Ok(lines)
        }
    }

    fn source_cgimage(path: &Path) -> Result<CFRetained<CGImage>, String> {
        let url = url_for(path);
        let cf: &CFURL = unsafe { &*(&*url as *const NSURL as *const CFURL) };
        let src = unsafe { CGImageSource::with_url(cf, None) }
            .ok_or("cannot read image")?;
        unsafe { src.image_at_index(0, None) }
            .ok_or_else(|| "cannot decode image".to_string())
    }

    /// Recognized lines joined into plain text.
    pub fn ocr_lines_joined(lines: &[Line]) -> String {
        lines.iter().map(|(t, _)| t.as_str()).collect::<Vec<_>>().join("\n")
    }

    /// Decode every QR code / barcode in an image → payload strings.
    pub fn read_barcodes(path: &Path) -> Result<Vec<String>, String> {
        autoreleasepool(|_| unsafe {
            let img = source_cgimage(path)?;
            let handler = VNImageRequestHandler::initWithCGImage_options(
                VNImageRequestHandler::alloc(),
                &img,
                &NSDictionary::new(),
            );
            let req = VNDetectBarcodesRequest::new();
            let base: &VNRequest = &req;
            handler
                .performRequests_error(&NSArray::from_slice(&[base]))
                .map_err(|e| format!("barcode scan failed: {}", e.localizedDescription()))?;
            let mut out: Vec<String> = Vec::new();
            for o in req.results().unwrap_or_default().iter() {
                if let Some(s) = o.payloadStringValue() {
                    let s = s.to_string();
                    if !out.contains(&s) {
                        out.push(s);
                    }
                }
            }
            Ok(out)
        })
    }

    /// OCR an image file → plain text.
    pub fn ocr_image_text(path: &Path) -> Result<String, String> {
        autoreleasepool(|_| {
            let img = source_cgimage(path)?;
            let lines = ocr_cgimage(&img)?;
            Ok(ocr_lines_joined(&lines))
        })
    }

    /// OCR every page of a PDF → `Page N\n---\n<text>` blocks.
    pub fn ocr_pdf_text(path: &Path) -> Result<String, String> {
        autoreleasepool(|_| {
            let url = url_for(path);
            let doc = unsafe { PDFDocument::initWithURL(PDFDocument::alloc(), &url) }
                .ok_or_else(|| format!("cannot open \"{}\"", path.display()))?;
            let mut out = String::new();
            for i in 0..unsafe { doc.pageCount() } {
                let page = unsafe { doc.pageAtIndex(i) }.ok_or("missing page")?;
                let Some((png, _, _)) = render_page(&page, 200.0) else { continue };
                let rep = NSBitmapImageRep::initWithData(
                    NSBitmapImageRep::alloc(),
                    &objc2_foundation::NSData::from_vec(png),
                )
                .ok_or("decode failed")?;
                let cg = rep.CGImage().ok_or("no CGImage")?;
                let lines = ocr_cgimage(&cg)?;
                if !out.is_empty() {
                    out.push_str("\n\n");
                }
                out.push_str(&format!("— Page {} —\n", i + 1));
                out.push_str(&ocr_lines_joined(&lines));
            }
            Ok(out)
        })
    }

    /// Render one PDF page to PNG bytes at `dpi` (72 pt/in).
    fn render_page(page: &PDFPage, dpi: f64) -> Option<(Vec<u8>, f64, f64)> {
        let bounds = unsafe { page.boundsForBox(PDFDisplayBox::MediaBox) };
        let scale = (dpi / 72.0).min(4000.0 / bounds.size.width.max(bounds.size.height).max(1.0));
        let (w, h) = (bounds.size.width * scale, bounds.size.height * scale);
        let img = unsafe {
            page.thumbnailOfSize_forBox(CGSize::new(w, h), PDFDisplayBox::MediaBox)
        };
        let tiff = img.TIFFRepresentation()?;
        let rep = NSBitmapImageRep::initWithData(NSBitmapImageRep::alloc(), &tiff)?;
        let data = unsafe {
            rep.representationUsingType_properties(
                objc2_app_kit::NSBitmapImageFileType::PNG,
                &NSDictionary::new(),
            )
        }?;
        Some((unsafe { data.as_bytes_unchecked() }.to_vec(), w, h))
    }

    /// Rebuild `path` as a PDF where each page = raster image over an
    /// invisible text layer — searchable & selectable, visually identical.
    pub fn searchable_pdf(path: &Path) -> Result<PathBuf, String> {
        autoreleasepool(|_| {
            let url = url_for(path);
            let doc = unsafe { PDFDocument::initWithURL(PDFDocument::alloc(), &url) }
                .ok_or_else(|| format!("cannot open \"{}\"", path.display()))?;
            let n = unsafe { doc.pageCount() };
            if n == 0 {
                return Err("PDF has no pages".into());
            }

            // Render + OCR every page first (Vision is the slow part).
            let mut pages: Vec<(CFRetained<CGImage>, f64, f64, Vec<Line>)> =
                Vec::with_capacity(n);
            for i in 0..n {
                let page = unsafe { doc.pageAtIndex(i) }.ok_or("missing page")?;
                let bounds = unsafe { page.boundsForBox(PDFDisplayBox::MediaBox) };
                let Some((png, _pw, _ph)) = render_page(&page, 150.0) else {
                    return Err(format!("could not render page {}", i + 1));
                };
                let rep = NSBitmapImageRep::initWithData(
                    NSBitmapImageRep::alloc(),
                    &objc2_foundation::NSData::from_vec(png),
                )
                .ok_or("decode failed")?;
                let cg = rep.CGImage().ok_or("no CGImage")?;
                let lines = ocr_cgimage(&cg).unwrap_or_default();
                pages.push((cg.into(), bounds.size.width, bounds.size.height, lines));
            }

            let dest = dest_for(path, "searchable", "pdf");
            let url = url_for(&dest);
            let cf: &CFURL = unsafe { &*(&*url as *const NSURL as *const CFURL) };
            let ctx = unsafe {
                objc2_core_graphics::CGPDFContextCreateWithURL(
                    Some(cf),
                    std::ptr::null(),
                    None,
                )
            }
            .ok_or("cannot create PDF context")?;

            for (cg, w, h, lines) in &pages {
                let rect = CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(*w, *h));
                unsafe { objc2_core_graphics::CGContext::begin_page(Some(&ctx), &rect) };
                // Text layer first — the image painted after it hides it.
                let gc = NSGraphicsContext::graphicsContextWithCGContext_flipped(&ctx, false);
                NSGraphicsContext::setCurrentContext(Some(&gc));
                for (text, b) in lines {
                    let font: Retained<AnyObject> =
                        NSFont::systemFontOfSize((b.size.height * h * 0.95).max(4.0)).into();
                    let attrs: Retained<NSDictionary<NSAttributedStringKey, AnyObject>> =
                        NSDictionary::from_slices(
                            &[unsafe { objc2_app_kit::NSFontAttributeName }],
                            &[&*font],
                        );
                    let s = NSString::from_str(text);
                    unsafe {
                        s.drawAtPoint_withAttributes(
                            CGPoint::new(b.origin.x * w, b.origin.y * h + b.size.height * h * 0.18),
                            Some(&attrs),
                        );
                    }
                }
                objc2_core_graphics::CGContext::draw_image(Some(&ctx), rect, Some(cg));
                objc2_core_graphics::CGContext::end_page(Some(&ctx));
            }
            objc2_core_graphics::CGPDFContextClose(Some(&ctx));
            Ok(dest)
        })
    }

    /// Vision foreground mask → transparent-background PNG.
    pub fn remove_background(path: &Path) -> Result<PathBuf, String> {
        autoreleasepool(|_| {
            let img = source_cgimage(path)?;
            unsafe {
                let handler = VNImageRequestHandler::initWithCGImage_options(
                    VNImageRequestHandler::alloc(),
                    &img,
                    &NSDictionary::new(),
                );
                let req = VNGenerateForegroundInstanceMaskRequest::new();
                let base: &VNRequest = &req;
                let reqs = NSArray::from_slice(&[base]);
                handler
                    .performRequests_error(&reqs)
                    .map_err(|e| format!("mask request failed: {}", e.localizedDescription()))?;
                let obs = req
                    .results()
                    .and_then(|r| r.firstObject())
                    .ok_or("no foreground subjects found")?;
                let all = obs.allInstances();
                let buf = obs
                    .generateMaskedImageOfInstances_fromRequestHandler_croppedToInstancesExtent_error(
                        &all, &handler, false,
                    )
                    .map_err(|e| format!("mask render failed: {}", e.localizedDescription()))?;
                let buf: &objc2_core_video::CVPixelBuffer = buf.as_ref();
                let ci = objc2_core_image::CIImage::imageWithCVPixelBuffer(buf);
                let cictx = objc2_core_image::CIContext::init(objc2_core_image::CIContext::alloc());
                let cg = cictx
                    .createCGImage_fromRect(&ci, ci.extent())
                    .ok_or("could not render masked image")?;

                let dest = dest_for(path, "nobg", "png");
                let url = url_for(&dest);
                let cf: &CFURL = &*(&*url as *const NSURL as *const CFURL);
                let dst = CGImageDestination::with_url(
                    cf,
                    &CFString::from_static_str("public.png"),
                    1,
                    None,
                )
                .ok_or("cannot create destination")?;
                dst.add_image(&cg, None);
                if dst.finalize() {
                    Ok(dest)
                } else {
                    Err("write failed".into())
                }
            }
        })
    }

}

// ─── non-macOS stubs ─────────────────────────────────────────

#[cfg(not(target_os = "macos"))]
mod imp {
    pub fn read_barcodes(_: &std::path::Path) -> Result<Vec<String>, String> {
        Err("barcode reading needs macOS".into())
    }
    use std::path::{Path, PathBuf};
    pub fn ocr_image_text(_: &Path) -> Result<String, String> {
        Err("OCR is macOS-only".into())
    }
    pub fn ocr_pdf_text(_: &Path) -> Result<String, String> {
        Err("OCR is macOS-only".into())
    }
    pub fn searchable_pdf(_: &Path) -> Result<PathBuf, String> {
        Err("OCR is macOS-only".into())
    }
    pub fn remove_background(_: &Path) -> Result<PathBuf, String> {
        Err("background removal is macOS-only".into())
    }
}

// ─── commands ────────────────────────────────────────────────

/// Extract visible text from an image or (rasterized) PDF via Vision OCR.
/// For PDFs already containing a text layer, returns that text directly.
#[command]
pub async fn ocr_extract(path: String) -> Result<String, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err("not a file".into());
    }
    blocking(move || {
        let ext = p
            .extension()
            .map(|e| e.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if ext == "pdf" {
            // A text layer beats OCR — fall back to Vision only when empty.
            let existing = doc_text(&p).unwrap_or_default();
            if existing.trim().len() > 40 {
                return Ok(existing);
            }
            imp::ocr_pdf_text(&p)
        } else {
            imp::ocr_image_text(&p)
        }
    })
    .await
}

/// Create a searchable copy of a scanned/image-only PDF.
#[command]
pub async fn ocr_searchable_pdf(path: String) -> Result<String, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err("not a file".into());
    }
    blocking(move || imp::searchable_pdf(&p).map(|d| d.display().to_string())).await
}

/// Remove the background from an image (Vision foreground mask → PNG).
#[command]
pub async fn image_remove_background(path: String) -> Result<String, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err("not a file".into());
    }
    blocking(move || imp::remove_background(&p).map(|d| d.display().to_string())).await
}

/// Read QR codes and barcodes in an image (Vision, on-device).
#[command]
pub async fn qr_read(path: String) -> Result<Vec<String>, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err("not a file".into());
    }
    blocking(move || imp::read_barcodes(&p)).await
}

#[cfg(all(test, target_os = "macos"))]
mod qr_tests {
    #[test]
    fn reads_back_a_generated_qr() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("q.png");
        let png = crate::images::qr_png_for_tests("hello from files");
        std::fs::write(&p, png).unwrap();
        assert_eq!(super::imp::read_barcodes(&p).unwrap(), vec!["hello from files".to_string()]);
    }
}
