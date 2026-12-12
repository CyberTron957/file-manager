//! Archive support: browse .zip/.tar(.gz) as folders, compress, extract.
//!
//! Listing reads archive indexes directly (zip crate / tar crate) so entering
//! an archive is instant. Compression is written in-process with the zip
//! crate — `ditto` can't archive multiple sources, and doing it ourselves
//! preserves unix permissions, mtimes and symlinks while surfacing real
//! errors. Extraction shells out — `ditto` for zip (Finder's own engine,
//! preserves macOS metadata) and `tar` for tarballs, whose bsdtar build
//! auto-detects gz/bz2/xz compression.

use crate::models::{DirListing, FileEntry};
use flate2::read::GzDecoder;
use std::collections::HashSet;
use std::fs;
use std::io::BufReader;
use std::path::{Component, Path, PathBuf};
use std::process::Command;

/// Extensions that can be *navigated into* as virtual folders.
fn is_browsable_archive(name: &str) -> bool {
    let lower = name.to_lowercase();
    lower.ends_with(".zip")
        || lower.ends_with(".tar")
        || lower.ends_with(".tar.gz")
        || lower.ends_with(".tgz")
}

/// Anything we can extract, even if not browsable.
fn is_extractable(name: &str) -> bool {
    let lower = name.to_lowercase();
    is_browsable_archive(&lower)
        || lower.ends_with(".tar.bz2")
        || lower.ends_with(".tbz2")
        || lower.ends_with(".tar.xz")
        || lower.ends_with(".txz")
}

/// If `path` points inside an archive (`/a/b.zip/inner`), returns the
/// archive's real path and the inner prefix ("" at the archive root).
pub fn split_archive_path(path: &str) -> Option<(PathBuf, String)> {
    let p = Path::new(path);
    let mut cur = PathBuf::new();
    for comp in p.components() {
        cur.push(comp.as_os_str());
        let name = match comp {
            Component::Normal(n) => n.to_string_lossy(),
            _ => continue,
        };
        if is_browsable_archive(&name) && cur.is_file() {
            let inner = p
                .strip_prefix(&cur)
                .map(|r| r.to_string_lossy().to_string())
                .unwrap_or_default();
            return Some((cur, inner));
        }
    }
    None
}

/// DOS-style (y/m/d h:m:s) → unix seconds. Good enough for display.
/// Seconds east of UTC at `secs` in this Mac's time zone, daylight saving
/// included. ZIP stores local wall-clock times with no zone, which is how
/// Finder, `ditto` and every other unzipper read them.
fn local_offset(secs: i64) -> i64 {
    #[cfg(unix)]
    unsafe {
        let t = secs as libc::time_t;
        let mut tm: libc::tm = std::mem::zeroed();
        if !libc::localtime_r(&t, &mut tm).is_null() {
            return tm.tm_gmtoff as i64;
        }
    }
    let _ = secs;
    0
}

/// A ZIP member's local wall-clock time as a real Unix timestamp.
fn zip_local_to_unix(y: u16, mo: u8, d: u8, h: u8, mi: u8, s: u8) -> u64 {
    let wall = dos_to_unix(y, mo, d, h, mi, s) as i64;
    (wall - local_offset(wall)).max(0) as u64
}

fn dos_to_unix(y: u16, mo: u8, d: u8, h: u8, mi: u8, s: u8) -> u64 {
    // days-from-civil (Howard Hinnant's algorithm)
    let y = y as i64 - if mo <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = ((mo as i64) + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    (days * 86400 + h as i64 * 3600 + mi as i64 * 60 + s as i64).max(0) as u64
}

fn make_entry(name: String, path: String, is_dir: bool, size: u64, modified: u64) -> FileEntry {
    let ext = if is_dir {
        String::new()
    } else {
        Path::new(&name)
            .extension()
            .unwrap_or_default()
            .to_string_lossy()
            .to_lowercase()
    };
    FileEntry {
        name,
        path,
        is_dir,
        size,
        modified,
        created: modified,
        added: 0,
        opened: 0,
        ext,
        is_hidden: false,
        is_symlink: false,
        tags: Vec::new(),
    }
}

/// Collects the immediate children of `inner` from a flat member list.
/// `members` yields (relative_name, is_dir, size, mtime) for every member.
fn collect_level(
    members: Vec<(String, bool, u64, u64)>,
    inner: &str,
    display_path: &str,
) -> DirListing {
    let prefix = if inner.is_empty() {
        String::new()
    } else {
        format!("{inner}/")
    };
    let mut entries = Vec::new();
    let mut seen_dirs: HashSet<String> = HashSet::new();

    for (name, is_dir, size, modified) in members {
        let rest = match name.strip_prefix(&prefix) {
            Some(r) if !r.is_empty() => r,
            _ => continue,
        };
        let first = rest.split('/').next().unwrap_or_default();
        if first.is_empty() {
            continue;
        }
        let deeper = rest.contains('/');
        let child_path = format!("{}/{}", display_path.trim_end_matches('/'), first);
        if deeper || is_dir {
            // Only surfaces each directory once, however many members sit below it.
            if seen_dirs.insert(first.to_string()) {
                entries.push(make_entry(first.to_string(), child_path, true, 0, modified));
            }
        } else {
            entries.push(make_entry(first.to_string(), child_path, false, size, modified));
        }
    }

    entries.sort_by(|a, b| {
        if a.is_dir != b.is_dir {
            return b.is_dir.cmp(&a.is_dir);
        }
        a.name.to_lowercase().cmp(&b.name.to_lowercase())
    });

    DirListing {
        path: display_path.to_string(),
        entries,
    }
}

/// (name, is_dir, uncompressed size, mtime) for every member of a zip.
fn zip_members(archive: &Path) -> Result<Vec<(String, bool, u64, u64)>, String> {
    let f = fs::File::open(archive).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipArchive::new(BufReader::new(f)).map_err(|e| e.to_string())?;

    let mut members = Vec::with_capacity(zip.len());
    for i in 0..zip.len() {
        let zf = match zip.by_index(i) {
            Ok(zf) => zf,
            Err(_) => continue,
        };
        let name = zf.name().trim_end_matches('/').to_string();
        if name.is_empty() {
            continue;
        }
        let mtime = zf
            .last_modified()
            .map(|dt| {
                zip_local_to_unix(
                    dt.year(),
                    dt.month(),
                    dt.day(),
                    dt.hour(),
                    dt.minute(),
                    dt.second(),
                )
            })
            .unwrap_or(0);
        members.push((name, zf.is_dir(), zf.size(), mtime));
    }
    Ok(members)
}

fn list_zip(archive: &Path, inner: &str, display_path: &str) -> Result<DirListing, String> {
    Ok(collect_level(zip_members(archive)?, inner, display_path))
}

fn tar_members(archive: &Path) -> Result<Vec<(String, bool, u64, u64)>, String> {
    let f = fs::File::open(archive).map_err(|e| e.to_string())?;
    let lower = archive.to_string_lossy().to_lowercase();
    let mut members = Vec::new();

    let mut read_entries = |ar: &mut tar::Archive<Box<dyn std::io::Read>>| -> Result<(), String> {
        for entry in ar.entries().map_err(|e| e.to_string())?.flatten() {
            let name = entry
                .path()
                .map(|p| p.to_string_lossy().trim_end_matches('/').to_string())
                .unwrap_or_default();
            if name.is_empty() {
                continue;
            }
            let header = entry.header();
            members.push((
                name,
                header.entry_type().is_dir(),
                header.size().unwrap_or(0),
                header.mtime().unwrap_or(0),
            ));
        }
        Ok(())
    };

    if lower.ends_with(".tar.gz") || lower.ends_with(".tgz") {
        let mut ar = tar::Archive::new(Box::new(GzDecoder::new(f)) as Box<dyn std::io::Read>);
        read_entries(&mut ar)?;
    } else {
        let mut ar = tar::Archive::new(Box::new(f) as Box<dyn std::io::Read>);
        read_entries(&mut ar)?;
    }
    Ok(members)
}

fn list_tar(archive: &Path, inner: &str, display_path: &str) -> Result<DirListing, String> {
    Ok(collect_level(tar_members(archive)?, inner, display_path))
}

/// Lists an archive path (`/x/a.zip` or `/x/a.zip/sub/dir`) as a directory.
/// Called from `list_directory` before the real-filesystem checks.
pub fn list_archive_listing(display_path: &str, show_hidden: bool) -> Result<DirListing, String> {
    let (archive, inner) = split_archive_path(display_path)
        .ok_or_else(|| format!("Not inside an archive: {display_path}"))?;

    let listing = if archive.to_string_lossy().to_lowercase().ends_with(".zip") {
        list_zip(&archive, &inner, display_path)?
    } else {
        list_tar(&archive, &inner, display_path)?
    };

    Ok(DirListing {
        path: listing.path,
        entries: listing
            .entries
            .into_iter()
            .filter(|e| show_hidden || !e.is_hidden)
            .collect(),
    })
}

// ── Compression ────────────────────────────────────────────

/// Formats that are compressed already: deflating them again takes most of
/// a zip's time (a 265 MB video: 9 s) and saves well under 1%, so they're
/// stored as they are. Office files aren't here: they often hold
/// uncompressed parts and shrink by a fifth.
const STORED_EXTS: &[&str] = &[
    "jpg", "jpeg", "png", "gif", "webp", "heic", "heif", "avif", "mp4", "mov", "m4v", "mkv", "webm", "mp3",
    "m4a", "aac", "ogg", "oga", "opus", "flac", "zip", "gz", "tgz", "bz2", "xz", "7z", "rar", "zst", "woff2",
];

fn already_compressed(name: &str) -> bool {
    Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| STORED_EXTS.iter().any(|x| x.eq_ignore_ascii_case(e)))
}

/// Builds per-entry zip options for the entry called `name`: deflate at
/// `level` (None = default) unless it's compressed already, unix mode
/// bits, mtime, the >4 GB flag, and optional AES-256 encryption.
fn zip_options<'k>(
    name: &str,
    meta: &fs::Metadata,
    level: Option<i64>,
    password: Option<&'k str>,
) -> zip::write::FileOptions<'k, ()> {
    let mut opts = zip::write::FileOptions::default().large_file(meta.len() > u32::MAX as u64);
    opts = if meta.is_file() && already_compressed(name) {
        opts.compression_method(zip::CompressionMethod::Stored)
    } else {
        opts.compression_method(zip::CompressionMethod::Deflated).compression_level(level)
    };
    if let Some(pw) = password.filter(|p| !p.is_empty()) {
        opts = opts.with_aes_encryption(zip::AesMode::Aes256, pw);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        opts = opts.unix_permissions(meta.mode() & 0o777);
    }
    if let Ok(mtime) = meta.modified() {
        // Store the local clock time (see `local_offset`); writing UTC made
        // unzipped files 5½ hours off in India.
        let utc = time::OffsetDateTime::from(mtime);
        let secs = utc.unix_timestamp();
        let odt = time::OffsetDateTime::from_unix_timestamp(secs + local_offset(secs)).unwrap_or(utc);
        let pdt = time::PrimitiveDateTime::new(odt.date(), odt.time());
        if let Ok(dt) = zip::DateTime::try_from(pdt) {
            opts = opts.last_modified_time(dt);
        }
    }
    opts
}

/// What goes into an archive besides the selected items themselves: the
/// groups to leave out (see `packfilter`) and an optional archive name.
#[derive(Default)]
pub struct Pack {
    pub skip: HashSet<String>,
    pub name: Option<String>,
}

impl Pack {
    /// The archive's file name: the typed name (minus any archive extension
    /// the user typed), else the item's own name or "Archive".
    fn file_name(&self, paths: &[String], ext: &str) -> String {
        let typed = self
            .name
            .as_deref()
            .map(|n| n.trim().replace(['/', ':'], "-"))
            .map(|n| {
                let lower = n.to_lowercase();
                [".tar.gz", ".tgz", ".zip", ".7z"]
                    .iter()
                    .find(|x| lower.ends_with(*x))
                    .map(|x| n[..n.len() - x.len()].trim_end().to_string())
                    .unwrap_or(n)
            })
            .filter(|n| !n.trim().is_empty() && !n.starts_with('.'));
        format!("{}.{ext}", typed.unwrap_or_else(|| archive_base(paths)))
    }
}

fn read_err(e: &crate::packfilter::Entry, err: impl std::fmt::Display) -> String {
    format!("Couldn't read “{}”: {err}", e.rel)
}

/// Compresses items into a .zip in `dest_dir`. Each item lands at the zip
/// root under its own name — the same layout Finder's Compress produces.
fn compress_items_sync(
    paths: &[String],
    dest_dir: &str,
    level: Option<i64>,
    password: Option<String>,
) -> Result<String, String> {
    zip_pack(paths, Path::new(dest_dir), level, password, &Pack::default())
}

/// Only publish an archive once its footer is written and synced. Never
/// delete the final name on error: another process may have claimed it.
fn finish_archive(out: &Path, temp: tempfile::NamedTempFile, result: Result<(), String>) -> Result<String, String> {
    result?;
    temp.as_file().sync_all().map_err(|e| e.to_string())?;
    temp.persist_noclobber(out).map_err(|e| e.error.to_string())?;
    crate::util::safe::sync_parent(out).map_err(|e| e.to_string())?;
    Ok(out.to_string_lossy().into_owned())
}

fn stage_archive(out: &Path) -> Result<tempfile::NamedTempFile, String> {
    tempfile::Builder::new().prefix(".packing-")
        .tempfile_in(out.parent().ok_or("Missing archive folder")?).map_err(|e| e.to_string())
}

fn zip_pack(paths: &[String], dest: &Path, level: Option<i64>, password: Option<String>, pack: &Pack) -> Result<String, String> {
    use crate::packfilter::Kind;
    if paths.is_empty() {
        return Err("Nothing to compress".into());
    }
    if !dest.is_dir() {
        return Err(format!("Destination is not a directory: {}", dest.display()));
    }
    let walk = crate::packfilter::walk(paths, &pack.skip)?;
    let out = crate::util::unique_dest(dest, &pack.file_name(paths, "zip"));
    let temp = stage_archive(&out)?;
    let file = temp.as_file().try_clone().map_err(|e| e.to_string())?;
    let mut zw = zip::ZipWriter::new(file);
    let pw = password.as_deref();
    let res = (|| -> Result<(), String> {
        for e in &walk.entries {
            let meta = fs::symlink_metadata(&e.abs).map_err(|err| read_err(e, err))?;
            let opts = zip_options(&e.rel, &meta, level, pw);
            match e.kind {
                Kind::Link => {
                    let target = fs::read_link(&e.abs).map_err(|err| read_err(e, err))?;
                    zw.add_symlink(e.rel.as_str(), target.to_string_lossy(), opts).map_err(|err| err.to_string())?;
                }
                Kind::Dir => zw.add_directory(format!("{}/", e.rel), opts).map_err(|err| err.to_string())?,
                Kind::File(_) => {
                    let mut r = fs::File::open(&e.abs).map_err(|err| read_err(e, err))?;
                    zw.start_file(e.rel.as_str(), opts).map_err(|err| err.to_string())?;
                    std::io::copy(&mut r, &mut zw).map_err(|err| read_err(e, err))?;
                }
            }
        }
        zw.finish().map(|_| ()).map_err(|e| e.to_string())
    })();
    finish_archive(&out, temp, res)
}

/// Base name for an archive of `paths`.
fn archive_base(paths: &[String]) -> String {
    if paths.len() == 1 {
        Path::new(&paths[0]).file_stem().unwrap_or_default().to_string_lossy().to_string()
    } else {
        "Archive".to_string()
    }
}

/// .tar.gz — what Linux/servers expect. No password support in the format.
fn compress_tar_gz(paths: &[String], dest_dir: &Path, level: Option<i64>) -> Result<String, String> {
    tar_gz_pack(paths, dest_dir, level, &Pack::default())
}

fn tar_gz_pack(paths: &[String], dest_dir: &Path, level: Option<i64>, pack: &Pack) -> Result<String, String> {
    use crate::packfilter::Kind;
    let walk = crate::packfilter::walk(paths, &pack.skip)?;
    let out = crate::util::unique_dest(dest_dir, &pack.file_name(paths, "tar.gz"));
    let temp = stage_archive(&out)?;
    let file = temp.as_file().try_clone().map_err(|e| e.to_string())?;
    let lvl = level.map(|l| flate2::Compression::new(l.clamp(1, 9) as u32)).unwrap_or_default();
    let mut tb = tar::Builder::new(flate2::write::GzEncoder::new(file, lvl));
    tb.follow_symlinks(false);
    let res = (|| -> Result<(), String> {
        for e in &walk.entries {
            match e.kind {
                Kind::Dir => tb.append_dir(&e.rel, &e.abs).map_err(|err| read_err(e, err))?,
                _ => tb.append_path_with_name(&e.abs, &e.rel).map_err(|err| read_err(e, err))?,
            }
        }
        tb.into_inner().and_then(|gz| gz.finish()).map_err(|e| e.to_string())?;
        Ok(())
    })();
    finish_archive(&out, temp, res)
}

/// .7z (LZMA2), optionally AES-256 encrypted. Links are left out.
fn compress_7z(paths: &[String], dest_dir: &Path, password: Option<String>) -> Result<String, String> {
    sevenz_pack(paths, dest_dir, password, &Pack::default())
}

fn sevenz_pack(paths: &[String], dest_dir: &Path, password: Option<String>, pack: &Pack) -> Result<String, String> {
    use crate::packfilter::Kind;
    let walk = crate::packfilter::walk(paths, &pack.skip)?;
    let out = crate::util::unique_dest(dest_dir, &pack.file_name(paths, "7z"));
    let temp = stage_archive(&out)?;
    let res = (|| -> Result<(), String> {
        use sevenz_rust2::encoder_options::{AesEncoderOptions, Lzma2Options};
        let mut w = sevenz_rust2::ArchiveWriter::new(temp.as_file().try_clone().map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        let password = password.filter(|p| !p.is_empty());
        for e in &walk.entries {
            let entry = sevenz_rust2::ArchiveEntry::from_path(&e.abs, e.rel.clone());
            match e.kind {
                Kind::Dir => {
                    w.push_archive_entry::<fs::File>(entry, None).map_err(|err| err.to_string())?;
                }
                Kind::File(size) => {
                    // Each file gets its own LZMA2 encoder, and setting up the
                    // default 8 MB dictionary took most of the time for small
                    // files. Like 7-Zip, use no more dictionary than the file.
                    let mut lzma2 = Lzma2Options::default();
                    lzma2.set_dictionary_size(size.max(1).next_power_of_two().min(8 << 20) as u32);
                    let mut methods = Vec::new();
                    if let Some(pw) = &password {
                        methods.push(AesEncoderOptions::new(pw.as_str().into()).into());
                    }
                    methods.push(lzma2.into());
                    w.set_content_methods(methods);
                    let f = fs::File::open(&e.abs).map_err(|err| read_err(e, err))?;
                    w.push_archive_entry(entry, Some(f)).map_err(|err| read_err(e, err))?;
                }
                Kind::Link => {}
            }
        }
        w.finish().map_err(|e| e.to_string())?;
        Ok(())
    })();
    finish_archive(&out, temp, res)
}

#[tauri::command]
pub async fn compress_items(
    paths: Vec<String>,
    dest_dir: String,
    level: Option<i64>,
    password: Option<String>,
    format: Option<String>,
    skip: Option<Vec<String>>,
    name: Option<String>,
) -> Result<String, String> {
    let pack = Pack { skip: skip.unwrap_or_default().into_iter().collect(), name };
    crate::util::blocking(move || match format.as_deref() {
        Some("tar.gz") => tar_gz_pack(&paths, Path::new(&dest_dir), level, &pack),
        Some("7z") => sevenz_pack(&paths, Path::new(&dest_dir), password, &pack),
        _ => zip_pack(&paths, Path::new(&dest_dir), level, password, &pack),
    })
    .await
}

// ── Archive analysis ────────────────────────────────────────

#[derive(serde::Serialize, Clone)]
pub struct ArchiveFlag {
    pub path: String,
    pub reason: String,
}

#[derive(serde::Serialize)]
pub struct ArchiveAnalysis {
    pub file_count: usize,
    pub dir_count: usize,
    pub uncompressed_size: u64,
    pub archive_size: u64,
    /// (extension, count) sorted by count desc — top 8.
    pub top_types: Vec<(String, usize)>,
    pub flags: Vec<ArchiveFlag>,
    /// (path inside the archive, size) of the first `MAX_LISTED` files, in archive order.
    pub files: Vec<(String, u64)>,
}

const MAX_LISTED: usize = 2000;

/// Filename/path patterns worth warning about before an archive is shared
/// or extracted. Returns the human reason; None = unremarkable.
fn flag_reason(name: &str) -> Option<&'static str> {
    // Traversal attempts — a malicious archive's classic zip-slip shape.
    let p = Path::new(name);
    if name.starts_with('/') || p.components().any(|c| matches!(c, Component::ParentDir)) {
        return Some("path escapes the extraction folder");
    }
    let lower = name.to_lowercase();
    let base = lower.rsplit('/').next().unwrap_or(&lower);
    if lower.contains(".ssh/") || lower.contains(".aws/") || lower.contains(".gnupg/") {
        return Some("credential/config directory");
    }
    if base == ".env" || base.starts_with(".env.") {
        return Some("environment file — may contain secrets");
    }
    for pat in ["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"] {
        if base == pat || base == format!("{pat}.pub") {
            return Some("SSH key");
        }
    }
    for ext in [".pem", ".key", ".p12", ".pfx", ".keystore", ".jks", ".kdbx", ".asc"] {
        if base.ends_with(ext) {
            return Some("key/certificate material");
        }
    }
    for word in ["credential", "secret", "password", "token"] {
        if base.contains(word) {
            return Some("name suggests credentials/secrets");
        }
    }
    None
}

/// Summarize an archive's contents and flag risky members — the "should I
/// extract / share this?" check people currently paste into online scanners.
#[tauri::command]
pub async fn analyze_archive(path: String) -> Result<ArchiveAnalysis, String> {
    crate::util::blocking(move || {
        let archive = PathBuf::from(&path);
        let lower = path.to_lowercase();
        let members = if lower.ends_with(".zip") {
            zip_members(&archive)?
        } else if lower.ends_with(".tar") || lower.ends_with(".tar.gz")
            || lower.ends_with(".tgz")
        {
            tar_members(&archive)?
        } else {
            return Err(format!("can't analyze \"{path}\" — only .zip/.tar/.tar.gz are indexed"));
        };

        let mut analysis = ArchiveAnalysis {
            file_count: members.iter().filter(|m| !m.1).count(),
            dir_count: members.iter().filter(|m| m.1).count(),
            uncompressed_size: members.iter().filter(|m| !m.1).map(|m| m.2).sum(),
            archive_size: fs::metadata(&archive).map(|m| m.len()).unwrap_or(0),
            top_types: Vec::new(),
            flags: Vec::new(),
            files: members
                .iter()
                .filter(|m| !m.1)
                .take(MAX_LISTED)
                .map(|m| (m.0.trim_start_matches("./").to_string(), m.2))
                .collect(),
        };

        let mut types: std::collections::HashMap<String, usize> = Default::default();
        for (name, is_dir, _, _) in &members {
            if let Some(reason) = flag_reason(name) {
                analysis.flags.push(ArchiveFlag { path: name.clone(), reason: reason.into() });
            }
            if !is_dir {
                let ext = Path::new(name)
                    .extension()
                    .map(|e| e.to_string_lossy().to_lowercase())
                    .unwrap_or_else(|| "(none)".into());
                *types.entry(ext).or_default() += 1;
            }
        }
        let mut types: Vec<_> = types.into_iter().collect();
        types.sort_by(|a, b| b.1.cmp(&a.1));
        analysis.top_types = types.into_iter().take(8).collect();
        analysis.flags.truncate(50);
        Ok(analysis)
    })
    .await
}

/// Extracts an archive into a sibling folder named after it (unique-named).
/// Returns the extracted folder path so the UI can select it.
#[tauri::command]
pub async fn extract_archive(path: String) -> Result<String, String> {
    crate::util::blocking(move || {
        let archive = PathBuf::from(&path);
        if !archive.is_file() {
            return Err(format!("Not a file: {path}"));
        }
        if !is_extractable(&archive.to_string_lossy()) {
            return Err(format!("Unsupported archive: {path}"));
        }

        let parent = archive.parent().unwrap_or(Path::new("/"));
        // Longest compound suffix first (".tar.gz" before ".gz").
        let name = archive.file_name().unwrap_or_default().to_string_lossy();
        let stem = ["tar.gz", "tar.bz2", "tar.xz", "tgz", "tbz2", "txz"]
            .iter()
            .find(|s| name.to_lowercase().ends_with(&format!(".{s}")))
            .map(|s| name[..name.len() - s.len() - 1].to_string())
            .or_else(|| {
                archive
                    .file_stem()
                    .map(|s| s.to_string_lossy().to_string())
            })
            .unwrap_or_else(|| "Archive".to_string());
        let dest = crate::util::unique_dest(parent, &stem);
        let staging = tempfile::Builder::new().prefix(".extracting-").tempdir_in(parent)
            .map_err(|e| e.to_string())?;

        let lower = name.to_lowercase();
        let status = if lower.ends_with(".zip") {
            Command::new("ditto")
                .arg("-x")
                .arg("-k")
                .arg(&archive)
                .arg(staging.path())
                .status()
                .map_err(|e| e.to_string())?
        } else {
            // bsdtar auto-detects the compression format.
            Command::new("tar")
                .arg("-xf")
                .arg(&archive)
                .arg("-C")
                .arg(staging.path())
                .status()
                .map_err(|e| e.to_string())?
        };

        if !status.success() {
            return Err(format!("Extraction failed ({status})"));
        }
        crate::util::safe::rename_new(staging.path(), &dest).map_err(|e| e.to_string())?;
        let _ = staging.keep();
        crate::util::safe::sync_parent(&dest).map_err(|e| e.to_string())?;
        Ok(dest.to_string_lossy().to_string())
    })
    .await
}

/// Extracts a single member to a temp file and returns its path — used to
/// open a file that lives inside an archive.
#[tauri::command]
pub async fn extract_archive_member(
    archive_path: String,
    inner_path: String,
) -> Result<String, String> {
    crate::util::blocking(move || {
        let archive = PathBuf::from(&archive_path);
        if !archive.is_file() {
            return Err(format!("Not a file: {archive_path}"));
        }
        let tmp_root = std::env::temp_dir().join("filemanager-tauri-extract");
        fs::create_dir_all(&tmp_root).map_err(|e| e.to_string())?;

        let leaf = Path::new(&inner_path)
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_string();
        let out = crate::util::unique_dest(&tmp_root, &leaf);

        let lower = archive.to_string_lossy().to_lowercase();
        let output = if lower.ends_with(".zip") {
            Command::new("unzip")
                .arg("-p")
                .arg(&archive)
                .arg(&inner_path)
                .output()
                .map_err(|e| e.to_string())?
        } else {
            Command::new("tar")
                .arg("-xOf")
                .arg(&archive)
                .arg(&inner_path)
                .output()
                .map_err(|e| e.to_string())?
        };

        if !output.status.success() {
            return Err(format!(
                "Could not extract {inner_path}: {}",
                String::from_utf8_lossy(&output.stderr)
            ));
        }
        fs::write(&out, &output.stdout).map_err(|e| e.to_string())?;
        Ok(out.to_string_lossy().to_string())
    })
    .await
}

// ── Tests ──────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn s(p: &Path) -> String {
        p.to_string_lossy().to_string()
    }

    #[test]
    fn split_archive_path_finds_the_archive_boundary() {
        assert_eq!(split_archive_path("/tmp/no-archive/file.txt"), None);
        // The archive must actually exist for the split to fire.
        let dir = tempdir().unwrap();
        let zip_path = dir.path().join("a.zip");
        fs::write(&zip_path, b"PK").unwrap();
        let (arc, inner) = split_archive_path(&format!("{}/dir/f.txt", s(&zip_path))).unwrap();
        assert_eq!(arc, zip_path);
        assert_eq!(inner, "dir/f.txt");
    }

    #[test]
    fn failed_packing_never_deletes_a_competing_destination() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("archive.zip");
        let temp = stage_archive(&out).unwrap();
        fs::write(&out, b"existing").unwrap();
        assert!(finish_archive(&out, temp, Err("interrupted".into())).is_err());
        assert!(finish_archive(&out, stage_archive(&out).unwrap(), Ok(())).is_err());
        assert_eq!(fs::read(out).unwrap(), b"existing");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn tar_gz_and_7z_archives() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("a.txt"), b"aaa").unwrap();
        fs::create_dir(dir.path().join("sub")).unwrap();
        fs::write(dir.path().join("sub/n.txt"), b"n").unwrap();
        let paths = vec![s(&dir.path().join("a.txt")), s(&dir.path().join("sub"))];
        let tgz = compress_tar_gz(&paths, dir.path(), None).unwrap();
        let mut ar = tar::Archive::new(flate2::read::GzDecoder::new(fs::File::open(&tgz).unwrap()));
        let names: Vec<String> = ar.entries().unwrap().map(|e| e.unwrap().path().unwrap().to_string_lossy().to_string()).collect();
        assert!(names.contains(&"a.txt".to_string()) && names.iter().any(|n| n.ends_with("n.txt")), "{names:?}");
        let z = compress_7z(&paths, dir.path(), Some("pw".into())).unwrap();
        let out = dir.path().join("x");
        sevenz_rust2::decompress_file_with_password(&z, &out, "pw".into()).unwrap();
        assert_eq!(fs::read(out.join("sub/n.txt")).unwrap(), b"n");
    }

    #[test]
    fn compress_items_sync_writes_multiple_sources_at_zip_root() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("a.txt"), b"aaa").unwrap();
        fs::write(dir.path().join("b.txt"), b"bb").unwrap();
        fs::create_dir(dir.path().join("sub")).unwrap();
        fs::write(dir.path().join("sub/nested.txt"), b"n").unwrap();

        let paths = vec![
            s(&dir.path().join("a.txt")),
            s(&dir.path().join("b.txt")),
            s(&dir.path().join("sub")),
        ];
        let out = compress_items_sync(&paths, &s(dir.path()), None, None).unwrap();
        assert!(out.ends_with("Archive.zip"));

        // The produced zip must be browsable by our own listing code.
        let listing = list_zip(Path::new(&out), "", &out).unwrap();
        let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["sub", "a.txt", "b.txt"]);

        let inner = list_zip(Path::new(&out), "sub", &format!("{out}/sub")).unwrap();
        assert_eq!(inner.entries[0].name, "nested.txt");
    }

    #[test]
    fn seven_zip_round_trips_files_of_every_size() {
        let dir = tempdir().unwrap();
        let src = dir.path().join("src");
        fs::create_dir(&src).unwrap();
        // Empty, tiny, and one past a dictionary-size step.
        fs::write(src.join("empty"), b"").unwrap();
        fs::write(src.join("tiny.txt"), b"hi").unwrap();
        let big: Vec<u8> = (0..300_001u32).map(|i| (i * 7 % 251) as u8).collect();
        fs::write(src.join("big.bin"), &big).unwrap();
        let z = compress_7z(&[s(&src)], dir.path(), None).unwrap();
        let out = dir.path().join("x");
        sevenz_rust2::decompress_file(&z, &out).unwrap();
        assert_eq!(fs::read(out.join("src/empty")).unwrap(), b"");
        assert_eq!(fs::read(out.join("src/tiny.txt")).unwrap(), b"hi");
        assert_eq!(fs::read(out.join("src/big.bin")).unwrap(), big);
    }

    #[test]
    fn zip_stores_media_as_is_and_deflates_the_rest() {
        let dir = tempdir().unwrap();
        // Incompressible bytes, like a real photo's.
        let mut x = 0x2545F4914F6CDD1Du64;
        let photo: Vec<u8> = (0..200_000).map(|_| { x ^= x << 13; x ^= x >> 7; x ^= x << 17; x as u8 }).collect();
        fs::write(dir.path().join("photo.JPG"), &photo).unwrap();
        fs::write(dir.path().join("notes.txt"), "the same line again\n".repeat(5000)).unwrap();
        let paths = vec![s(&dir.path().join("photo.JPG")), s(&dir.path().join("notes.txt"))];
        for pw in [None, Some("secret".to_string())] {
            let out = dir.path().join(if pw.is_some() { "locked" } else { "open" });
            fs::create_dir(&out).unwrap();
            let zip = compress_items_sync(&paths, &s(&out), None, pw.clone()).unwrap();
            let mut ar = zip::ZipArchive::new(fs::File::open(&zip).unwrap()).unwrap();
            for (name, method, want) in [("photo.JPG", zip::CompressionMethod::Stored, photo.clone()), ("notes.txt", zip::CompressionMethod::Deflated, "the same line again\n".repeat(5000).into_bytes())] {
                let mut f = match &pw {
                    Some(p) => ar.by_name_decrypt(name, p.as_bytes()).unwrap(),
                    None => ar.by_name(name).unwrap(),
                };
                assert_eq!(f.compression(), method, "{name}, password: {}", pw.is_some());
                let mut got = Vec::new();
                std::io::Read::read_to_end(&mut f, &mut got).unwrap();
                assert_eq!(got, want, "{name}");
            }
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn zip_keeps_file_times_through_ditto() {
        let dir = tempdir().unwrap();
        let src = dir.path().join("note.txt");
        fs::write(&src, b"hello").unwrap();
        // A fixed time, well away from any DST switch.
        let when = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_750_000_000);
        fs::File::options().write(true).open(&src).unwrap().set_modified(when).unwrap();
        let zip = compress_items_sync(&[s(&src)], &s(dir.path()), None, None).unwrap();
        let out = dir.path().join("out");
        let ok = std::process::Command::new("ditto").args(["-x", "-k"]).arg(&zip).arg(&out).status().unwrap();
        assert!(ok.success());
        let got = fs::metadata(out.join("note.txt")).unwrap().modified().unwrap();
        let diff = got.duration_since(when).unwrap_or_else(|e| e.duration()).as_secs();
        assert!(diff <= 2, "unzipped time is {diff} s off");
        // The archive browser reads the same instant back.
        let members = zip_members(Path::new(&zip)).unwrap();
        let listed = members.iter().find(|m| m.0 == "note.txt").unwrap().3;
        assert!((listed as i64 - 1_750_000_000).abs() <= 2, "listed {listed}");
    }

    #[test]
    fn packing_leaves_out_groups_and_uses_the_typed_name() {
        let dir = tempdir().unwrap();
        let proj = dir.path().join("hw3");
        fs::create_dir_all(proj.join("node_modules/x")).unwrap();
        fs::write(proj.join("node_modules/x/i.js"), b"1").unwrap();
        fs::write(proj.join("main.js"), b"2").unwrap();
        fs::write(proj.join(".DS_Store"), b"3").unwrap();
        let pack = Pack { skip: ["deps", "clutter"].iter().map(|s| s.to_string()).collect(), name: Some("Doe_Jane_HW3.zip".into()) };
        for fmt in ["zip", "tar.gz", "7z"] {
            let paths = vec![s(&proj)];
            let out = match fmt {
                "zip" => zip_pack(&paths, dir.path(), None, None, &pack),
                "tar.gz" => tar_gz_pack(&paths, dir.path(), None, &pack),
                _ => sevenz_pack(&paths, dir.path(), None, &pack),
            }
            .unwrap();
            assert!(out.ends_with(&format!("Doe_Jane_HW3.{fmt}")), "{out}");
            let x = dir.path().join(format!("x-{fmt}"));
            fs::create_dir_all(&x).unwrap();
            let ok = match fmt {
                "7z" => { sevenz_rust2::decompress_file(&out, &x).unwrap(); true }
                _ => std::process::Command::new("tar").arg("-xf").arg(&out).arg("-C").arg(&x).status().unwrap().success(),
            };
            assert!(ok);
            assert!(x.join("hw3/main.js").exists(), "{fmt}");
            assert!(!x.join("hw3/node_modules").exists(), "{fmt} kept node_modules");
            assert!(!x.join("hw3/.DS_Store").exists(), "{fmt} kept .DS_Store");
        }
        // A blank or dot-only name falls back to the item's own name.
        let p = Pack { name: Some("  ".into()), ..Default::default() };
        assert_eq!(p.file_name(&[s(&proj)], "zip"), "hw3.zip");
    }

    #[test]
    fn compress_items_sync_names_single_source_after_the_item() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("report.txt"), b"data").unwrap();

        let out = compress_items_sync(&[s(&dir.path().join("report.txt"))], &s(dir.path()), None, None).unwrap();
        assert!(out.ends_with("report.zip"));

        // A second run must not clobber the first.
        let out2 = compress_items_sync(&[s(&dir.path().join("report.txt"))], &s(dir.path()), None, None).unwrap();
        assert_ne!(out, out2);
        assert!(Path::new(&out).exists() && Path::new(&out2).exists());
    }

    #[test]
    fn compress_items_sync_errors_instead_of_writing_an_empty_zip() {
        let dir = tempdir().unwrap();
        let err = compress_items_sync(&[s(&dir.path().join("ghost.txt"))], &s(dir.path()), None, None);
        assert!(err.is_err());
        // Nothing should be left behind on total failure.
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn compress_items_sync_stores_symlinks_as_links() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("real.txt"), b"x").unwrap();
        std::os::unix::fs::symlink("real.txt", dir.path().join("link.txt")).unwrap();

        let out = compress_items_sync(&[s(&dir.path().join("link.txt"))], &s(dir.path()), None, None).unwrap();
        let f = fs::File::open(&out).unwrap();
        let mut zip = zip::ZipArchive::new(f).unwrap();
        let entry = zip.by_name("link.txt").unwrap();
        // Unix symlink flag in the mode bits — not a followed copy.
        assert_eq!(entry.unix_mode().unwrap() & 0o170000, 0o120000);
    }

    #[test]
    fn flag_reason_catches_traversal_and_secrets() {
        assert!(flag_reason("../escape.txt").is_some());
        assert!(flag_reason("/abs/path.txt").is_some());
        assert!(flag_reason("deploy/.env").is_some());
        assert!(flag_reason("keys/id_rsa").is_some());
        assert!(flag_reason("certs/server.pem").is_some());
        assert!(flag_reason("app/client_secret.json").is_some());
        assert!(flag_reason(".ssh/config").is_some());
        assert!(flag_reason("docs/readme.md").is_none());
        assert!(flag_reason("photos/cat.jpg").is_none());
    }

    #[test]
    fn compress_items_sync_password_protects_entries() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("secret.txt"), b"hunter2").unwrap();
        let out = compress_items_sync(
            &[s(&dir.path().join("secret.txt"))],
            &s(dir.path()),
            None,
            Some("pw1234".into()),
        )
        .unwrap();

        let f = fs::File::open(&out).unwrap();
        let mut zip = zip::ZipArchive::new(f).unwrap();
        // Unencrypted access refuses the entry; the right password opens it.
        assert!(zip.by_name("secret.txt").is_err());
        let mut e = zip.by_name_decrypt("secret.txt", b"pw1234").unwrap();
        let mut buf = String::new();
        std::io::Read::read_to_string(&mut e, &mut buf).unwrap();
        assert_eq!(buf, "hunter2");
    }
}
