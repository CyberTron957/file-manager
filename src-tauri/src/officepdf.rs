//! Slides, spreadsheets and iWork files to PDF with only what macOS ships.
//!
//! Quick Look's own generators (the ones Finder's Space bar uses) write a
//! preview. For Keynote, Pages and Numbers files it is the pages themselves,
//! as PDFs, which are joined in order. For Office files it is HTML.
//! A slide deck's HTML lays every slide out at its real size, so WebKit draws
//! each slide as one PDF page. A spreadsheet's HTML is one wide table, which
//! WebKit draws in landscape pages at full size, broken between rows and
//! columns, down then across — the way Excel prints a sheet. No LibreOffice
//! needed.

use std::path::{Path, PathBuf};

/// Slide width, height and count from a Quick Look slide preview, if it is one.
pub(crate) fn slide_layout(html: &str) -> Option<(f64, f64, usize)> {
    let at = html.find("div.slide, div.loading-slide {")?;
    let end = at + html[at..].find('}')?;
    let rule = &html[at..end];
    let num = |key: &str| -> Option<f64> {
        let i = rule.find(key)? + key.len();
        let digits: String = rule[i..].trim_start().chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
        digits.parse().ok()
    };
    let (w, h) = (num("width:")?, num("height:")?);
    let n = html.matches("<div class=\"slide\"").count();
    (w > 0.0 && h > 0.0 && n > 0).then_some((w, h, n))
}

/// The slide preview laid out one slide under the next, edge to edge, without
/// the grey background and shadows it has on screen.
pub(crate) fn print_html(html: &str) -> String {
    const CSS: &str = "<style>html,body{margin:0!important;padding:0!important;background:#fff!important}\
        div.slide{margin:0!important;-webkit-box-shadow:none!important;box-shadow:none!important}\
        div.loading-slide{display:none!important}</style>";
    match html.find("</head>") {
        Some(i) => format!("{}{CSS}{}", &html[..i], &html[i..]),
        None => format!("{CSS}{html}"),
    }
}

/// Most of a landscape A4 or Letter page, in points (one CSS pixel each).
const SHEET_PAGE: (f64, f64) = (800.0, 560.0);

/// The PDF files a preview shows as its pages (`<img src="Attachment2.pdf">`),
/// in order: how Quick Look presents iWork documents.
pub(crate) fn pdf_pages(html: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for part in html.split("src=\"").skip(1) {
        let Some(end) = part.find('"') else { continue };
        let src = &part[..end];
        if src.to_ascii_lowercase().ends_with(".pdf") && !src.contains('/') && !out.iter().any(|s| s == src) {
            out.push(src.to_string());
        }
    }
    out
}

/// A preview folder's own `AttachmentN.pdf` files, by N.
fn attached_pdfs(dir: &Path) -> Vec<PathBuf> {
    let mut found: Vec<(u32, PathBuf)> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let n = name.strip_prefix("Attachment")?.strip_suffix(".pdf")?.parse().ok()?;
            Some((n, e.path()))
        })
        .collect();
    found.sort();
    found.into_iter().map(|(_, p)| p).collect()
}

/// Where to cut a `len`-long run with break points at `edges` into pieces no
/// longer than `max`: at the last edge that fits, or at `max` itself when even
/// one row or column is longer than a page. Returns each piece's (start, end).
pub(crate) fn cuts(len: f64, edges: &[f64], max: f64) -> Vec<(f64, f64)> {
    let mut out = Vec::new();
    let mut start = 0.0;
    while start < len - 0.5 {
        let limit = (start + max).min(len);
        let end = edges
            .iter()
            .copied()
            .filter(|&e| e > start + 0.5 && e <= limit + 0.5)
            .fold(None, |best: Option<f64>, e| Some(best.map_or(e, |b| b.max(e))))
            .unwrap_or(limit)
            .min(len);
        out.push((start, end));
        start = end;
    }
    out
}

/// Page rectangles (x, y, w, h) for a `w`×`h` sheet: column bands across,
/// each cut into pages down, filled down then across.
pub(crate) fn sheet_pages(w: f64, h: f64, cols: &[f64], rows: &[f64]) -> Vec<(f64, f64, f64, f64)> {
    let mut out = Vec::new();
    for (x0, x1) in cuts(w, cols, SHEET_PAGE.0) {
        for (y0, y1) in cuts(h, rows, SHEET_PAGE.1) {
            out.push((x0, y0, x1 - x0, y1 - y0));
        }
    }
    out
}

/// Page rectangles for a `w`-wide document: portrait pages as wide as it,
/// cut between blocks (paragraphs, list items, pictures).
pub(crate) fn document_pages(w: f64, h: f64, blocks: &[f64]) -> Vec<(f64, f64, f64, f64)> {
    cuts(h, blocks, w * 1.414).into_iter().map(|(y0, y1)| (0.0, y0, w, y1 - y0)).collect()
}

/// What the measuring script reports about a laid-out page.
#[derive(serde::Deserialize, Debug)]
pub(crate) struct Layout {
    w: f64,
    h: f64,
    /// Whether it has tables (a spreadsheet) rather than running text.
    #[serde(default)]
    tables: bool,
    #[serde(default)]
    cols: Vec<f64>,
    #[serde(default)]
    rows: Vec<f64>,
}

/// The page's size, and where it may be cut: the right edge of each column
/// and bottom of each row of its tables, or else the bottom of each block.
const MEASURE: &str = r#"(() => {
  const d = document.documentElement, cols = new Set(), rows = new Set();
  const tables = document.querySelectorAll('table');
  for (const t of tables) {
    for (const r of t.rows) {
      rows.add(Math.round(r.getBoundingClientRect().bottom + scrollY));
      for (const c of r.cells) cols.add(Math.round(c.getBoundingClientRect().right + scrollX));
    }
  }
  if (!tables.length) {
    for (const el of document.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6, img, pre, blockquote, hr, div:not(:has(*))'))
      rows.add(Math.round(el.getBoundingClientRect().bottom + scrollY));
  }
  return JSON.stringify({ w: Math.max(d.scrollWidth, document.body.scrollWidth), h: Math.max(d.scrollHeight, document.body.scrollHeight),
    tables: tables.length > 0, cols: [...cols].sort((a, b) => a - b), rows: [...rows].sort((a, b) => a - b) });
})()"#;

/// Convert `path` to a PDF at `dest` through Quick Look. Must not be called
/// on the main thread: the drawing happens there.
#[cfg(target_os = "macos")]
pub fn to_pdf(path: &Path, dest: &Path) -> Result<PathBuf, String> {
    let root = std::env::temp_dir().join(format!("fm-office-pdf-{}", std::process::id()));
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let preview = crate::commands::preview::quicklook_preview_sync(path, &root)?
        .ok_or_else(|| "macOS has no preview for this file".to_string())?;
    let file = PathBuf::from(&preview.file);
    match preview.kind.as_str() {
        "pdf" => {
            std::fs::copy(&file, dest).map_err(|e| e.to_string())?;
            Ok(dest.to_path_buf())
        }
        "image" => crate::pdf::images_to_pdf_sync(&file, dest),
        "html" => {
            let html = std::fs::read_to_string(&file).map_err(|e| e.to_string())?;
            let dir = file.parent().unwrap_or(Path::new("/"));
            // iWork: the pages are already PDFs.
            if slide_layout(&html).is_none() {
                let mut pdfs: Vec<PathBuf> = pdf_pages(&html).iter().map(|s| dir.join(s)).filter(|p| p.exists()).collect();
                // Numbers puts them a frame deeper; take the folder's in order.
                if pdfs.is_empty() && !html.contains("<table") {
                    pdfs = attached_pdfs(dir);
                }
                if !pdfs.is_empty() {
                    let pages = pdfs.iter().map(|p| std::fs::read(p).map_err(|e| e.to_string())).collect::<Result<Vec<_>, _>>()?;
                    return imp::join_pdfs(&pages, dest, true);
                }
            }
            let pages = match slide_layout(&html) {
                Some((w, h, n)) => {
                    let page = file.with_file_name("Print.html");
                    std::fs::write(&page, print_html(&html)).map_err(|e| e.to_string())?;
                    let view = imp::Page::open(&page, w, h * n as f64)?;
                    (0..n).map(|i| view.capture((0.0, i as f64 * h, w, h))).collect::<Result<Vec<_>, _>>()?
                }
                None => {
                    // Laid out at a page's width first (a wider sheet overflows it),
                    // then at the size it turned out to be.
                    let view = imp::Page::open(&file, 800.0, 900.0)?;
                    let first: Layout = serde_json::from_str(&view.eval(MEASURE)?).map_err(|e| e.to_string())?;
                    view.resize(first.w, first.h)?;
                    let l: Layout = serde_json::from_str(&view.eval(MEASURE)?).map_err(|e| e.to_string())?;
                    let rects = if l.tables { sheet_pages(l.w, l.h, &l.cols, &l.rows) } else { document_pages(l.w, l.h, &l.rows) };
                    if rects.len() > 2000 {
                        return Err(format!("this would be {} pages", rects.len()));
                    }
                    rects.into_iter().map(|r| view.capture(r)).collect::<Result<Vec<_>, _>>()?
                }
            };
            imp::join_pdfs(&pages, dest, false)
        }
        _ => Err("macOS can only read this file's text".into()),
    }
}

#[cfg(not(target_os = "macos"))]
pub fn to_pdf(_path: &Path, _dest: &Path) -> Result<PathBuf, String> {
    Err("needs macOS".into())
}

#[cfg(target_os = "macos")]
mod imp {
    use super::*;
    use dispatch2::DispatchQueue;
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2::{msg_send, AllocAnyThread, MainThreadMarker, MainThreadOnly};
    use objc2_core_foundation::{CGPoint, CGRect, CGSize};
    use objc2_foundation::{NSData, NSError, NSString, NSURL};
    use objc2_pdf_kit::{PDFDisplayBox, PDFDocument, PDFPage};
    use objc2_web_kit::{WKWebView, WKWebViewConfiguration};
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    thread_local! {
        /// Web views at work, by job. Only the main thread ever touches them.
        static VIEWS: RefCell<HashMap<u64, Retained<WKWebView>>> = RefCell::new(HashMap::new());
    }

    /// Run `f` on the main thread and wait for its answer.
    fn on_main<T: Send + 'static>(f: impl FnOnce(MainThreadMarker) -> T + Send + 'static) -> Result<T, String> {
        if MainThreadMarker::new().is_some() {
            return Err("can't draw pages from the main thread".into());
        }
        let (tx, rx) = mpsc::channel();
        DispatchQueue::main().exec_async(move || {
            if let Some(mtm) = MainThreadMarker::new() {
                let _ = tx.send(f(mtm));
            }
        });
        rx.recv_timeout(Duration::from_secs(10)).map_err(|_| "the app was too busy to draw the pages".to_string())
    }

    /// Run `f` with job `id`'s web view on the main thread; it answers through `tx`.
    fn with_view<T: Send + 'static>(
        id: u64,
        f: impl FnOnce(&WKWebView, mpsc::Sender<Result<T, String>>) + Send + 'static,
    ) -> Result<T, String> {
        let (tx, rx) = mpsc::channel::<Result<T, String>>();
        on_main(move |_| {
            VIEWS.with(|v| match v.borrow().get(&id) {
                Some(view) => f(view, tx),
                None => { let _ = tx.send(Err("the page went away".into())); }
            })
        })?;
        rx.recv_timeout(Duration::from_secs(20)).map_err(|_| "WebKit took too long".to_string())?
    }

    /// An offscreen web page; closed (on the main thread) when dropped.
    pub struct Page(u64);

    impl Page {
        /// Load `file` in a `w`×`h` web view, with the folder around it
        /// readable (pictures and stylesheets load from there), and wait for it.
        pub fn open(file: &Path, w: f64, h: f64) -> Result<Page, String> {
            static NEXT: AtomicU64 = AtomicU64::new(1);
            let id = NEXT.fetch_add(1, Ordering::Relaxed);
            let url = file.to_string_lossy().into_owned();
            let dir = file.parent().unwrap_or(Path::new("/")).to_string_lossy().into_owned();
            on_main(move |mtm| unsafe {
                let config = WKWebViewConfiguration::new(mtm);
                let frame = CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(w, h));
                let view = WKWebView::initWithFrame_configuration(WKWebView::alloc(mtm), frame, &config);
                view.loadFileURL_allowingReadAccessToURL(
                    &NSURL::fileURLWithPath(&NSString::from_str(&url)),
                    &NSURL::fileURLWithPath_isDirectory(&NSString::from_str(&dir), true),
                );
                VIEWS.with(|v| v.borrow_mut().insert(id, view));
            })?;
            let page = Page(id);
            let start = Instant::now();
            loop {
                std::thread::sleep(Duration::from_millis(40));
                let loading = on_main(move |_| VIEWS.with(|v| v.borrow().get(&id).map(|wv| unsafe { wv.isLoading() })))?;
                if loading != Some(true) {
                    break;
                }
                if start.elapsed() > Duration::from_secs(20) {
                    return Err("the page took too long to load".into());
                }
            }
            page.settle();
            Ok(page)
        }

        /// Let layout and fonts catch up.
        fn settle(&self) {
            std::thread::sleep(Duration::from_millis(150));
        }

        pub fn resize(&self, w: f64, h: f64) -> Result<(), String> {
            with_view(self.0, move |view, tx| {
                unsafe { view.setFrameSize(CGSize::new(w.max(1.0), h.max(1.0))) };
                let _ = tx.send(Ok(()));
            })?;
            self.settle();
            Ok(())
        }

        /// The string `script` evaluates to.
        pub fn eval(&self, script: &'static str) -> Result<String, String> {
            with_view(self.0, move |view, tx| unsafe {
                let done = block2::RcBlock::new(move |value: *mut AnyObject, err: *mut NSError| {
                    let r = match value.as_ref().and_then(|v| v.downcast_ref::<NSString>()) {
                        Some(s) => Ok(crate::util::ns_text(s)),
                        None => Err(err
                            .as_ref()
                            .map(|e| crate::util::ns_text(&e.localizedDescription()))
                            .unwrap_or_else(|| "the page gave no answer".into())),
                    };
                    let _ = tx.send(r);
                });
                view.evaluateJavaScript_completionHandler(&NSString::from_str(script), Some(&done));
            })
        }

        /// `rect` (x, y, w, h in page pixels) drawn as a one-page PDF.
        ///
        /// `WKPDFConfiguration` is reached through the runtime: enabling it
        /// in the bindings would rebuild Tauri's own WebKit layer.
        pub fn capture(&self, (x, y, w, h): (f64, f64, f64, f64)) -> Result<Vec<u8>, String> {
            with_view(self.0, move |view, tx| unsafe {
                let Some(cls) = AnyClass::get(c"WKPDFConfiguration") else {
                    let _ = tx.send(Err("this version of macOS can't draw web pages as PDF".into()));
                    return;
                };
                let cfg: Retained<AnyObject> = msg_send![cls, new];
                let rect = CGRect::new(CGPoint::new(x, y), CGSize::new(w, h));
                let _: () = msg_send![&*cfg, setRect: rect];
                let done = block2::RcBlock::new(move |data: *mut NSData, err: *mut NSError| {
                    let r = match data.as_ref() {
                        Some(d) => Ok(d.to_vec()),
                        None => Err(err
                            .as_ref()
                            .map(|e| crate::util::ns_text(&e.localizedDescription()))
                            .unwrap_or_else(|| "WebKit drew nothing".into())),
                    };
                    let _ = tx.send(r);
                });
                let _: () = msg_send![view, createPDFWithConfiguration: &*cfg, completionHandler: &*done];
            })
        }
    }

    impl Drop for Page {
        fn drop(&mut self) {
            let id = self.0;
            // Dropped there, on the main thread.
            let _ = on_main(move |_| VIEWS.with(|v| v.borrow_mut().remove(&id).is_some()));
        }
    }

    /// One PDF of every page of `pages`, in order. With `split_tall`, a page
    /// much taller than a sheet of paper (Numbers draws a whole table as one)
    /// becomes several, each as tall as a portrait page of its width.
    pub fn join_pdfs(pages: &[Vec<u8>], dest: &Path, split_tall: bool) -> Result<PathBuf, String> {
        autoreleasepool(|_| unsafe {
            let read = |bytes: &[u8]| {
                PDFDocument::initWithData(PDFDocument::alloc(), &NSData::with_bytes(bytes))
                    .ok_or_else(|| "a page couldn't be read".to_string())
            };
            let out = PDFDocument::new();
            for bytes in pages {
                let doc = read(bytes)?;
                for i in 0..doc.pageCount() {
                    let Some(p) = doc.pageAtIndex(i) else { continue };
                    let b = p.boundsForBox(PDFDisplayBox::MediaBox);
                    let page_h = b.size.width * 1.414;
                    if !split_tall || b.size.height <= page_h * 1.25 {
                        out.insertPage_atIndex(&p, out.pageCount());
                        continue;
                    }
                    // Top to bottom: PDF coordinates start at the bottom.
                    let mut top = b.origin.y + b.size.height;
                    while top > b.origin.y + 0.5 {
                        let h = page_h.min(top - b.origin.y);
                        let piece: Retained<PDFPage> = msg_send![&*p, copy];
                        let r = CGRect::new(CGPoint::new(b.origin.x, top - h), CGSize::new(b.size.width, h));
                        piece.setBounds_forBox(r, PDFDisplayBox::MediaBox);
                        piece.setBounds_forBox(r, PDFDisplayBox::CropBox);
                        out.insertPage_atIndex(&piece, out.pageCount());
                        top -= h;
                    }
                }
            }
            if out.pageCount() == 0 {
                return Err("there was nothing to draw".into());
            }
            if out.writeToURL(&NSURL::fileURLWithPath(&NSString::from_str(&dest.to_string_lossy()))) {
                Ok(dest.to_path_buf())
            } else {
                Err("couldn't save the PDF".into())
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SLIDES: &str = r#"<html><head><style type="text/css">div.slide { position:relative; }</style><style type="text/css">div.slide, div.loading-slide { width: 960; height: 540;}</style></head><body><div class="slide" style="top:0; left:0;"></div><style>.s1{}</style><div class="slide" style="top:0; left:0;"></div></body></html>"#;

    #[test]
    fn reads_the_slide_size_and_count() {
        assert_eq!(slide_layout(SLIDES), Some((960.0, 540.0, 2)));
        // A spreadsheet's preview is tables, not slides.
        assert_eq!(slide_layout("<html><body><table><tr><td>1</td></tr></table></body></html>"), None);
    }

    #[test]
    fn cuts_sheets_between_rows_and_columns() {
        // Rows every 20px: a 560px page holds 28 of them.
        let rows: Vec<f64> = (1..=100).map(|i| i as f64 * 20.0).collect();
        let c = cuts(2000.0, &rows, 560.0);
        assert_eq!(c[0], (0.0, 560.0));
        assert_eq!(c.last().unwrap().1, 2000.0);
        assert!(c.windows(2).all(|w| w[0].1 == w[1].0));
        // Cuts land on row edges, not mid-row.
        let odd = [300.0, 700.0, 900.0];
        assert_eq!(cuts(900.0, &odd, 560.0), vec![(0.0, 300.0), (300.0, 700.0), (700.0, 900.0)]);
        // One row taller than a page is cut at the page.
        assert_eq!(cuts(1200.0, &[1200.0], 560.0), vec![(0.0, 560.0), (560.0, 1120.0), (1120.0, 1200.0)]);
    }

    #[test]
    fn fills_sheet_pages_down_then_across() {
        let p = sheet_pages(1500.0, 1000.0, &[700.0, 1500.0], &[500.0, 1000.0]);
        assert_eq!(p, vec![
            (0.0, 0.0, 700.0, 500.0), (0.0, 500.0, 700.0, 500.0),
            (700.0, 0.0, 800.0, 500.0), (700.0, 500.0, 800.0, 500.0),
        ]);
    }

    #[test]
    fn finds_the_pdf_pages_of_an_iwork_preview() {
        let html = r#"<body><div><img src="Attachment2.pdf" width="100%"></div><div><img src="Attachment3.pdf"></div><img src="Attachment2.pdf"><img src="pic.png"><img src="../x.pdf"></body>"#;
        assert_eq!(pdf_pages(html), vec!["Attachment2.pdf", "Attachment3.pdf"]);
        assert!(pdf_pages(SLIDES).is_empty());
    }

    #[test]
    fn cuts_documents_into_portrait_pages_between_blocks() {
        let p = document_pages(600.0, 1500.0, &[400.0, 800.0, 1200.0, 1500.0]);
        assert_eq!(p, vec![(0.0, 0.0, 600.0, 800.0), (0.0, 800.0, 600.0, 700.0)]);
    }

    #[test]
    fn lays_slides_edge_to_edge_for_printing() {
        let out = print_html(SLIDES);
        let style = out.find("margin:0!important").unwrap();
        assert!(style < out.find("</head>").unwrap());
        assert!(out.ends_with("</body></html>"));
        assert!(print_html("<p>x</p>").starts_with("<style>"));
    }
}
