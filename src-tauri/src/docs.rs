//! Document conversion and comparison — all local.
//!
//! - `doc_to_text`: textutil (docx/rtf/html/odt → plain text) or a direct
//!   read for txt/md; PDFs go through PDFKit text extraction.
//! - `doc_to_pdf`: images via PDFKit; txt/md/html via cupsfilter (CUPS,
//!   still shipped on macOS); office formats via soffice when installed,
//!   else macOS's own text system (Word files) or Quick Look + WebKit
//!   (slides, spreadsheets, iWork — see officepdf.rs), and only as a last
//!   resort a textutil→cupsfilter text copy with an honest warning.
//! - `doc_compare`: extract text from both docs and diff with `similar`.

use crate::util::{blocking, unique_dest};
use std::path::{Path, PathBuf};
use std::process::Command;

fn stem_of(path: &Path) -> String {
    path.file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "document".into())
}

fn tool_on_path(name: &str) -> Option<PathBuf> {
    Command::new("which")
        .arg(name)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

#[derive(serde::Serialize, Clone)]
pub struct DetectedTool {
    pub id: String,
    pub name: String,
    pub path: String,
}

/// External document/media tools we can drive when present.
#[tauri::command]
pub async fn detect_tools() -> Result<Vec<DetectedTool>, String> {
    blocking(|| {
        let mut out = Vec::new();
        for (id, name, bin) in [
            ("ffmpeg", "ffmpeg", "ffmpeg"),
            ("ffprobe", "ffprobe", "ffprobe"),
            ("soffice", "LibreOffice", "soffice"),
            ("afconvert", "afconvert", "afconvert"),
        ] {
            // soffice also lives inside the LibreOffice .app bundle.
            let found = tool_on_path(bin).or_else(|| {
                let p = PathBuf::from(format!(
                    "/Applications/LibreOffice.app/Contents/MacOS/{bin}"
                ));
                p.exists().then_some(p)
            });
            if let Some(path) = found {
                out.push(DetectedTool {
                    id: id.into(),
                    name: name.into(),
                    path: path.to_string_lossy().to_string(),
                });
            }
        }
        Ok(out)
    })
    .await
}

/// `&amp;` and friends, and numeric references, back to characters.
fn unescape_xml(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        let Some(end) = rest.find(';').filter(|&e| e <= 10) else {
            out.push('&');
            rest = &rest[1..];
            continue;
        };
        let ent = &rest[1..end];
        let ch = match ent {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ => ent
                .strip_prefix("#x")
                .and_then(|h| u32::from_str_radix(h, 16).ok())
                .or_else(|| ent.strip_prefix('#').and_then(|d| d.parse().ok()))
                .and_then(char::from_u32),
        };
        match ch {
            Some(c) => {
                out.push(c);
                rest = &rest[end + 1..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// The text runs (`<a:t>`) of a DrawingML part, a line per paragraph.
fn drawingml_text(xml: &str) -> String {
    static RUN: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let run = RUN.get_or_init(|| regex::Regex::new(r"<a:t(?:\s[^>]*)?>([^<]*)</a:t>").expect("valid regex"));
    xml.split("</a:p>")
        .map(|para| run.captures_iter(para).map(|c| unescape_xml(&c[1])).collect::<String>())
        .filter(|l| !l.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

/// Slide text, in slide order, then the speaker notes. PowerPoint files
/// are zips of XML; textutil can't read them.
fn pptx_text(path: &Path) -> Result<String, String> {
    use std::io::Read;
    let f = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipArchive::new(std::io::BufReader::new(f)).map_err(|e| format!("not a PowerPoint file: {e}"))?;
    let numbered = |prefix: &str| -> Vec<(usize, String)> {
        let mut v: Vec<(usize, String)> = zip
            .file_names()
            .filter_map(|n| {
                let num = n.strip_prefix(prefix)?.strip_suffix(".xml")?.parse().ok()?;
                Some((num, n.to_string()))
            })
            .collect();
        v.sort();
        v
    };
    let slides = numbered("ppt/slides/slide");
    let notes = numbered("ppt/notesSlides/notesSlide");
    let mut read = |name: &str| -> String {
        let mut xml = String::new();
        if let Ok(mut f) = zip.by_name(name) {
            let _ = f.read_to_string(&mut xml);
        }
        drawingml_text(&xml)
    };
    let mut out = String::new();
    for (n, name) in &slides {
        let text = read(name);
        if !text.is_empty() {
            out.push_str(&format!("Slide {n}:\n{text}\n\n"));
        }
    }
    let notes: Vec<String> = notes.iter().map(|(_, name)| read(name)).filter(|t| !t.trim().is_empty()).collect();
    if !notes.is_empty() {
        out.push_str("Speaker notes:\n");
        out.push_str(&notes.join("\n\n"));
    }
    Ok(out)
}

/// Every sheet's cells as tab-separated rows, up to about 400k characters.
fn sheet_text(path: &Path) -> Result<String, String> {
    use calamine::Reader;
    let mut wb = calamine::open_workbook_auto(path).map_err(|e| format!("can't open spreadsheet: {e}"))?;
    let mut out = String::new();
    for name in wb.sheet_names().to_vec() {
        let Ok(range) = wb.worksheet_range(&name) else { continue };
        out.push_str(&format!("Sheet {name}:\n"));
        for row in range.rows() {
            let cells: Vec<String> = row.iter().map(|c| c.to_string()).collect();
            if cells.iter().any(|c| !c.is_empty()) {
                out.push_str(&cells.join("\t"));
                out.push('\n');
            }
            if out.len() > 400_000 {
                return Ok(out);
            }
        }
        out.push('\n');
    }
    Ok(out)
}

/// Plain text for any document we can read. PDF → PDFKit text;
/// PowerPoint and spreadsheets → read from the file; office and rich
/// formats → `textutil -convert txt -stdout`; anything else → raw read.
pub fn doc_to_text(path: &Path) -> Result<String, String> {
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if ext == "pdf" {
        return crate::pdf::doc_text(path);
    }
    if matches!(ext.as_str(), "pptx" | "ppsx" | "potx" | "pptm") {
        return pptx_text(path);
    }
    if matches!(ext.as_str(), "xlsx" | "xlsm" | "xls" | "ods") {
        return sheet_text(path);
    }
    if matches!(ext.as_str(), "txt" | "md" | "markdown" | "csv" | "log") {
        return std::fs::read_to_string(path)
            .or_else(|_| {
                std::fs::read(path).map(|b| String::from_utf8_lossy(&b).into_owned())
            })
            .map_err(|e| format!("read \"{}\": {e}", path.display()));
    }
    // textutil speaks doc/docx/rtf/rtfd/html/odt/wordml/webarchive.
    let out = Command::new("textutil")
        .arg("-convert")
        .arg("txt")
        .arg("-stdout")
        .arg(path)
        .output()
        .map_err(|e| format!("textutil: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "can't read \"{}\" as text",
            path.file_name().unwrap_or_default().to_string_lossy()
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

#[tauri::command]
pub async fn document_text(path: String) -> Result<String, String> {
    blocking(move || doc_to_text(Path::new(&path))).await
}

/// Convert documents/images to PDF next to the source. Returns the output
/// path plus a warning when fidelity was degraded (text-only fallback).
fn doc_to_pdf(path: &Path) -> Result<(PathBuf, Option<String>), String> {
    let dir = path.parent().unwrap_or(Path::new("/"));
    doc_to_pdf_at(path, &unique_dest(dir, &format!("{}.pdf", stem_of(path))))
}

/// `doc_to_pdf`, writing to `dest` (which must not exist yet).
pub(crate) fn doc_to_pdf_at(path: &Path, dest: &Path) -> Result<(PathBuf, Option<String>), String> {
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let dest = dest.to_path_buf();

    // Images: PDFKit (best quality, native).
    if matches!(
        ext.as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "bmp" | "tiff" | "tif" | "heic" | "heif" | "webp"
    ) {
        return crate::pdf::images_to_pdf_sync(path, &dest)
            .map(|p| (p, None));
    }
    if ext == "pdf" {
        return Err("already a PDF".into());
    }

    // Office and iWork formats: LibreOffice when someone has installed it,
    // otherwise only what macOS ships.
    if matches!(
        ext.as_str(),
        "doc" | "docx" | "ppt" | "pptx" | "pps" | "ppsx" | "xls" | "xlsx" | "odt" | "ods" | "odp" | "key" | "pages" | "numbers"
    ) {
        if let Some(soffice) = tool_on_path("soffice").or_else(|| {
            let p = PathBuf::from("/Applications/LibreOffice.app/Contents/MacOS/soffice");
            p.exists().then_some(p)
        }) {
            // soffice writes <stem>.pdf into --outdir and replaces whatever is
            // there, so it gets a private folder; the result then moves to `dest`.
            let out_dir = std::env::temp_dir().join(format!("fm-soffice-{}-{}", std::process::id(), dest.file_name().unwrap_or_default().to_string_lossy()));
            std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;
            let status = Command::new(&soffice)
                .args(["--headless", "--convert-to", "pdf", "--outdir"])
                .arg(&out_dir)
                .arg(path)
                .status()
                .map_err(|e| format!("soffice: {e}"));
            let produced = out_dir.join(format!("{}.pdf", stem_of(path)));
            let moved = match status {
                Ok(st) if st.success() && produced.exists() => std::fs::rename(&produced, &dest)
                    .or_else(|_| std::fs::copy(&produced, &dest).map(|_| ()))
                    .map_err(|e| e.to_string()),
                Ok(_) => Err("LibreOffice conversion failed".to_string()),
                Err(e) => Err(e),
            };
            let _ = std::fs::remove_dir_all(&out_dir);
            moved?;
            return Ok((dest, None));
        }
        // No LibreOffice: AppKit's text system keeps fonts, lists, tables
        // and images for word-processor files.
        if matches!(ext.as_str(), "doc" | "docx" | "odt") {
            if let Ok(p) = crate::datatools::rich_to_pdf(path, &dest) {
                return Ok((p, None));
            }
        }
        // Slides, sheets and iWork files: Quick Look's preview, drawn by WebKit.
        let quick_look = crate::officepdf::to_pdf(path, &dest);
        if let Ok(p) = quick_look {
            return Ok((p, None));
        }
        let _ = std::fs::remove_file(&dest);
        // Fallback: flatten to text, then pdf via cupsfilter.
        let text = doc_to_text(path)?;
        let tmp = std::env::temp_dir().join(format!("fm-{}.txt", std::process::id()));
        std::fs::write(&tmp, &text).map_err(|e| e.to_string())?;
        let r = text_to_pdf_via_cups(&tmp, &dest);
        let _ = std::fs::remove_file(&tmp);
        return r.map(|p| (p, Some("only the text could be kept: macOS couldn't lay this file out".into())));
    }

    // Styled formats keep their formatting through AppKit's text system.
    if matches!(ext.as_str(), "rtf" | "rtfd" | "html" | "htm" | "webarchive") {
        if let Ok(p) = crate::datatools::rich_to_pdf(path, &dest) {
            return Ok((p, None));
        }
    }
    // Text-ish formats → cupsfilter → PDF.
    let r = text_to_pdf_via_cups(path, &dest);
    if r.is_err() {
        // Last resort: normalize through textutil first (html, webarchive).
        let text = doc_to_text(path)?;
        let tmp = std::env::temp_dir().join(format!("fm-{}.txt", std::process::id()));
        std::fs::write(&tmp, &text).map_err(|e| e.to_string())?;
        let r2 = text_to_pdf_via_cups(&tmp, &dest);
        let _ = std::fs::remove_file(&tmp);
        return r2.map(|p| (p, None));
    }
    r.map(|p| (p, None))
}

fn text_to_pdf_via_cups(src: &Path, dest: &Path) -> Result<PathBuf, String> {
    let out = Command::new("cupsfilter")
        .arg(src)
        .output()
        .map_err(|e| format!("cupsfilter: {e}"))?;
    if !out.status.success() || out.stdout.is_empty() {
        return Err(format!(
            "can't convert \"{}\" to PDF",
            src.file_name().unwrap_or_default().to_string_lossy()
        ));
    }
    // cupsfilter emits the PDF on stdout.
    if !out.stdout.starts_with(b"%PDF") {
        return Err("converter produced no PDF output".into());
    }
    std::fs::write(dest, &out.stdout).map_err(|e| e.to_string())?;
    Ok(dest.to_path_buf())
}

#[derive(serde::Serialize)]
pub struct ConvertOutcome {
    pub source: String,
    pub output: Option<String>,
    /// Non-fatal notice (e.g. "plain text only — install LibreOffice").
    pub warning: Option<String>,
    pub error: Option<String>,
}

/// Convert each file to PDF; per-file outcomes so one bad input can't sink
/// the batch.
#[tauri::command]
pub async fn convert_to_pdf(paths: Vec<String>) -> Result<Vec<ConvertOutcome>, String> {
    blocking(move || {
        Ok(paths
            .iter()
            .map(|p| match doc_to_pdf(Path::new(p)) {
                Ok((out, warning)) => ConvertOutcome {
                    source: p.clone(),
                    output: Some(out.to_string_lossy().to_string()),
                    warning,
                    error: None,
                },
                Err(e) => ConvertOutcome {
                    source: p.clone(),
                    output: None,
                    warning: None,
                    error: Some(e),
                },
            })
            .collect())
    })
    .await
}

// ── Document comparison ─────────────────────────────────────

#[derive(serde::Serialize)]
pub struct DiffLine {
    /// "same" | "added" | "removed"
    pub tag: String,
    pub text: String,
}

#[derive(serde::Serialize)]
pub struct DocDiff {
    pub lines: Vec<DiffLine>,
    pub added: usize,
    pub removed: usize,
    pub identical: bool,
    pub a_label: String,
    pub b_label: String,
}

#[tauri::command]
pub async fn doc_compare(a: String, b: String) -> Result<DocDiff, String> {
    blocking(move || {
        let ta = doc_to_text(Path::new(&a))?;
        let tb = doc_to_text(Path::new(&b))?;
        let diff = similar::TextDiff::from_lines(&ta, &tb);
        let mut lines = Vec::new();
        let (mut added, mut removed) = (0usize, 0usize);
        for change in diff.iter_all_changes() {
            let (tag, text) = match change.tag() {
                similar::ChangeTag::Equal => ("same", change.value().to_string()),
                similar::ChangeTag::Insert => {
                    added += 1;
                    ("added", change.value().to_string())
                }
                similar::ChangeTag::Delete => {
                    removed += 1;
                    ("removed", change.value().to_string())
                }
            };
            lines.push(DiffLine {
                tag: tag.into(),
                text: text.trim_end_matches('\n').to_string(),
            });
        }
        Ok(DocDiff {
            identical: added == 0 && removed == 0,
            added,
            removed,
            lines,
            a_label: Path::new(&a)
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string(),
            b_label: Path::new(&b)
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string(),
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    #[test]
    fn pptx_slides_and_notes_are_read() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("deck.pptx");
        let mut z = zip::ZipWriter::new(std::fs::File::create(&p).unwrap());
        let opt = zip::write::SimpleFileOptions::default();
        let slide = |t: &str| format!("<p:sld><a:p><a:r><a:t>{t}</a:t></a:r><a:r><a:t xml:space=\"preserve\"> &amp; more</a:t></a:r></a:p><a:p><a:r><a:t>Second line</a:t></a:r></a:p></p:sld>");
        for (name, body) in [("ppt/slides/slide10.xml", slide("Ten")), ("ppt/slides/slide2.xml", slide("Two")), ("ppt/notesSlides/notesSlide1.xml", "<a:p><a:t>Say hi</a:t></a:p>".into())] {
            z.start_file(name, opt).unwrap();
            z.write_all(body.as_bytes()).unwrap();
        }
        z.finish().unwrap();
        let text = doc_to_text(&p).unwrap();
        assert!(text.starts_with("Slide 2:\nTwo & more\nSecond line"), "{text}");
        assert!(text.find("Slide 10:").unwrap() > text.find("Slide 2:").unwrap(), "numeric order");
        assert!(text.contains("Speaker notes:\nSay hi"));
        assert_eq!(unescape_xml("a &lt;b&gt; &#233; &#x41; & c"), "a <b> é A & c");
    }

    use super::*;

    #[test]
    fn doc_to_text_reads_plain_files() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("notes.txt");
        std::fs::write(&f, "hello world").unwrap();
        assert_eq!(doc_to_text(&f).unwrap(), "hello world");
        let md = dir.path().join("readme.md");
        std::fs::write(&md, "# Title\nbody").unwrap();
        assert!(doc_to_text(&md).unwrap().contains("Title"));
    }

    #[test]
    fn flag_no_panics_on_empty() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("e");
        std::fs::write(&f, b"").unwrap();
        assert_eq!(doc_to_text(&f).unwrap(), "");
    }
}
