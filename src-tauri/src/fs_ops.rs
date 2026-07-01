use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: u64, // Unix timestamp in seconds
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

fn get_file_entry(path: &Path) -> Option<FileEntry> {
    let metadata = fs::symlink_metadata(path).ok()?;
    let name = path.file_name()?.to_string_lossy().to_string();
    let is_symlink = metadata.file_type().is_symlink();

    // For symlinks, follow to get real metadata
    let real_meta = if is_symlink {
        fs::metadata(path).unwrap_or(metadata.clone())
    } else {
        metadata.clone()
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

    let is_hidden = name.starts_with('.');

    Some(FileEntry {
        name,
        path: path.to_string_lossy().to_string(),
        is_dir,
        size,
        modified,
        ext,
        is_hidden,
        is_symlink,
    })
}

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
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let entry_path = entry.path();
            let file_entry = get_file_entry(&entry_path)?;
            if !show_hidden && file_entry.is_hidden {
                return None;
            }
            Some(file_entry)
        })
        .collect();

    // Sort: directories first, then alphabetically case-insensitive
    entries.sort_by(|a, b| {
        if a.is_dir != b.is_dir {
            b.is_dir.cmp(&a.is_dir)
        } else {
            a.name.to_lowercase().cmp(&b.name.to_lowercase())
        }
    });

    Ok(DirListing {
        path,
        entries,
    })
}

#[tauri::command]
pub fn get_quick_locations() -> Vec<QuickLocation> {
    let home = dirs_home();
    let mut locations = vec![
        QuickLocation { name: "Home".into(), path: home.clone(), icon: "home".into() },
        QuickLocation { name: "Desktop".into(), path: format!("{}/Desktop", home), icon: "desktop".into() },
        QuickLocation { name: "Documents".into(), path: format!("{}/Documents", home), icon: "documents".into() },
        QuickLocation { name: "Downloads".into(), path: format!("{}/Downloads", home), icon: "downloads".into() },
        QuickLocation { name: "Pictures".into(), path: format!("{}/Pictures", home), icon: "pictures".into() },
        QuickLocation { name: "Music".into(), path: format!("{}/Music", home), icon: "music".into() },
        QuickLocation { name: "Movies".into(), path: format!("{}/Movies", home), icon: "movies".into() },
        QuickLocation { name: "/".into(), path: "/".into(), icon: "drive".into() },
    ];

    // Filter to existing paths
    locations.retain(|loc| Path::new(&loc.path).exists());
    locations
}

#[tauri::command]
pub fn get_home_dir() -> String {
    dirs_home()
}

#[tauri::command]
pub fn path_exists(path: String) -> bool {
    Path::new(&path).exists()
}

#[tauri::command]
pub fn parent_path(path: String) -> String {
    PathBuf::from(&path)
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or(path)
}

fn dirs_home() -> String {
    std::env::var("HOME").unwrap_or_else(|_| "/".to_string())
}
