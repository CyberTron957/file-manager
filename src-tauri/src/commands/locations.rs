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
        QuickLocation { name: root_volume_name(), path: "/".into(),                icon: "drive".into() },
    ];
    locs.retain(|l| Path::new(&l.path).exists());
    locs
}

/// The boot volume's user-visible name ("Macintosh HD" unless renamed). On
/// macOS `/Volumes/<name>` is a symlink to `/`, so find the entry that
/// resolves there instead of hard-coding the default name.
fn root_volume_name() -> String {
    #[cfg(target_os = "macos")]
    {
        if let Some(name) = boot_volume_entry(Path::new("/Volumes")) {
            return name;
        }
        return "Macintosh HD".into();
    }
    #[allow(unreachable_code)]
    "/".into()
}

/// Name of the entry in `volumes_dir` that is a symlink resolving to `/`.
fn boot_volume_entry(volumes_dir: &Path) -> Option<String> {
    fs::read_dir(volumes_dir).ok()?.flatten().find_map(|e| {
        let meta = fs::symlink_metadata(e.path()).ok()?;
        if !meta.file_type().is_symlink() {
            return None;
        }
        (fs::canonicalize(e.path()).ok()? == Path::new("/"))
            .then(|| e.file_name().to_string_lossy().to_string())
    })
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
                            // The boot volume is already listed (as "/").
                            let is_boot = meta.file_type().is_symlink()
                                && fs::canonicalize(&path).map(|p| p == Path::new("/")).unwrap_or(false);
                            if !name_str.starts_with('.') && !is_boot {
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

/// Ejects a mounted volume (a drive under /Volumes), as Finder's ⏏ does.
/// The boot volume, and anything that isn't a volume, is refused.
#[tauri::command]
pub async fn eject_volume(path: String) -> Result<(), String> {
    blocking(move || {
        let p = Path::new(&path);
        if p.parent() != Some(Path::new("/Volumes")) || fs::canonicalize(p).ok().as_deref() == Some(Path::new("/")) {
            return Err("That isn't a drive that can be ejected".into());
        }
        let out = std::process::Command::new("diskutil")
            .arg("eject")
            .arg(&path)
            .output()
            .map_err(|e| format!("diskutil: {e}"))?;
        if out.status.success() {
            Ok(())
        } else {
            let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
            Err(if msg.is_empty() { "the drive is in use".into() } else { msg })
        }
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn boot_volume_entry_finds_the_symlink_to_root() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("USB Stick")).unwrap();
        std::os::unix::fs::symlink("/tmp", dir.path().join("Elsewhere")).unwrap();
        std::os::unix::fs::symlink("/", dir.path().join("Work SSD")).unwrap();
        assert_eq!(boot_volume_entry(dir.path()).as_deref(), Some("Work SSD"));
    }

    #[test]
    fn boot_volume_entry_none_without_a_root_link() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("USB Stick")).unwrap();
        assert_eq!(boot_volume_entry(dir.path()), None);
    }
}
