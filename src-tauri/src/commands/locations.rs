//! Sidebar locations: standard user folders and mounted volumes.

use crate::models::QuickLocation;
use crate::util::{blocking, dirs_home};
use std::fs;
use std::path::Path;

#[tauri::command]
pub fn get_quick_locations() -> Vec<QuickLocation> {
    let home = dirs_home();
    let mut locs = vec![
        QuickLocation { name: "Home".into(),      path: home.clone(),                  icon: "home".into() },
        QuickLocation { name: "Desktop".into(),   path: format!("{}/Desktop", home),   icon: "desktop".into() },
        QuickLocation { name: "Documents".into(), path: format!("{}/Documents", home), icon: "documents".into() },
        QuickLocation { name: "Downloads".into(), path: format!("{}/Downloads", home), icon: "downloads".into() },
        QuickLocation { name: "Pictures".into(),  path: format!("{}/Pictures", home),  icon: "pictures".into() },
        QuickLocation { name: "Music".into(),     path: format!("{}/Music", home),     icon: "music".into() },
        QuickLocation { name: "Movies".into(),    path: format!("{}/Movies", home),    icon: "movies".into() },
        QuickLocation { name: "/".into(),         path: "/".into(),                    icon: "drive".into() },
    ];
    locs.retain(|l| Path::new(&l.path).exists());
    locs
}

/// Enumerating volumes can block on unresponsive network mounts, so this runs
/// off the main thread.
#[tauri::command]
pub async fn get_volumes() -> Vec<QuickLocation> {
    blocking(|| Ok(get_volumes_sync())).await.unwrap_or_default()
}

fn get_volumes_sync() -> Vec<QuickLocation> {
    let mut locs = Vec::new();

    #[cfg(target_os = "macos")]
    {
        if let Ok(entries) = fs::read_dir("/Volumes") {
            for entry in entries.flatten() {
                let path = entry.path();
                if let Ok(meta) = fs::symlink_metadata(&path) {
                    if meta.is_dir() || meta.file_type().is_symlink() {
                        if let Some(name) = path.file_name() {
                            let name_str = name.to_string_lossy().to_string();
                            // The boot volume is already reachable via "/".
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
pub fn get_home_dir() -> String {
    dirs_home()
}
