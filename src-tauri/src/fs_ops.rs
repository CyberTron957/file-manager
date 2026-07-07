use serde::{Deserialize, Serialize};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

// ── Shared structs ──────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: u64,
    pub ext: String,
    pub is_hidden: bool,
    pub is_symlink: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct DirListing {
    pub path: String,
    pub entries: Vec<FileEntry>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct QuickLocation {
    pub name: String,
    pub path: String,
    pub icon: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ItemInfo {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: u64,
    pub created: u64,
    pub permissions: String,
    pub ext: String,
}

// ── Helpers ────────────────────────────────────────────────

fn get_file_entry(path: &Path) -> Option<FileEntry> {
    let metadata = fs::symlink_metadata(path).ok()?;
    let name = path.file_name()?.to_string_lossy().to_string();
    let is_symlink = metadata.file_type().is_symlink();
    let real_meta = if is_symlink {
        fs::metadata(path).unwrap_or(metadata)
    } else {
        metadata
    };
    let is_dir = real_meta.is_dir();
    let size = if is_dir { 0 } else { real_meta.len() };
    let modified = real_meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let ext = if is_dir {
        String::new()
    } else {
        path.extension()
            .unwrap_or_default()
            .to_string_lossy()
            .to_lowercase()
    };
    Some(FileEntry {
        name,
        path: path.to_string_lossy().to_string(),
        is_dir,
        size,
        modified,
        ext,
        is_hidden: path.file_name().map(|n| n.to_string_lossy().starts_with('.')).unwrap_or(false),
        is_symlink,
    })
}

fn copy_recursive(src: &Path, dst: &Path) -> io::Result<()> {
    if src.is_dir() {
        fs::create_dir_all(dst)?;
        for entry in fs::read_dir(src)? {
            let entry = entry?;
            copy_recursive(&entry.path(), &dst.join(entry.file_name()))?;
        }
    } else {
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::copy(src, dst)?;
    }
    Ok(())
}

fn compute_dir_size(path: &Path) -> u64 {
    let mut total = 0u64;
    if let Ok(rd) = fs::read_dir(path) {
        for entry in rd.flatten() {
            let ep = entry.path();
            if ep.is_dir() {
                total += compute_dir_size(&ep);
            } else if let Ok(m) = ep.metadata() {
                total += m.len();
            }
        }
    }
    total
}

#[cfg(unix)]
fn mode_to_string(mode: u32, is_dir: bool) -> String {
    let type_char = if is_dir { 'd' } else { '-' };
    let rwx = [
        (0o400, 'r'), (0o200, 'w'), (0o100, 'x'),
        (0o040, 'r'), (0o020, 'w'), (0o010, 'x'),
        (0o004, 'r'), (0o002, 'w'), (0o001, 'x'),
    ];
    let mut s = String::with_capacity(10);
    s.push(type_char);
    for (bit, c) in rwx {
        s.push(if mode & bit != 0 { c } else { '-' });
    }
    s
}

#[cfg(not(unix))]
fn mode_to_string(_mode: u32, is_dir: bool) -> String {
    if is_dir { "drwxr-xr-x".into() } else { "-rw-r--r--".into() }
}

fn dirs_home() -> String {
    std::env::var("HOME").unwrap_or_else(|_| "/".to_string())
}

// ── Read commands ──────────────────────────────────────────

#[tauri::command]
pub fn list_directory(path: String, show_hidden: bool) -> Result<DirListing, String> {
    let dir_path = PathBuf::from(&path);
    if !dir_path.exists() {
        return Err(format!("Path does not exist: {}", path));
    }
    if !dir_path.is_dir() {
        return Err(format!("Path is not a directory: {}", path));
    }
    let read_dir = fs::read_dir(&dir_path).map_err(|e| e.to_string())?;
    let mut entries: Vec<FileEntry> = read_dir
        .filter_map(|e| {
            let e = e.ok()?;
            let fe = get_file_entry(&e.path())?;
            if !show_hidden && fe.is_hidden { return None; }
            Some(fe)
        })
        .collect();
    entries.sort_by(|a, b| {
        if a.is_dir != b.is_dir { return b.is_dir.cmp(&a.is_dir); }
        a.name.to_lowercase().cmp(&b.name.to_lowercase())
    });
    Ok(DirListing { path, entries })
}

#[tauri::command]
pub fn get_quick_locations() -> Vec<QuickLocation> {
    let home = dirs_home();
    let mut locs = vec![
        QuickLocation { name: "Home".into(),      path: home.clone(),                     icon: "home".into() },
        QuickLocation { name: "Desktop".into(),   path: format!("{}/Desktop", home),      icon: "desktop".into() },
        QuickLocation { name: "Documents".into(), path: format!("{}/Documents", home),    icon: "documents".into() },
        QuickLocation { name: "Downloads".into(), path: format!("{}/Downloads", home),    icon: "downloads".into() },
        QuickLocation { name: "Pictures".into(),  path: format!("{}/Pictures", home),     icon: "pictures".into() },
        QuickLocation { name: "Music".into(),     path: format!("{}/Music", home),        icon: "music".into() },
        QuickLocation { name: "Movies".into(),    path: format!("{}/Movies", home),       icon: "movies".into() },
        QuickLocation { name: "/".into(),         path: "/".into(),                       icon: "drive".into() },
    ];
    locs.retain(|l| Path::new(&l.path).exists());
    locs
}

#[tauri::command]
pub fn get_volumes() -> Vec<QuickLocation> {
    let mut locs = Vec::new();

    #[cfg(target_os = "macos")]
    {
        if let Ok(entries) = fs::read_dir("/Volumes") {
            for entry in entries.flatten() {
                let path = entry.path();
                // Filter out aliases or hidden files, ensure it's a dir or symlink to dir
                if let Ok(meta) = fs::symlink_metadata(&path) {
                    if meta.is_dir() || meta.file_type().is_symlink() {
                        if let Some(name) = path.file_name() {
                            let name_str = name.to_string_lossy().to_string();
                            if !name_str.starts_with('.') && name_str != "Macintosh HD" {
                                locs.push(QuickLocation {
                                    name: name_str,
                                    path: path.to_string_lossy().to_string(),
                                    icon: "drive".into(),
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        if let Ok(entries) = fs::read_dir("/media") {
            for entry in entries.flatten() {
                if let Ok(sub_entries) = fs::read_dir(entry.path()) {
                    for sub_entry in sub_entries.flatten() {
                        let path = sub_entry.path();
                        if let Some(name) = path.file_name() {
                            locs.push(QuickLocation {
                                name: name.to_string_lossy().to_string(),
                                path: path.to_string_lossy().to_string(),
                                icon: "drive".into(),
                            });
                        }
                    }
                }
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        for b in b'A'..=b'Z' {
            let path = format!("{}:\\", b as char);
            if Path::new(&path).exists() {
                locs.push(QuickLocation {
                    name: format!("Local Disk ({}:)", b as char),
                    path,
                    icon: "drive".into(),
                });
            }
        }
    }

    locs.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    locs
}

#[tauri::command]
pub fn get_home_dir() -> String { dirs_home() }

#[tauri::command]
pub fn path_exists(path: String) -> bool { Path::new(&path).exists() }

#[tauri::command]
pub fn parent_path(path: String) -> String {
    PathBuf::from(&path)
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or(path)
}

#[tauri::command]
pub fn get_item_info(path: String) -> Result<ItemInfo, String> {
    let p = Path::new(&path);
    let meta = fs::metadata(p).map_err(|e| e.to_string())?;
    let name = p.file_name().unwrap_or_default().to_string_lossy().to_string();
    let is_dir = meta.is_dir();
    let size = if is_dir { compute_dir_size(p) } else { meta.len() };
    let modified = meta.modified().ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs()).unwrap_or(0);
    let created = meta.created().ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs()).unwrap_or(0);

    #[cfg(unix)]
    let permissions = { use std::os::unix::fs::PermissionsExt; mode_to_string(meta.permissions().mode(), is_dir) };
    #[cfg(not(unix))]
    let permissions = mode_to_string(0, is_dir);

    let ext = p.extension().unwrap_or_default().to_string_lossy().to_lowercase();
    Ok(ItemInfo { name, path, is_dir, size, modified, created, permissions, ext })
}

// ── Write commands ─────────────────────────────────────────

#[tauri::command]
pub fn open_file(path: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    std::process::Command::new("open").arg(&path).spawn().map_err(|e| e.to_string())?;
    #[cfg(target_os = "linux")]
    std::process::Command::new("xdg-open").arg(&path).spawn().map_err(|e| e.to_string())?;
    #[cfg(target_os = "windows")]
    std::process::Command::new("explorer").arg(&path).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn open_in_terminal(path: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    std::process::Command::new("open")
        .args(["-a", "Terminal", &path])
        .spawn().map_err(|e| e.to_string())?;
    #[cfg(target_os = "linux")]
    std::process::Command::new("x-terminal-emulator")
        .args(["--working-directory", &path])
        .spawn().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn create_folder(path: String) -> Result<(), String> {
    fs::create_dir_all(&path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn create_file(path: String) -> Result<(), String> {
    fs::File::create(&path).map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn rename_item(from: String, to: String) -> Result<(), String> {
    fs::rename(&from, &to).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn trash_items(paths: Vec<String>) -> Result<(), String> {
    let path_refs: Vec<&str> = paths.iter().map(|s| s.as_str()).collect();
    for p in &path_refs {
        trash::delete(p).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn copy_item(from: String, to: String) -> Result<(), String> {
    copy_recursive(Path::new(&from), Path::new(&to)).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn move_item(from: String, to: String) -> Result<(), String> {
    if fs::rename(&from, &to).is_ok() {
        return Ok(());
    }
    // Cross-device: copy then delete
    copy_recursive(Path::new(&from), Path::new(&to)).map_err(|e| e.to_string())?;
    fs::remove_dir_all(&from)
        .or_else(|_| fs::remove_file(&from))
        .map_err(|e| e.to_string())
}
