//! File & folder tools: space usage, large/old file finder, sort into
//! folders, flatten, compare/sync folders, file lists, split/join, aliases
//! and symlinks, Finder tags, dates, encrypted disk images, quarantine fix.

use crate::util::{blocking, unique_dest};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::command;

fn s(p: &Path) -> String {
    p.to_string_lossy().to_string()
}

fn mtime(m: &fs::Metadata) -> u64 {
    m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0)
}

fn is_hidden(p: &Path) -> bool {
    p.file_name().map(|n| n.to_string_lossy().starts_with('.')).unwrap_or(false)
}

/// Every regular file under `root` (no symlink following, hidden skipped).
fn walk_files(root: &Path, out: &mut Vec<(PathBuf, fs::Metadata)>, limit: usize) {
    let Ok(rd) = fs::read_dir(root) else { return };
    for e in rd.flatten() {
        if out.len() >= limit {
            return;
        }
        let p = e.path();
        if is_hidden(&p) {
            continue;
        }
        let Ok(m) = fs::symlink_metadata(&p) else { continue };
        if m.is_dir() {
            // Packages (.app, .photoslibrary…) count as one item elsewhere,
            // but their contents are still files using space.
            walk_files(&p, out, limit);
        } else if m.is_file() {
            out.push((p, m));
        }
    }
}

// ── Folder picker ───────────────────────────────────────────

/// The system "Choose a Folder" sheet (osascript keeps it off our main
/// thread). `None` when cancelled.
#[command]
pub async fn choose_folder(prompt: Option<String>, start: Option<String>) -> Result<Option<String>, String> {
    blocking(move || {
        let esc = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
        let mut script = format!("POSIX path of (choose folder with prompt \"{}\"", esc(prompt.as_deref().unwrap_or("Choose a folder")));
        if let Some(st) = start.filter(|s| Path::new(s).is_dir()) {
            script.push_str(&format!(" default location (POSIX file \"{}\")", esc(&st)));
        }
        script.push(')');
        let out = std::process::Command::new("osascript").args(["-e", &script]).output().map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Ok(None);
        }
        let p = String::from_utf8_lossy(&out.stdout).trim().trim_end_matches('/').to_string();
        Ok((!p.is_empty()).then_some(p))
    })
    .await
}

/// The system "Choose a File" sheet. `types` are extensions ("pdf");
/// `multiple` allows several. `None` when cancelled.
#[command]
pub async fn choose_files(
    prompt: Option<String>,
    types: Option<Vec<String>>,
    start: Option<String>,
    multiple: Option<bool>,
) -> Result<Option<Vec<String>>, String> {
    blocking(move || {
        let esc = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
        let mut script = format!("set f to (choose file with prompt \"{}\"", esc(prompt.as_deref().unwrap_or("Choose a file")));
        if let Some(t) = types.filter(|t| !t.is_empty()) {
            let list: Vec<String> = t.iter().map(|x| format!("\"{}\"", esc(x.trim_start_matches('.')))).collect();
            script.push_str(&format!(" of type {{{}}}", list.join(", ")));
        }
        if let Some(st) = start.filter(|s| Path::new(s).is_dir()) {
            script.push_str(&format!(" default location (POSIX file \"{}\")", esc(&st)));
        }
        if multiple.unwrap_or(false) {
            script.push_str(" with multiple selections allowed");
        }
        script.push_str(")\nset out to \"\"\nif class of f is list then\nrepeat with x in f\nset out to out & POSIX path of x & linefeed\nend repeat\nelse\nset out to POSIX path of f\nend if\nreturn out");
        let out = std::process::Command::new("osascript").args(["-e", &script]).output().map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Ok(None);
        }
        let paths: Vec<String> = String::from_utf8_lossy(&out.stdout).lines().map(str::trim).filter(|l| !l.is_empty()).map(String::from).collect();
        Ok((!paths.is_empty()).then_some(paths))
    })
    .await
}

// ── Space usage ─────────────────────────────────────────────

#[derive(Serialize)]
pub struct UsageItem {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    pub files: u64,
}

/// The folder's children with their total sizes, biggest first. A folder's
/// size is what its files take on disk (allocated blocks, so sparse and
/// compressed files count honestly); links inside aren't counted or followed.
#[command]
pub async fn space_usage(path: String) -> Result<Vec<UsageItem>, String> {
    blocking(move || {
        let root = PathBuf::from(&path);
        let mut items: Vec<UsageItem> = fs::read_dir(&root)
            .map_err(|e| e.to_string())?
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                let m = fs::symlink_metadata(&p).ok()?;
                let is_dir = m.is_dir();
                let (size, files) = if is_dir { (0, 0) } else { (m.len(), 1) };
                Some(UsageItem { name: e.file_name().to_string_lossy().to_string(), path: s(&p), is_dir, size, files })
            })
            .collect();
        let dirs: Vec<usize> = (0..items.len()).filter(|&i| items[i].is_dir).collect();
        let roots: Vec<PathBuf> = dirs.iter().map(|&i| PathBuf::from(&items[i].path)).collect();
        let parts = crate::bulkdir::walk(
            &roots,
            &std::sync::atomic::AtomicBool::new(false),
            || vec![(0u64, 0u64); roots.len()],
            |acc, root, _, e| {
                use crate::bulkdir::Kind;
                match e.kind {
                    Kind::Dir => return true,
                    Kind::Symlink => {}
                    Kind::File | Kind::Other => {
                        acc[root].0 += e.alloc;
                        acc[root].1 += 1;
                    }
                }
                false
            },
        )
        .unwrap_or_default();
        for part in parts {
            for (&i, (size, files)) in dirs.iter().zip(part) {
                items[i].size += size;
                items[i].files += files;
            }
        }
        items.sort_by(|a, b| b.size.cmp(&a.size));
        Ok(items)
    })
    .await
}

// ── Large & old files ───────────────────────────────────────

#[derive(Serialize)]
pub struct FoundFile {
    pub path: String,
    pub size: u64,
    pub modified: u64,
    pub accessed: u64,
}

/// Files under `path` at least `min_mb` big and not modified for
/// `older_than_days` (0 = any age), biggest first.
#[command]
pub async fn find_large_old(path: String, min_mb: f64, older_than_days: u64, limit: Option<usize>) -> Result<Vec<FoundFile>, String> {
    blocking(move || {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let min = (min_mb.max(0.0) * 1024.0 * 1024.0) as u64;
        let cutoff = now.saturating_sub(older_than_days * 86_400);
        let limit = limit.unwrap_or(500);
        let biggest = |found: &mut Vec<FoundFile>| {
            found.sort_by(|a, b| b.size.cmp(&a.size));
            found.truncate(limit);
        };
        // Hidden files and folders are skipped; links aren't followed.
        let parts = crate::bulkdir::walk(
            &[PathBuf::from(&path)],
            &std::sync::atomic::AtomicBool::new(false),
            Vec::new,
            |found: &mut Vec<FoundFile>, _, dir, e| {
                if e.name.as_encoded_bytes().first() == Some(&b'.') {
                    return false;
                }
                if e.kind == crate::bulkdir::Kind::File && e.size >= min && (older_than_days == 0 || e.modified <= cutoff) {
                    found.push(FoundFile { path: s(&dir.join(&e.name)), size: e.size, modified: e.modified, accessed: e.accessed });
                    // Only the biggest `limit` can make the list, so don't hoard the rest.
                    if found.len() >= limit.max(64) * 4 {
                        biggest(found);
                    }
                }
                true
            },
        )
        .unwrap_or_default();
        let mut out: Vec<FoundFile> = parts.into_iter().flatten().collect();
        biggest(&mut out);
        Ok(out)
    })
    .await
}

// ── Sort into folders / flatten ─────────────────────────────

fn kind_folder(ext: &str) -> &'static str {
    match ext {
        "jpg" | "jpeg" | "png" | "gif" | "heic" | "heif" | "webp" | "avif" | "tif" | "tiff" | "bmp" | "svg" | "raw" | "cr2" | "nef" | "arw" | "dng" => "Images",
        "mp4" | "mov" | "mkv" | "avi" | "webm" | "m4v" | "wmv" | "flv" | "mpg" | "mpeg" | "3gp" => "Videos",
        "mp3" | "m4a" | "wav" | "flac" | "aac" | "ogg" | "aiff" | "wma" | "m4r" => "Audio",
        "pdf" => "PDFs",
        "doc" | "docx" | "txt" | "rtf" | "md" | "pages" | "odt" | "tex" => "Documents",
        "xls" | "xlsx" | "csv" | "numbers" | "ods" | "tsv" => "Spreadsheets",
        "ppt" | "pptx" | "key" | "odp" => "Presentations",
        "zip" | "rar" | "7z" | "tar" | "gz" | "tgz" | "bz2" | "xz" | "dmg" | "iso" => "Archives",
        "app" | "pkg" | "exe" | "msi" => "Apps & Installers",
        "js" | "ts" | "tsx" | "py" | "rs" | "go" | "java" | "c" | "cpp" | "h" | "swift" | "rb" | "php" | "sh" | "json" | "yaml" | "yml" | "html" | "css" | "xml" => "Code",
        "ttf" | "otf" | "woff" | "woff2" => "Fonts",
        _ => "Other",
    }
}

fn month_folder(secs: u64, by_year: bool) -> String {
    let dt = time::OffsetDateTime::from_unix_timestamp(secs as i64).unwrap_or(time::OffsetDateTime::UNIX_EPOCH);
    if by_year {
        dt.year().to_string()
    } else {
        format!("{}-{:02} {}", dt.year(), dt.month() as u8, dt.month())
    }
}

/// Plan moves for the folder's top-level files: by "type", "ext", "month"
/// or "year" (modified date). Returns (from, to) pairs.
fn plan_organize(root: &Path, by: &str) -> Result<Vec<(PathBuf, PathBuf)>, String> {
    let mut plan = Vec::new();
    let mut taken: HashMap<PathBuf, ()> = HashMap::new();
    for e in fs::read_dir(root).map_err(|e| e.to_string())?.flatten() {
        let p = e.path();
        let Ok(m) = fs::symlink_metadata(&p) else { continue };
        if !m.is_file() || is_hidden(&p) {
            continue;
        }
        let ext = p.extension().map(|x| x.to_string_lossy().to_lowercase()).unwrap_or_default();
        let folder = match by {
            "ext" => if ext.is_empty() { "No Extension".to_string() } else { ext.to_uppercase() },
            "month" => month_folder(mtime(&m), false),
            "year" => month_folder(mtime(&m), true),
            _ => kind_folder(&ext).to_string(),
        };
        let dir = root.join(&folder);
        let name = p.file_name().unwrap().to_string_lossy().to_string();
        let mut dest = dir.join(&name);
        if dest.exists() || taken.contains_key(&dest) {
            dest = unique_dest(&dir, &name);
            let mut n = 2;
            while taken.contains_key(&dest) {
                let stem = Path::new(&name).file_stem().map(|x| x.to_string_lossy().to_string()).unwrap_or_default();
                dest = dir.join(if ext.is_empty() { format!("{stem} {n}") } else { format!("{stem} {n}.{ext}") });
                n += 1;
            }
        }
        taken.insert(dest.clone(), ());
        plan.push((p, dest));
    }
    Ok(plan)
}

/// Plan moving every nested file up into `root` (unique names).
fn plan_flatten(root: &Path) -> Vec<(PathBuf, PathBuf)> {
    let mut files = Vec::new();
    let Ok(rd) = fs::read_dir(root) else { return vec![] };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() && !is_hidden(&p) && fs::symlink_metadata(&p).map(|m| !m.file_type().is_symlink()).unwrap_or(false) {
            walk_files(&p, &mut files, 1_000_000);
        }
    }
    let mut taken: HashMap<String, ()> = fs::read_dir(root)
        .map(|rd| rd.flatten().map(|e| (e.file_name().to_string_lossy().to_lowercase(), ())).collect())
        .unwrap_or_default();
    files
        .into_iter()
        .map(|(p, _)| {
            let name = p.file_name().unwrap().to_string_lossy().to_string();
            let stem = Path::new(&name).file_stem().map(|x| x.to_string_lossy().to_string()).unwrap_or_default();
            let ext = Path::new(&name).extension().map(|x| format!(".{}", x.to_string_lossy())).unwrap_or_default();
            let mut cand = name.clone();
            let mut n = 2;
            while taken.contains_key(&cand.to_lowercase()) {
                cand = format!("{stem} {n}{ext}");
                n += 1;
            }
            taken.insert(cand.to_lowercase(), ());
            (p.clone(), root.join(cand))
        })
        .collect()
}

fn remove_empty_dirs(dir: &Path, root: &Path) {
    if let Ok(rd) = fs::read_dir(dir) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() && fs::symlink_metadata(&p).map(|m| !m.file_type().is_symlink()).unwrap_or(false) {
                remove_empty_dirs(&p, root);
            }
        }
    }
    if dir != root {
        // Only succeeds when empty (a stray .DS_Store is removed first).
        let _ = fs::remove_file(dir.join(".DS_Store"));
        let _ = fs::remove_dir(dir);
    }
}

#[derive(Serialize)]
pub struct MovePlan {
    pub moves: Vec<(String, String)>,
}

/// Preview (apply = false) or perform a sort/flatten. Returns the moves so
/// the frontend can journal them as one undoable batch.
#[command]
pub async fn organize_folder(path: String, mode: String, apply: bool) -> Result<MovePlan, String> {
    blocking(move || {
        let root = PathBuf::from(&path);
        let plan = if mode == "flatten" { plan_flatten(&root) } else { plan_organize(&root, &mode)? };
        if apply {
            let mut done = Vec::new();
            for (from, to) in &plan {
                if let Some(parent) = to.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                if to.exists() {
                    continue;
                }
                crate::util::move_one(from, to)?;
                done.push((s(from), s(to)));
            }
            if mode == "flatten" {
                remove_empty_dirs(&root, &root);
            }
            return Ok(MovePlan { moves: done });
        }
        Ok(MovePlan { moves: plan.iter().map(|(a, b)| (s(a), s(b))).collect() })
    })
    .await
}

// ── Compare / sync folders ──────────────────────────────────

#[derive(Serialize, Default)]
pub struct FolderDiff {
    pub only_left: Vec<String>,
    pub only_right: Vec<String>,
    /// Same relative path, different size or content: (rel, left newer?)
    pub changed: Vec<(String, bool)>,
    pub same: usize,
}

fn rel_index(root: &Path) -> BTreeMap<String, fs::Metadata> {
    let mut files = Vec::new();
    walk_files(root, &mut files, 2_000_000);
    files
        .into_iter()
        .filter_map(|(p, m)| p.strip_prefix(root).ok().map(|r| (r.to_string_lossy().to_string(), m)))
        .collect()
}

fn same_content(a: &Path, b: &Path) -> bool {
    let (Ok(mut fa), Ok(mut fb)) = (fs::File::open(a), fs::File::open(b)) else { return false };
    let (mut ba, mut bb) = (vec![0u8; 64 * 1024], vec![0u8; 64 * 1024]);
    loop {
        let (Ok(na), Ok(nb)) = (fa.read(&mut ba), fb.read(&mut bb)) else { return false };
        if na != nb || ba[..na] != bb[..nb] {
            return false;
        }
        if na == 0 {
            return true;
        }
    }
}

#[command]
pub async fn compare_folders(left: String, right: String) -> Result<FolderDiff, String> {
    blocking(move || {
        let (l, r) = (PathBuf::from(&left), PathBuf::from(&right));
        let (li, ri) = (rel_index(&l), rel_index(&r));
        let mut d = FolderDiff::default();
        for (rel, lm) in &li {
            match ri.get(rel) {
                None => d.only_left.push(rel.clone()),
                Some(rm) => {
                    if lm.len() == rm.len() && (mtime(lm) == mtime(rm) || same_content(&l.join(rel), &r.join(rel))) {
                        d.same += 1;
                    } else {
                        d.changed.push((rel.clone(), mtime(lm) >= mtime(rm)));
                    }
                }
            }
        }
        d.only_right = ri.keys().filter(|k| !li.contains_key(*k)).cloned().collect();
        Ok(d)
    })
    .await
}

/// Copy `rels` from `from` into `to` (creating folders, overwriting the
/// changed ones after moving the old copy to the Trash).
#[command]
pub async fn sync_copy(from: String, to: String, rels: Vec<String>) -> Result<Vec<String>, String> {
    blocking(move || {
        let (f, t) = (PathBuf::from(&from), PathBuf::from(&to));
        let mut created = Vec::new();
        for rel in rels {
            if rel.contains("..") {
                continue;
            }
            let (src, dst) = (f.join(&rel), t.join(&rel));
            if let Some(p) = dst.parent() {
                fs::create_dir_all(p).map_err(|e| e.to_string())?;
            }
            if dst.exists() {
                trash::delete(&dst).map_err(|e| format!("couldn't replace {rel}: {e}"))?;
            }
            fs::copy(&src, &dst).map_err(|e| format!("{rel}: {e}"))?;
            if let Ok(m) = fs::metadata(&src) {
                if let Ok(mt) = m.modified() {
                    let _ = fs::File::options().write(true).open(&dst).and_then(|fh| fh.set_modified(mt));
                }
            }
            created.push(s(&dst));
        }
        Ok(created)
    })
    .await
}

// ── File list export ────────────────────────────────────────

fn csv_field(v: &str) -> String {
    if v.contains([',', '"', '\n']) { format!("\"{}\"", v.replace('"', "\"\"")) } else { v.to_string() }
}

#[command]
pub async fn export_file_list(path: String, recursive: bool, format: String) -> Result<String, String> {
    blocking(move || {
        let root = PathBuf::from(&path);
        let mut files: Vec<(PathBuf, fs::Metadata)> = Vec::new();
        if recursive {
            walk_files(&root, &mut files, 1_000_000);
        } else {
            for e in fs::read_dir(&root).map_err(|e| e.to_string())?.flatten() {
                if let Ok(m) = e.metadata() {
                    if !is_hidden(&e.path()) {
                        files.push((e.path(), m));
                    }
                }
            }
        }
        files.sort_by(|a, b| a.0.cmp(&b.0));
        let folder = root.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "Folder".into());
        let fmt_date = |secs: u64| {
            let dt = time::OffsetDateTime::from_unix_timestamp(secs as i64).unwrap_or(time::OffsetDateTime::UNIX_EPOCH);
            format!("{}-{:02}-{:02} {:02}:{:02}", dt.year(), dt.month() as u8, dt.day(), dt.hour(), dt.minute())
        };
        let (ext, body) = if format == "csv" {
            let mut out = String::from("Name,Path,Kind,Size (bytes),Modified\n");
            for (p, m) in &files {
                let rel = p.strip_prefix(&root).map(|r| r.to_string_lossy().to_string()).unwrap_or_default();
                let kind = if m.is_dir() { "Folder".to_string() } else { p.extension().map(|e| e.to_string_lossy().to_uppercase()).unwrap_or_default() };
                out.push_str(&format!(
                    "{},{},{},{},{}\n",
                    csv_field(&p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()),
                    csv_field(&rel), csv_field(&kind), if m.is_dir() { 0 } else { m.len() }, fmt_date(mtime(m))
                ));
            }
            ("csv", out)
        } else {
            let mut out = String::new();
            for (p, m) in &files {
                let rel = p.strip_prefix(&root).map(|r| r.to_string_lossy().to_string()).unwrap_or_default();
                out.push_str(&rel);
                if m.is_dir() {
                    out.push('/');
                }
                out.push('\n');
            }
            ("txt", out)
        };
        let dest = unique_dest(&root, &format!("{folder} file list.{ext}"));
        fs::write(&dest, body).map_err(|e| e.to_string())?;
        Ok(s(&dest))
    })
    .await
}

// ── Split / join ────────────────────────────────────────────

#[command]
pub async fn split_file(path: String, part_mb: f64) -> Result<Vec<String>, String> {
    blocking(move || {
        let src = PathBuf::from(&path);
        let size = fs::metadata(&src).map_err(|e| e.to_string())?.len();
        let part = (part_mb * 1024.0 * 1024.0) as u64;
        if part < 1024 {
            return Err("parts must be at least 1 KB".into());
        }
        if size <= part {
            return Err("the file is already smaller than one part".into());
        }
        let mut f = fs::File::open(&src).map_err(|e| e.to_string())?;
        let dir = src.parent().unwrap_or(&src).to_path_buf();
        let name = src.file_name().unwrap().to_string_lossy().to_string();
        let mut out = Vec::new();
        let mut buf = vec![0u8; 1024 * 1024];
        let mut idx = 1;
        loop {
            let dest = dir.join(format!("{name}.{idx:03}"));
            if dest.exists() {
                return Err(format!("\"{}\" already exists", dest.display()));
            }
            let mut w = fs::File::create(&dest).map_err(|e| e.to_string())?;
            let mut written = 0u64;
            while written < part {
                let want = buf.len().min((part - written) as usize);
                let n = f.read(&mut buf[..want]).map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                w.write_all(&buf[..n]).map_err(|e| e.to_string())?;
                written += n as u64;
            }
            if written == 0 {
                drop(w);
                let _ = fs::remove_file(&dest);
                break;
            }
            out.push(s(&dest));
            idx += 1;
        }
        Ok(out)
    })
    .await
}

/// Rebuild "name.ext" from "name.ext.001", ".002", …
#[command]
pub async fn join_parts(path: String) -> Result<String, String> {
    blocking(move || {
        let first = PathBuf::from(&path);
        let name = first.file_name().unwrap().to_string_lossy().to_string();
        let (base, num) = name.rsplit_once('.').ok_or("pick the .001 part")?;
        if num.len() != 3 || num.parse::<u32>().is_err() {
            return Err("pick the .001 part".into());
        }
        let dir = first.parent().unwrap_or(&first).to_path_buf();
        let dest = unique_dest(&dir, base);
        let mut w = fs::File::create(&dest).map_err(|e| e.to_string())?;
        let mut i = 1;
        loop {
            let part = dir.join(format!("{base}.{i:03}"));
            if !part.exists() {
                break;
            }
            let mut r = fs::File::open(&part).map_err(|e| e.to_string())?;
            std::io::copy(&mut r, &mut w).map_err(|e| e.to_string())?;
            i += 1;
        }
        if i == 1 {
            drop(w);
            let _ = fs::remove_file(&dest);
            return Err("no parts found".into());
        }
        Ok(s(&dest))
    })
    .await
}

// ── Alias / symlink ─────────────────────────────────────────

#[command]
pub async fn make_link(path: String, kind: String) -> Result<String, String> {
    blocking(move || {
        let src = PathBuf::from(&path);
        let dir = src.parent().unwrap_or(&src).to_path_buf();
        let name = src.file_name().unwrap().to_string_lossy().to_string();
        let dest = unique_dest(&dir, &format!("{name} {}", if kind == "symlink" { "link" } else { "alias" }));
        if kind == "symlink" {
            #[cfg(unix)]
            std::os::unix::fs::symlink(&src, &dest).map_err(|e| e.to_string())?;
        } else {
            imp::make_alias(&src, &dest)?;
        }
        Ok(s(&dest))
    })
    .await
}

// ── Tags ────────────────────────────────────────────────────

/// Finder's colour tags, as stored ("Name\nN").
pub const TAG_COLORS: [(&str, u8); 7] = [("Red", 6), ("Orange", 7), ("Yellow", 5), ("Green", 2), ("Blue", 4), ("Purple", 3), ("Gray", 1)];

/// Tag names on a file (colour index stripped).
pub fn read_tags(path: &Path) -> Vec<String> {
    imp::read_tag_xattr(path)
        .and_then(|bytes| plist::from_bytes::<Vec<String>>(&bytes).ok())
        .map(|v| v.into_iter().map(|t| t.split('\n').next().unwrap_or("").to_string()).filter(|t| !t.is_empty()).collect())
        .unwrap_or_default()
}

pub(crate) fn write_tags(path: &Path, tags: &[String]) -> Result<(), String> {
    let encoded: Vec<String> = tags
        .iter()
        .map(|t| match TAG_COLORS.iter().find(|(n, _)| n == t) {
            Some((n, c)) => format!("{n}\n{c}"),
            None => t.clone(),
        })
        .collect();
    let mut buf = Vec::new();
    plist::to_writer_binary(&mut buf, &encoded).map_err(|e| e.to_string())?;
    imp::write_tag_xattr(path, if tags.is_empty() { None } else { Some(&buf) })
}

/// Toggle a tag on every path (added to all when any lacks it, else removed).
#[command]
pub async fn toggle_tag(paths: Vec<String>, tag: String) -> Result<bool, String> {
    blocking(move || {
        let add = paths.iter().any(|p| !read_tags(Path::new(p)).contains(&tag));
        for p in &paths {
            let mut tags = read_tags(Path::new(p));
            tags.retain(|t| t != &tag);
            if add {
                tags.push(tag.clone());
            }
            write_tags(Path::new(p), &tags)?;
        }
        Ok(add)
    })
    .await
}

/// Add tags to files, keeping the ones they already have. Returns (file,
/// tags before, tags after) for each file that changed, for undo.
pub fn add_tags_sync(items: &[(String, Vec<String>)]) -> Result<Vec<(String, Vec<String>, Vec<String>)>, String> {
    let mut changed = Vec::new();
    let mut errs = Vec::new();
    for (p, add) in items {
        let before = read_tags(Path::new(p));
        let mut after = before.clone();
        for t in add.iter().map(|t| t.trim()).filter(|t| !t.is_empty()) {
            if !after.iter().any(|x| x.eq_ignore_ascii_case(t)) {
                after.push(t.to_string());
            }
        }
        if after == before {
            continue;
        }
        match write_tags(Path::new(p), &after) {
            Ok(()) => changed.push((p.clone(), before, after)),
            Err(e) => errs.push(format!("{}: {e}", Path::new(p).file_name().unwrap_or_default().to_string_lossy())),
        }
    }
    if changed.is_empty() && !errs.is_empty() {
        return Err(errs.join("; "));
    }
    Ok(changed)
}

#[command]
pub async fn add_tags(items: Vec<(String, Vec<String>)>) -> Result<Vec<(String, Vec<String>, Vec<String>)>, String> {
    blocking(move || add_tags_sync(&items)).await
}

#[command]
pub async fn clear_tags(paths: Vec<String>) -> Result<(), String> {
    blocking(move || paths.iter().try_for_each(|p| write_tags(Path::new(p), &[]))).await
}

// ── Dates ───────────────────────────────────────────────────

#[command]
pub async fn set_file_dates(paths: Vec<String>, modified: Option<i64>, created: Option<i64>) -> Result<(), String> {
    blocking(move || {
        for p in &paths {
            let path = Path::new(p);
            if let Some(m) = modified {
                let t = UNIX_EPOCH + std::time::Duration::from_secs(m.max(0) as u64);
                fs::File::options()
                    .write(true)
                    .open(path)
                    .or_else(|_| fs::File::open(path))
                    .and_then(|f| f.set_modified(t))
                    .map_err(|e| format!("{}: {e}", path.display()))?;
            }
            if let Some(c) = created {
                imp::set_created(path, c)?;
            }
        }
        Ok(())
    })
    .await
}

// ── Encrypted disk image ────────────────────────────────────

#[command]
pub async fn encrypt_to_dmg(paths: Vec<String>, password: String, name: String) -> Result<String, String> {
    blocking(move || {
        if password.len() < 4 {
            return Err("use a password of at least 4 characters".into());
        }
        let first = PathBuf::from(paths.first().ok_or("nothing selected")?);
        let dir = first.parent().unwrap_or(&first).to_path_buf();
        let vol = if name.trim().is_empty() { "Encrypted".to_string() } else { name.trim().replace('/', "-") };
        let dest = unique_dest(&dir, &format!("{vol}.dmg"));
        // hdiutil takes one -srcfolder per item; a lone file goes via a temp folder.
        let staging;
        let mut args: Vec<String> = vec!["create".into(), "-encryption".into(), "AES-256".into(), "-stdinpass".into(),
            "-volname".into(), vol.clone(), "-fs".into(), "APFS".into(), "-format".into(), "UDZO".into()];
        if paths.len() == 1 && first.is_dir() {
            args.extend(["-srcfolder".into(), s(&first)]);
        } else {
            staging = std::env::temp_dir().join(format!("fm-dmg-{}", std::process::id()));
            let _ = fs::remove_dir_all(&staging);
            fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
            for p in &paths {
                let src = Path::new(p);
                crate::util::copy_recursive(src, &staging.join(src.file_name().unwrap())).map_err(|e| e.to_string())?;
            }
            args.extend(["-srcfolder".into(), s(&staging)]);
        }
        args.push(s(&dest));
        let mut child = std::process::Command::new("hdiutil")
            .args(&args)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .map_err(|e| format!("cannot run hdiutil: {e}"))?;
        child.stdin.take().unwrap().write_all(password.as_bytes()).map_err(|e| e.to_string())?;
        let out = child.wait_with_output().map_err(|e| e.to_string())?;
        let _ = fs::remove_dir_all(std::env::temp_dir().join(format!("fm-dmg-{}", std::process::id())));
        if !out.status.success() {
            return Err(format!("hdiutil: {}", String::from_utf8_lossy(&out.stderr).trim()));
        }
        Ok(s(&dest))
    })
    .await
}

// ── Quarantine ──────────────────────────────────────────────

/// Clear the download quarantine flag — the fix for "app is damaged and
/// can't be opened" on apps from outside the App Store.
#[command]
pub async fn remove_quarantine(paths: Vec<String>) -> Result<usize, String> {
    blocking(move || {
        let mut n = 0;
        for p in &paths {
            let out = std::process::Command::new("xattr")
                .args(["-dr", "com.apple.quarantine"])
                .arg(p)
                .output()
                .map_err(|e| e.to_string())?;
            if out.status.success() {
                n += 1;
            } else {
                return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
            }
        }
        Ok(n)
    })
    .await
}

/// Does any path carry the quarantine flag?
#[command]
pub fn is_quarantined(paths: Vec<String>) -> bool {
    paths.iter().any(|p| imp::has_xattr(Path::new(p), "com.apple.quarantine"))
}

#[cfg(target_os = "macos")]
mod imp {
    use super::*;
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    const TAG_ATTR: &str = "com.apple.metadata:_kMDItemUserTags";

    fn cpath(p: &Path) -> Option<CString> {
        CString::new(p.as_os_str().as_bytes()).ok()
    }

    pub fn has_xattr(p: &Path, name: &str) -> bool {
        let (Some(cp), Ok(cn)) = (cpath(p), CString::new(name)) else { return false };
        unsafe { libc::getxattr(cp.as_ptr(), cn.as_ptr(), std::ptr::null_mut(), 0, 0, libc::XATTR_NOFOLLOW) >= 0 }
    }

    pub fn read_tag_xattr(p: &Path) -> Option<Vec<u8>> {
        let cp = cpath(p)?;
        let cn = CString::new(TAG_ATTR).ok()?;
        let len = unsafe { libc::getxattr(cp.as_ptr(), cn.as_ptr(), std::ptr::null_mut(), 0, 0, libc::XATTR_NOFOLLOW) };
        if len <= 0 {
            return None;
        }
        let mut buf = vec![0u8; len as usize];
        let got = unsafe { libc::getxattr(cp.as_ptr(), cn.as_ptr(), buf.as_mut_ptr() as *mut _, buf.len(), 0, libc::XATTR_NOFOLLOW) };
        if got <= 0 {
            return None;
        }
        buf.truncate(got as usize);
        Some(buf)
    }

    pub fn write_tag_xattr(p: &Path, data: Option<&[u8]>) -> Result<(), String> {
        let cp = cpath(p).ok_or("bad path")?;
        let cn = CString::new(TAG_ATTR).unwrap();
        let r = unsafe {
            match data {
                Some(d) => libc::setxattr(cp.as_ptr(), cn.as_ptr(), d.as_ptr() as *const _, d.len(), 0, libc::XATTR_NOFOLLOW),
                None => {
                    let r = libc::removexattr(cp.as_ptr(), cn.as_ptr(), libc::XATTR_NOFOLLOW);
                    if r != 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ENOATTR) { 0 } else { r }
                }
            }
        };
        if r == 0 { Ok(()) } else { Err(format!("{}: {}", p.display(), std::io::Error::last_os_error())) }
    }

    /// Set the birth time via setattrlist(ATTR_CMN_CRTIME).
    pub fn set_created(p: &Path, secs: i64) -> Result<(), String> {
        #[repr(C)]
        struct AttrList { bitmapcount: u16, reserved: u16, commonattr: u32, volattr: u32, dirattr: u32, fileattr: u32, forkattr: u32 }
        const ATTR_BIT_MAP_COUNT: u16 = 5;
        const ATTR_CMN_CRTIME: u32 = 0x0000_0200;
        let cp = cpath(p).ok_or("bad path")?;
        let mut list = AttrList { bitmapcount: ATTR_BIT_MAP_COUNT, reserved: 0, commonattr: ATTR_CMN_CRTIME, volattr: 0, dirattr: 0, fileattr: 0, forkattr: 0 };
        let mut ts = libc::timespec { tv_sec: secs, tv_nsec: 0 };
        let r = unsafe {
            libc::setattrlist(cp.as_ptr(), &mut list as *mut _ as *mut libc::c_void, &mut ts as *mut _ as *mut libc::c_void,
                std::mem::size_of::<libc::timespec>(), 0)
        };
        if r == 0 { Ok(()) } else { Err(format!("{}: {}", p.display(), std::io::Error::last_os_error())) }
    }

    /// A real Finder alias (bookmark file), no Finder scripting needed.
    pub fn make_alias(src: &Path, dest: &Path) -> Result<(), String> {
        use objc2_foundation::{NSString, NSURLBookmarkCreationOptions, NSURL};
        objc2::rc::autoreleasepool(|_| {
            let target = NSURL::fileURLWithPath(&NSString::from_str(&src.to_string_lossy()));
            let out = NSURL::fileURLWithPath(&NSString::from_str(&dest.to_string_lossy()));
            let data = target
                .bookmarkDataWithOptions_includingResourceValuesForKeys_relativeToURL_error(
                    NSURLBookmarkCreationOptions::SuitableForBookmarkFile,
                    None,
                    None,
                )
                .map_err(|e| format!("couldn't make alias: {}", e.localizedDescription()))?;
            NSURL::writeBookmarkData_toURL_options_error(&data, &out, 0)
                .map_err(|e| format!("couldn't write alias: {}", e.localizedDescription()))
        })
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use super::*;
    pub fn has_xattr(_: &Path, _: &str) -> bool { false }
    pub fn read_tag_xattr(_: &Path) -> Option<Vec<u8>> { None }
    pub fn write_tag_xattr(_: &Path, _: Option<&[u8]>) -> Result<(), String> { Err("tags need macOS".into()) }
    pub fn set_created(_: &Path, _: i64) -> Result<(), String> { Err("needs macOS".into()) }
    pub fn make_alias(_: &Path, _: &Path) -> Result<(), String> { Err("aliases need macOS".into()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn space_usage_totals_each_child_by_disk_use() {
        use std::os::unix::fs::MetadataExt;
        let d = tempfile::tempdir().unwrap();
        let p = d.path();
        fs::create_dir_all(p.join("big/inner")).unwrap();
        fs::create_dir_all(p.join("small")).unwrap();
        fs::write(p.join("big/a.bin"), vec![1u8; 200_000]).unwrap();
        fs::write(p.join("big/inner/b.bin"), vec![2u8; 90_000]).unwrap();
        fs::write(p.join("big/inner/.hidden"), b"counts too").unwrap();
        fs::write(p.join("small/c.txt"), b"tiny").unwrap();
        fs::write(p.join("loose.txt"), vec![3u8; 5000]).unwrap();
        // A link inside is neither counted nor followed.
        std::os::unix::fs::symlink(p.join("big"), p.join("small/to-big")).unwrap();
        let disk = |rel: &str| fs::metadata(p.join(rel)).unwrap().blocks() * 512;

        let items = tauri::async_runtime::block_on(space_usage(s(p))).unwrap();
        let names: Vec<&str> = items.iter().map(|i| i.name.as_str()).collect();
        assert_eq!(names, ["big", "loose.txt", "small"], "biggest first");
        assert_eq!((items[0].size, items[0].files), (disk("big/a.bin") + disk("big/inner/b.bin") + disk("big/inner/.hidden"), 3));
        assert_eq!((items[1].size, items[1].files, items[1].is_dir), (5000, 1, false));
        assert_eq!((items[2].size, items[2].files), (disk("small/c.txt"), 1));
    }

    #[test]
    fn find_large_old_keeps_the_biggest_visible_files() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path();
        fs::create_dir_all(p.join("a/b")).unwrap();
        fs::create_dir_all(p.join(".secret")).unwrap();
        // More matches than the walk keeps per thread before trimming.
        for i in 0..700u64 {
            fs::File::create(p.join(format!("a/f{i}"))).unwrap().set_len(1000 + i).unwrap();
        }
        fs::File::create(p.join("a/b/huge")).unwrap().set_len(5 << 20).unwrap();
        fs::File::create(p.join(".secret/huger")).unwrap().set_len(9 << 20).unwrap();
        fs::File::create(p.join(".hidden-huge")).unwrap().set_len(9 << 20).unwrap();

        let found = tauri::async_runtime::block_on(find_large_old(s(p), 0.0, 0, Some(3))).unwrap();
        let names: Vec<String> = found.iter().map(|f| Path::new(&f.path).file_name().unwrap().to_string_lossy().to_string()).collect();
        assert_eq!(names, ["huge", "f699", "f698"]);
        assert_eq!(found[0].size, 5 << 20);
        assert!(found[0].modified > 0);

        let big = tauri::async_runtime::block_on(find_large_old(s(p), 1.0, 0, None)).unwrap();
        assert_eq!(big.len(), 1, "only files of at least 1 MB");
        let old = tauri::async_runtime::block_on(find_large_old(s(p), 0.0, 30, None)).unwrap();
        assert!(old.is_empty(), "everything here was just modified");
    }

    #[test]
    fn organize_and_flatten_plans() {
        let d = tempfile::tempdir().unwrap();
        for f in ["a.jpg", "b.pdf", "c.mp3", "d"] {
            fs::write(d.path().join(f), b"x").unwrap();
        }
        let plan = plan_organize(d.path(), "type").unwrap();
        let to: Vec<String> = plan.iter().map(|(_, t)| t.parent().unwrap().file_name().unwrap().to_string_lossy().to_string()).collect();
        assert!(to.contains(&"Images".to_string()) && to.contains(&"PDFs".to_string()) && to.contains(&"Audio".to_string()) && to.contains(&"Other".to_string()));

        let nested = d.path().join("x/y");
        fs::create_dir_all(&nested).unwrap();
        fs::write(nested.join("a.jpg"), b"y").unwrap();
        let flat = plan_flatten(d.path());
        assert_eq!(flat.len(), 1);
        assert_eq!(flat[0].1.file_name().unwrap(), "a 2.jpg");
    }

    #[test]
    fn split_and_join_round_trip() {
        let d = tempfile::tempdir().unwrap();
        let src = d.path().join("big.bin");
        let data: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
        fs::write(&src, &data).unwrap();
        let rt = tauri::async_runtime::block_on(async {
            let parts = split_file(s(&src), 0.1).await.unwrap();
            assert_eq!(parts.len(), 3);
            fs::remove_file(&src).unwrap();
            join_parts(parts[0].clone()).await.unwrap()
        });
        assert_eq!(fs::read(rt).unwrap(), data);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn tags_dates_alias() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("t.txt");
        fs::write(&f, b"x").unwrap();
        write_tags(&f, &["Red".into(), "Work".into()]).unwrap();
        assert_eq!(read_tags(&f), vec!["Red".to_string(), "Work".to_string()]);
        write_tags(&f, &[]).unwrap();
        assert!(read_tags(&f).is_empty());

        imp::set_created(&f, 946_684_800).unwrap(); // 2000-01-01
        let created = fs::metadata(&f).unwrap().created().unwrap().duration_since(UNIX_EPOCH).unwrap().as_secs();
        assert_eq!(created, 946_684_800);

        let alias = d.path().join("t alias");
        imp::make_alias(&f, &alias).unwrap();
        assert!(alias.exists());
    }

    #[test]
    fn compare_detects_changes() {
        let (a, b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        fs::write(a.path().join("same.txt"), b"1").unwrap();
        fs::write(b.path().join("same.txt"), b"1").unwrap();
        fs::write(a.path().join("diff.txt"), b"12").unwrap();
        fs::write(b.path().join("diff.txt"), b"1").unwrap();
        fs::write(a.path().join("left.txt"), b"1").unwrap();
        fs::write(b.path().join("right.txt"), b"1").unwrap();
        let d = tauri::async_runtime::block_on(compare_folders(s(a.path()), s(b.path()))).unwrap();
        assert_eq!(d.only_left, vec!["left.txt"]);
        assert_eq!(d.only_right, vec!["right.txt"]);
        assert_eq!(d.changed.len(), 1);
        assert_eq!(d.same, 1);
    }
}
