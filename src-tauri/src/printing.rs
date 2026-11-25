//! Printing.
//!
//! - `printers`: the printers macOS knows (CUPS), with what each can do
//!   (two-sided, colour, paper sizes, quality), whether it reports a
//!   problem (offline, out of paper) and its ink levels.
//! - `print_sources`: every selected file as a PDF the layout can use —
//!   PDFs as they are, images and documents converted into a temp folder —
//!   with each page's size.
//! - `print_render`: draws the sheets the dialog laid out (several pages a
//!   sheet, handouts with note lines, booklets) into one PDF, optionally in
//!   grey, either to a temp file for printing or as a file next to the source.
//! - `print_send`: hands that PDF to `lp` with copies, sides, paper, colour
//!   and quality; `print_dialog` shows it in the macOS print panel instead.

use crate::util::{blocking, unique_dest};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;

// ── Printers ────────────────────────────────────────────────

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Ink {
    pub name: String,
    /// 0–100, or negative when the printer doesn't say.
    pub level: i32,
    /// "#rrggbb", several run together for a multi-colour cartridge.
    pub color: String,
    pub low: i32,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct Printer {
    /// The CUPS queue name `lp -d` takes.
    pub name: String,
    /// What people call it ("HP Deskjet 3540 series").
    pub label: String,
    pub is_default: bool,
    /// "idle" | "printing" | "stopped"
    pub state: String,
    /// Problems in plain words ("Out of paper").
    pub problems: Vec<String>,
    pub accepting: bool,
    pub duplex: bool,
    pub color: bool,
    /// PageSize names it takes ("A4", "Letter", …).
    pub papers: Vec<String>,
    pub paper: Option<String>,
    /// Some of "Draft", "Normal", "High".
    pub qualities: Vec<String>,
    pub inks: Vec<Ink>,
}

/// Splits `lpoptions` output into `key=value` words, honouring quotes and
/// backslash escapes (`printer-info='HP\ Deskjet'`).
fn shell_words(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut started = false;
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        match (quote, c) {
            (_, '\\') => {
                if let Some(n) = chars.next() {
                    cur.push(n);
                }
                started = true;
            }
            (Some(q), c) if c == q => quote = None,
            (Some(_), c) => cur.push(c),
            (None, '\'' | '"') => {
                quote = Some(c);
                started = true;
            }
            (None, c) if c.is_whitespace() => {
                if started || !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                    started = false;
                }
            }
            (None, c) => {
                cur.push(c);
                started = true;
            }
        }
    }
    if started || !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn key_values(s: &str) -> HashMap<String, String> {
    shell_words(s)
        .into_iter()
        .filter_map(|w| w.split_once('=').map(|(k, v)| (k.to_string(), v.to_string())))
        .collect()
}

/// `lpoptions -l` lines: "Duplex/2-Sided Printing: None *DuplexNoTumble" →
/// key → (choices, default).
fn ppd_options(s: &str) -> HashMap<String, (Vec<String>, Option<String>)> {
    let mut out = HashMap::new();
    for line in s.lines() {
        let Some((head, rest)) = line.split_once(':') else { continue };
        let key = head.split('/').next().unwrap_or(head).trim().to_string();
        let mut def = None;
        let choices = rest
            .split_whitespace()
            .map(|c| match c.strip_prefix('*') {
                Some(d) => {
                    def = Some(d.to_string());
                    d.to_string()
                }
                None => c.to_string(),
            })
            .collect();
        out.insert(key, (choices, def));
    }
    out
}

/// CUPS state reasons ("media-empty-error") in words; unknown ones are dropped.
fn problem_words(reasons: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for r in reasons.split(',') {
        let base = r.trim().trim_end_matches("-error").trim_end_matches("-warning").trim_end_matches("-report");
        let words = match base {
            "offline" | "shutdown" | "connecting-to-device" | "timed-out" => "Printer seems to be off or offline",
            "media-empty" | "media-needed" | "input-tray-missing" => "Out of paper",
            "media-jam" => "Paper jam",
            "door-open" | "cover-open" | "interlock-open" => "A cover is open",
            "marker-supply-low" | "toner-low" | "ink-low" => "Ink is low",
            "marker-supply-empty" | "toner-empty" | "ink-empty" => "Out of ink",
            "paused" => "Paused",
            "output-area-full" => "Output tray is full",
            _ => continue,
        };
        if !out.iter().any(|w| w == words) {
            out.push(words.to_string());
        }
    }
    out
}

fn split_list(s: Option<&String>) -> Vec<String> {
    s.map(|v| v.split(',').map(|x| x.trim().to_string()).collect()).unwrap_or_default()
}

fn inks_of(kv: &HashMap<String, String>) -> Vec<Ink> {
    let names = split_list(kv.get("marker-names"));
    let levels = split_list(kv.get("marker-levels"));
    let colors = split_list(kv.get("marker-colors"));
    let lows = split_list(kv.get("marker-low-levels"));
    names
        .iter()
        .enumerate()
        .map(|(i, n)| Ink {
            name: n.clone(),
            level: levels.get(i).and_then(|l| l.parse().ok()).unwrap_or(-1),
            color: colors.get(i).cloned().unwrap_or_default(),
            low: lows.get(i).and_then(|l| l.parse().ok()).unwrap_or(10),
        })
        .collect()
}

fn printer_from(name: &str, is_default: bool, opts: &str, ppd: &str) -> Printer {
    let kv = key_values(opts);
    let ppd = ppd_options(ppd);
    let choices = |k: &str| ppd.get(k).map(|(c, _)| c.clone()).unwrap_or_default();
    let duplex = choices("Duplex").iter().any(|c| c.starts_with("Duplex"));
    let color_model = choices("ColorModel");
    let color = color_model.is_empty() || color_model.iter().any(|c| !c.to_lowercase().contains("gray"));
    let qualities: Vec<String> = choices("cupsPrintQuality")
        .into_iter()
        .filter(|q| matches!(q.as_str(), "Draft" | "Normal" | "High"))
        .collect();
    let state = match kv.get("printer-state").map(String::as_str) {
        Some("4") => "printing",
        Some("5") => "stopped",
        _ => "idle",
    };
    let mut problems = problem_words(kv.get("printer-state-reasons").map(String::as_str).unwrap_or(""));
    if state == "stopped" && !problems.iter().any(|p| p == "Paused") {
        problems.insert(0, "Paused".into());
    }
    Printer {
        name: name.to_string(),
        label: kv
            .get("printer-info")
            .filter(|s| !s.trim().is_empty())
            .cloned()
            .unwrap_or_else(|| name.replace('_', " ")),
        is_default,
        state: state.into(),
        problems,
        accepting: kv.get("printer-is-accepting-jobs").map(|v| v != "false").unwrap_or(true),
        duplex,
        color,
        papers: choices("PageSize").into_iter().filter(|p| !p.starts_with("Custom")).collect(),
        paper: ppd.get("PageSize").and_then(|(_, d)| d.clone()),
        qualities,
        inks: inks_of(&kv),
    }
}

fn run(cmd: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(cmd).args(args).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).to_string())
}

fn list_printers() -> Vec<Printer> {
    let default = run("lpstat", &["-d"])
        .and_then(|s| s.split_once(':').map(|(_, d)| d.trim().to_string()))
        .filter(|d| !d.is_empty() && !d.starts_with("no "));
    let names: Vec<String> = run("lpstat", &["-e"])
        .map(|s| s.lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect())
        .unwrap_or_default();
    let mut list: Vec<Printer> = names
        .iter()
        .map(|n| {
            let opts = run("lpoptions", &["-p", n]).unwrap_or_default();
            let ppd = run("lpoptions", &["-p", n, "-l"]).unwrap_or_default();
            printer_from(n, default.as_deref() == Some(n.as_str()), &opts, &ppd)
        })
        .collect();
    list.sort_by_key(|p| !p.is_default);
    list
}

#[tauri::command]
pub async fn printers() -> Result<Vec<Printer>, String> {
    blocking(|| Ok(list_printers())).await
}

/// Opens System Settings › Printers & Scanners (to add a printer).
#[tauri::command]
pub fn print_open_settings() -> Result<(), String> {
    Command::new("open")
        .arg("x-apple.systempreferences:com.apple.Print-Scanner-Settings.extension")
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

// ── Sources ─────────────────────────────────────────────────

#[derive(Serialize)]
pub struct PrintSource {
    pub path: String,
    /// The PDF the pages come from (the file itself, or a converted copy).
    pub pdf: Option<String>,
    /// Each page's visible size in points, rotation applied.
    pub sizes: Vec<(f64, f64)>,
    pub warning: Option<String>,
    pub error: Option<String>,
}

fn temp_dir() -> Result<PathBuf, String> {
    let d = std::env::temp_dir().join(format!("fm-print-{}", std::process::id()));
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}

fn temp_pdf(stem: &str) -> Result<PathBuf, String> {
    static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let safe: String = stem.chars().map(|c| if c == '/' || c == ':' { '-' } else { c }).take(60).collect();
    Ok(temp_dir()?.join(format!("{n}-{safe}.pdf")))
}

const IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg", "gif", "bmp", "tiff", "tif", "heic", "heif", "webp"];

fn source_for(path: &str, html: Option<&String>) -> PrintSource {
    let p = Path::new(path);
    let ext = p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    let stem = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "document".into());
    let converted: Result<(PathBuf, Option<String>), String> = if ext == "pdf" {
        Ok((p.to_path_buf(), None))
    } else {
        temp_pdf(&stem).and_then(|dest| {
            if IMAGE_EXTS.contains(&ext.as_str()) {
                crate::pdf::images_to_pdf_sync(p, &dest).map(|d| (d, None))
            } else if let Some(h) = html {
                crate::datatools::markdown_to_pdf(p, h, &dest).map(|d| (d, None))
            } else {
                crate::docs::doc_to_pdf_at(p, &dest)
            }
        })
    };
    match converted.and_then(|(pdf, warning)| imp::page_sizes(&pdf).map(|s| (pdf, warning, s))) {
        Ok((pdf, warning, sizes)) if !sizes.is_empty() => PrintSource {
            path: path.to_string(),
            pdf: Some(pdf.to_string_lossy().to_string()),
            sizes,
            warning,
            error: None,
        },
        Ok(_) => PrintSource { path: path.into(), pdf: None, sizes: vec![], warning: None, error: Some("has no pages".into()) },
        Err(e) => PrintSource { path: path.into(), pdf: None, sizes: vec![], warning: None, error: Some(e) },
    }
}

/// Every file as pages to lay out. `html` holds rendered Markdown, keyed by path.
#[tauri::command]
pub async fn print_sources(paths: Vec<String>, html: Option<HashMap<String, String>>) -> Result<Vec<PrintSource>, String> {
    blocking(move || {
        let html = html.unwrap_or_default();
        Ok(paths.iter().map(|p| source_for(p, html.get(p))).collect())
    })
    .await
}

// ── Render ──────────────────────────────────────────────────

/// One page drawn on a sheet. Coordinates are points from the sheet's
/// top-left; (x, y, w, h) is where the page lands once turned by `rot`
/// degrees clockwise (0, 90, 180 or 270).
#[derive(Deserialize, Clone, Debug)]
pub struct Placed {
    pub src: usize,
    pub page: usize,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    #[serde(default)]
    pub rot: i32,
    /// Anything outside this box is cut off (a page larger than its cell).
    pub clip: Option<[f64; 4]>,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Sheet {
    pub w: f64,
    pub h: f64,
    #[serde(default)]
    pub items: Vec<Placed>,
    /// Note lines, [x1, y1, x2, y2].
    #[serde(default)]
    pub lines: Vec<[f64; 4]>,
    /// Thin borders, [x, y, w, h].
    #[serde(default)]
    pub frames: Vec<[f64; 4]>,
    /// Small grey text at the top left and top right.
    pub label: Option<String>,
    pub label_right: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderSpec {
    pub pdfs: Vec<String>,
    pub sheets: Vec<Sheet>,
    #[serde(default)]
    pub gray: bool,
    /// Save next to the originals: (folder, file name). None → a temp file to print.
    pub save: Option<(String, String)>,
}

#[tauri::command]
pub async fn print_render(spec: RenderSpec) -> Result<String, String> {
    blocking(move || {
        if spec.sheets.is_empty() {
            return Err("nothing to print".into());
        }
        let dest = match &spec.save {
            Some((dir, name)) => unique_dest(Path::new(dir), name),
            None => temp_pdf("print")?,
        };
        if spec.gray {
            let tmp = temp_pdf("color")?;
            imp::render(&spec.pdfs, &spec.sheets, &tmp)?;
            let r = crate::pdftools::imp::grayscale(&tmp, &dest);
            let _ = std::fs::remove_file(&tmp);
            r?;
        } else {
            imp::render(&spec.pdfs, &spec.sheets, &dest)?;
        }
        Ok(dest.to_string_lossy().to_string())
    })
    .await
}

// ── Send ────────────────────────────────────────────────────

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct SendOpts {
    pub printer: String,
    pub copies: u32,
    pub collate: bool,
    /// "one-sided" | "two-sided-long-edge" | "two-sided-short-edge"
    pub sides: String,
    /// PageSize name, e.g. "A4".
    pub media: Option<String>,
    pub gray: bool,
    /// "Draft" | "Normal" | "High"
    pub quality: Option<String>,
    pub title: String,
}

/// The `lp` arguments for a job. Options go both the IPP way and the
/// printer-driver (PPD) way, so older and AirPrint printers both listen.
fn lp_args(path: &str, o: &SendOpts) -> Vec<String> {
    let mut a: Vec<String> = vec!["-d".into(), o.printer.clone(), "-t".into(), o.title.clone()];
    let copies = o.copies.clamp(1, 999);
    a.extend(["-n".into(), copies.to_string()]);
    if copies > 1 {
        a.extend(["-o".into(), format!("collate={}", o.collate)]);
    }
    let sides = match o.sides.as_str() {
        "two-sided-long-edge" | "two-sided-short-edge" => o.sides.as_str(),
        _ => "one-sided",
    };
    a.extend(["-o".into(), format!("sides={sides}")]);
    if let Some(m) = o.media.as_deref().filter(|m| !m.is_empty()) {
        a.extend(["-o".into(), format!("media={m}")]);
    }
    if o.gray {
        a.extend(["-o".into(), "print-color-mode=monochrome".into(), "-o".into(), "ColorModel=Gray".into()]);
    }
    if let Some(q) = o.quality.as_deref() {
        let ipp = match q {
            "Draft" => Some("3"),
            "Normal" => Some("4"),
            "High" => Some("5"),
            _ => None,
        };
        if let Some(n) = ipp {
            a.extend(["-o".into(), format!("print-quality={n}"), "-o".into(), format!("cupsPrintQuality={q}")]);
        }
    }
    a.push("--".into());
    a.push(path.into());
    a
}

/// Sends the PDF to the printer. Returns the job id ("HP_Deskjet-12").
#[tauri::command]
pub async fn print_send(path: String, opts: SendOpts) -> Result<String, String> {
    blocking(move || {
        let out = Command::new("lp").args(lp_args(&path, &opts)).output().map_err(|e| format!("lp: {e}"))?;
        let text = String::from_utf8_lossy(&out.stdout).to_string();
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().trim_start_matches("lp: ").to_string();
            return Err(if err.is_empty() { "the printer didn't take the job".into() } else { err });
        }
        // "request id is HP_Deskjet_3540_series-12 (1 file(s))"
        Ok(text.split_whitespace().nth(3).unwrap_or("").to_string())
    })
    .await
}

/// Shows the PDF in the macOS print panel (for printer settings this dialog
/// doesn't have, like trays). Resolves to true when it was printed.
#[tauri::command]
pub async fn print_dialog(app: tauri::AppHandle, path: String, title: String) -> Result<bool, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(imp::print_panel(&path, &title));
    })
    .map_err(|e| e.to_string())?;
    blocking(move || rx.recv().map_err(|e| e.to_string())?).await
}

#[cfg(target_os = "macos")]
mod imp {
    use super::Sheet;
    use crate::pdftools::imp::{draw_text, open, page_size};
    use objc2::rc::autoreleasepool;
    use objc2::MainThreadMarker;
    use objc2_core_foundation::{CFURL, CGPoint, CGRect, CGSize};
    use objc2_core_graphics::{CGContext, CGPDFContextClose, CGPDFContextCreateWithURL};
    use objc2_foundation::{NSString, NSURL};
    use objc2_pdf_kit::{PDFDisplayBox, PDFDocument, PDFPrintScalingMode};
    use std::f64::consts::FRAC_PI_2;
    use std::path::{Path, PathBuf};

    pub fn page_sizes(path: &Path) -> Result<Vec<(f64, f64)>, String> {
        autoreleasepool(|_| {
            let doc = open(path, None)?;
            Ok((0..unsafe { doc.pageCount() })
                .filter_map(|i| unsafe { doc.pageAtIndex(i) })
                .map(|p| page_size(&p))
                .collect())
        })
    }

    fn rect(x: f64, y: f64, w: f64, h: f64) -> CGRect {
        CGRect::new(CGPoint::new(x, y), CGSize::new(w, h))
    }

    pub fn render(pdfs: &[String], sheets: &[Sheet], dest: &Path) -> Result<PathBuf, String> {
        autoreleasepool(|_| {
            let docs: Vec<Option<objc2::rc::Retained<PDFDocument>>> =
                pdfs.iter().map(|p| open(Path::new(p), None).ok()).collect();
            let url = NSURL::fileURLWithPath(&NSString::from_str(&dest.to_string_lossy()));
            let cf: &CFURL = unsafe { &*(&*url as *const NSURL as *const CFURL) };
            let ctx = unsafe { CGPDFContextCreateWithURL(Some(cf), std::ptr::null(), None) }.ok_or("cannot create PDF")?;
            let c = Some(&*ctx);
            for sheet in sheets {
                let (sw, sh) = (sheet.w, sheet.h);
                let media = rect(0.0, 0.0, sw, sh);
                unsafe { CGContext::begin_page(c, &media) };
                for it in &sheet.items {
                    let Some(Some(doc)) = docs.get(it.src) else { continue };
                    let Some(page) = (unsafe { doc.pageAtIndex(it.page) }) else { continue };
                    let (pw, ph) = page_size(&page);
                    // Top-left points → Core Graphics' bottom-left.
                    let (rx, ry) = (it.x, sh - it.y - it.h);
                    CGContext::save_g_state(c);
                    if let Some([cx, cy, cw, ch]) = it.clip {
                        CGContext::clip_to_rect(c, rect(cx, sh - cy - ch, cw, ch));
                    }
                    match it.rot.rem_euclid(360) {
                        90 => {
                            CGContext::translate_ctm(c, rx, ry);
                            CGContext::scale_ctm(c, it.w / ph, it.h / pw);
                            CGContext::translate_ctm(c, 0.0, pw);
                            CGContext::rotate_ctm(c, -FRAC_PI_2);
                        }
                        180 => {
                            CGContext::translate_ctm(c, rx + it.w, ry + it.h);
                            CGContext::rotate_ctm(c, std::f64::consts::PI);
                            CGContext::scale_ctm(c, it.w / pw, it.h / ph);
                        }
                        270 => {
                            CGContext::translate_ctm(c, rx, ry);
                            CGContext::scale_ctm(c, it.w / ph, it.h / pw);
                            CGContext::translate_ctm(c, ph, 0.0);
                            CGContext::rotate_ctm(c, FRAC_PI_2);
                        }
                        _ => {
                            CGContext::translate_ctm(c, rx, ry);
                            CGContext::scale_ctm(c, it.w / pw, it.h / ph);
                        }
                    }
                    unsafe { page.drawWithBox_toContext(PDFDisplayBox::CropBox, &ctx) };
                    CGContext::restore_g_state(c);
                }
                if !sheet.lines.is_empty() {
                    CGContext::save_g_state(c);
                    CGContext::set_rgb_stroke_color(c, 0.72, 0.72, 0.72, 1.0);
                    CGContext::set_line_width(c, 0.5);
                    CGContext::begin_path(c);
                    for [x1, y1, x2, y2] in &sheet.lines {
                        CGContext::move_to_point(c, *x1, sh - y1);
                        CGContext::add_line_to_point(c, *x2, sh - y2);
                    }
                    CGContext::stroke_path(c);
                    CGContext::restore_g_state(c);
                }
                if !sheet.frames.is_empty() {
                    CGContext::save_g_state(c);
                    CGContext::set_rgb_stroke_color(c, 0.55, 0.55, 0.55, 1.0);
                    CGContext::set_line_width(c, 0.5);
                    for [x, y, w, h] in &sheet.frames {
                        CGContext::stroke_rect(c, rect(*x, sh - y - h, *w, *h));
                    }
                    CGContext::restore_g_state(c);
                }
                let grey = (0.4, 0.4, 0.4, 1.0);
                if let Some(l) = sheet.label.as_deref().filter(|s| !s.is_empty()) {
                    draw_text(&ctx, l, 18.0, sh - 14.0, 7.5, grey, false, 0.0, 0.0, 0.5);
                }
                if let Some(l) = sheet.label_right.as_deref().filter(|s| !s.is_empty()) {
                    draw_text(&ctx, l, sw - 18.0, sh - 14.0, 7.5, grey, false, 0.0, 1.0, 0.5);
                }
                CGContext::end_page(c);
            }
            CGPDFContextClose(c);
            drop(ctx);
            Ok(dest.to_path_buf())
        })
    }

    /// Runs the system print panel for `path` (main thread only).
    pub fn print_panel(path: &str, title: &str) -> Result<bool, String> {
        let mtm = MainThreadMarker::new().ok_or("not on the main thread")?;
        autoreleasepool(|_| {
            let doc = open(Path::new(path), None)?;
            let info = objc2_app_kit::NSPrintInfo::sharedPrintInfo();
            let op = unsafe { doc.printOperationForPrintInfo_scalingMode_autoRotate(Some(&info), PDFPrintScalingMode::PageScaleDownToFit, true, mtm) }
                .ok_or("couldn't prepare printing")?;
            op.setJobTitle(Some(&NSString::from_str(title)));
            op.setShowsPrintPanel(true);
            op.setShowsProgressPanel(true);
            Ok(op.runOperation())
        })
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use super::Sheet;
    use std::path::{Path, PathBuf};
    const NA: &str = "printing is only available on macOS";
    pub fn page_sizes(_: &Path) -> Result<Vec<(f64, f64)>, String> { Err(NA.into()) }
    pub fn render(_: &[String], _: &[Sheet], _: &Path) -> Result<PathBuf, String> { Err(NA.into()) }
    pub fn print_panel(_: &str, _: &str) -> Result<bool, String> { Err(NA.into()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OPTS: &str = "copies=1 device-uri=dnssd://HP%20Deskjet._ipp._tcp.local./?uuid=1 finishings=3 \
        marker-colors=#00FFFF#FF00FF#FFFF00,#000000 marker-high-levels=100,100 marker-levels=0,40 \
        marker-low-levels=1,1 marker-names='tri-color\\ ink,black\\ ink' marker-types=inkCartridge,inkCartridge \
        printer-info='HP Deskjet 3540 series' printer-is-accepting-jobs=true printer-state=3 \
        printer-state-reasons=none printer-type=2134236";
    const PPD: &str = "Collate/Collate: True *False\n\
        ColorModel/Color Mode: Gray Gray16 *RGB AdobeRGB\n\
        cupsPrintQuality/Quality: Draft *Normal High\n\
        Duplex/2-Sided Printing: None *DuplexNoTumble DuplexTumble\n\
        PageSize/Media Size: 4x6 *A4 A5 Letter Legal Custom.WIDTHxHEIGHT\n";

    #[test]
    fn reads_a_real_printers_options() {
        let p = printer_from("HP_Deskjet_3540_series", true, OPTS, PPD);
        assert_eq!(p.label, "HP Deskjet 3540 series");
        assert!(p.duplex && p.color && p.accepting && p.is_default);
        assert_eq!(p.state, "idle");
        assert!(p.problems.is_empty());
        assert_eq!(p.papers, vec!["4x6", "A4", "A5", "Letter", "Legal"]);
        assert_eq!(p.paper.as_deref(), Some("A4"));
        assert_eq!(p.qualities, vec!["Draft", "Normal", "High"]);
        assert_eq!(
            p.inks,
            vec![
                Ink { name: "tri-color ink".into(), level: 0, color: "#00FFFF#FF00FF#FFFF00".into(), low: 1 },
                Ink { name: "black ink".into(), level: 40, color: "#000000".into(), low: 1 },
            ]
        );
    }

    #[test]
    fn printer_problems_in_words() {
        let p = printer_from("X", false, "printer-state=5 printer-state-reasons=media-empty-error,offline-report", "");
        assert_eq!(p.state, "stopped");
        assert_eq!(p.problems, vec!["Paused", "Out of paper", "Printer seems to be off or offline"]);
        assert_eq!(p.label, "X");
        assert!(p.color, "no ColorModel option means we can't tell, so colour stays available");
        assert!(!p.duplex);
    }

    #[test]
    fn reads_sheets_as_the_dialog_sends_them() {
        let spec: RenderSpec = serde_json::from_str(
            r#"{"pdfs":["/a.pdf"],"gray":true,"save":null,"sheets":[{"w":595,"h":842,"items":[{"src":0,"page":1,"x":1,"y":2,"w":3,"h":4,"rot":90,"clip":[0,0,10,10]}],"lines":[],"frames":[],"label":"a.pdf","labelRight":"Sheet 1 of 1"}]}"#,
        )
        .unwrap();
        assert!(spec.gray && spec.save.is_none());
        assert_eq!(spec.sheets[0].label_right.as_deref(), Some("Sheet 1 of 1"));
        assert_eq!(spec.sheets[0].items[0].rot, 90);
    }

    #[test]
    fn lp_arguments() {
        let o = SendOpts {
            printer: "HP".into(),
            copies: 2,
            collate: true,
            sides: "two-sided-short-edge".into(),
            media: Some("A4".into()),
            gray: true,
            quality: Some("Draft".into()),
            title: "notes.pdf".into(),
        };
        let a = lp_args("/tmp/x.pdf", &o).join(" ");
        assert_eq!(
            a,
            "-d HP -t notes.pdf -n 2 -o collate=true -o sides=two-sided-short-edge -o media=A4 \
             -o print-color-mode=monochrome -o ColorModel=Gray -o print-quality=3 -o cupsPrintQuality=Draft -- /tmp/x.pdf"
        );
        let one = SendOpts { printer: "HP".into(), copies: 1, sides: "bogus".into(), title: "t".into(), ..Default::default() };
        assert_eq!(lp_args("/a b.pdf", &one).join("|"), "-d|HP|-t|t|-n|1|-o|sides=one-sided|--|/a b.pdf");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn renders_two_pages_on_one_sheet() {
        let d = tempfile::tempdir().unwrap();
        // A 2-page source.
        let src = d.path().join("src.pdf");
        let a = d.path().join("a.png");
        std::fs::write(&a, include_bytes!("../icons/32x32.png")).unwrap();
        crate::pdf::images_to_pdf_pub(&[a.to_string_lossy().to_string(), a.to_string_lossy().to_string()], &src).unwrap();
        let sizes = imp::page_sizes(&src).unwrap();
        assert_eq!(sizes.len(), 2);
        let sheet = Sheet {
            w: 842.0,
            h: 595.0,
            items: vec![
                Placed { src: 0, page: 0, x: 20.0, y: 20.0, w: 300.0, h: 300.0, rot: 0, clip: None },
                Placed { src: 0, page: 1, x: 420.0, y: 20.0, w: 300.0, h: 300.0, rot: 90, clip: Some([420.0, 20.0, 150.0, 300.0]) },
            ],
            lines: vec![[20.0, 400.0, 800.0, 400.0]],
            frames: vec![[20.0, 20.0, 300.0, 300.0]],
            label: Some("src.pdf".into()),
            label_right: Some("Sheet 1 of 1".into()),
        };
        let out = d.path().join("out.pdf");
        imp::render(&[src.to_string_lossy().to_string()], &[sheet], &out).unwrap();
        let got = imp::page_sizes(&out).unwrap();
        assert_eq!(got.len(), 1);
        assert!((got[0].0 - 842.0).abs() < 0.5 && (got[0].1 - 595.0).abs() < 0.5, "{got:?}");
    }
}
