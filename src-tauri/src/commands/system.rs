//! Handing paths off to other applications.

/// Opens a web URL in the user's browser.
///
/// The scheme is validated here rather than only in the frontend: the markdown
/// preview renders untrusted file content, so the trusted side must not accept
/// whatever string reaches it. Rejecting anything but http/https also stops an
/// argument like `-a` from being read as a flag by `open`.
#[tauri::command]
pub fn open_external(url: String) -> Result<(), String> {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err("Only http and https links can be opened".into());
    }

    #[cfg(target_os = "macos")]
    std::process::Command::new("open").arg(&url).spawn().map_err(|e| e.to_string())?;
    #[cfg(target_os = "linux")]
    std::process::Command::new("xdg-open").arg(&url).spawn().map_err(|e| e.to_string())?;
    #[cfg(target_os = "windows")]
    std::process::Command::new("cmd")
        .args(["/C", "start", "", &url])
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn open_file(path: String) -> Result<(), String> {
    // `open` is spawned, not awaited, so its own "file does not exist"
    // error would be lost. exists() follows symlinks: a dangling link fails.
    if !std::path::Path::new(&path).exists() {
        return Err(format!("Path does not exist: {path}"));
    }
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
        .spawn()
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "linux")]
    std::process::Command::new("x-terminal-emulator")
        .args(["--working-directory", &path])
        .spawn()
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "windows")]
    std::process::Command::new("cmd")
        .args(["/C", "start", "cmd", "/K", "cd", "/D", &path])
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

// ── Native drag & drop ───────────────────────────────────
// HTML5 drags inside a WKWebView cannot put real file URLs on the system
// pasteboard, so dragging a selection into Finder or another app requires a
// genuine OS drag session. `drag::start_drag` reads the live mouse state, so
// it must run on the main thread while the button is still held — the
// frontend invokes this from a drag-threshold mousemove and we hop straight
// over. The command resolves once the session starts; its end is reported
// through the `native-drag-ended` event.

#[tauri::command]
pub async fn start_file_drag(
    window: tauri::Window,
    paths: Vec<String>,
    icon_png: Vec<u8>,
) -> Result<(), String> {
    use tauri::{Emitter, Manager};

    let files: Vec<std::path::PathBuf> =
        paths.into_iter().map(std::path::PathBuf::from).collect();
    if files.is_empty() {
        return Err("nothing to drag".into());
    }

    let app = window.app_handle().clone();
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let notify = window.clone();
        let result = drag::start_drag(
            &window,
            drag::DragItem::Files(files),
            drag::Image::Raw(icon_png),
            move |result, _pos| {
                // Only Copy is offered (Options::default), so a drop onto
                // Finder or the Dock can never remove the sources — moves
                // inside this window are applied by our own drop handling.
                let _ = notify.emit(
                    "native-drag-ended",
                    match result {
                        drag::DragResult::Dropped => "dropped",
                        drag::DragResult::Cancel => "cancelled",
                    },
                );
            },
            drag::Options::default(),
        );
        let _ = tx.send(result.map_err(|e| e.to_string()));
    })
    .map_err(|e| e.to_string())?;

    rx.recv().map_err(|_| "drag session dispatch failed".to_string())?
}

/// Modifier keys held right now. Drag-drop events don't carry keyboard
/// state, and key events don't reach the webview during an OS drag session,
/// so Option-to-copy has to be answered with a live query at drop time.
#[derive(serde::Serialize)]
pub struct ModifierState {
    pub alt: bool,
    pub meta: bool,
    pub shift: bool,
    pub ctrl: bool,
}

#[tauri::command]
pub fn current_modifiers() -> ModifierState {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSEvent, NSEventModifierFlags};
        let flags = NSEvent::modifierFlags_class();
        return ModifierState {
            alt: flags.contains(NSEventModifierFlags::Option),
            meta: flags.contains(NSEventModifierFlags::Command),
            shift: flags.contains(NSEventModifierFlags::Shift),
            ctrl: flags.contains(NSEventModifierFlags::Control),
        };
    }
    #[cfg(not(target_os = "macos"))]
    ModifierState { alt: false, meta: false, shift: false, ctrl: false }
}


// ── Tests ──────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    /// Only the rejection path is asserted: accepting a URL spawns a browser,
    /// which a test suite must not do.
    #[test]
    fn open_external_rejects_non_web_schemes() {
        for url in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "ftp://example.com",
            "",
            // Would otherwise reach `open` as a flag rather than a URL.
            "-a/Applications/Calculator.app",
            "--args",
        ] {
            let err = open_external(url.into()).unwrap_err();
            assert!(
                err.contains("http"),
                "expected {url:?} to be refused, got: {err}"
            );
        }
    }

    #[test]
    fn open_external_rejects_a_scheme_that_merely_contains_http() {
        // Guards against a `contains`-style check replacing the prefix check.
        for url in ["ftp://http.example.com", "nothttp://example.com"] {
            assert!(open_external(url.into()).is_err(), "{url} should be refused");
        }
    }
}

/// An application that can open a given file, for the "Open With" submenu.
#[derive(serde::Serialize, Clone, Debug)]
pub struct AppChoice {
    /// Display name — the bundle name without `.app`.
    pub name: String,
    /// The `.app` bundle path; the frontend thumbnails it for the icon.
    pub path: String,
    /// The app a double-click would use.
    pub is_default: bool,
}

/// Apps Launch Services says can open `path`, default first, then by name.
/// Duplicate bundles of one app (e.g. an old copy in ~/Downloads) are kept
/// apart by path but share a name, so the frontend can disambiguate.
#[tauri::command]
pub async fn apps_for_file(path: String) -> Result<Vec<AppChoice>, String> {
    crate::util::blocking(move || apps_for_file_sync(&path)).await
}

#[cfg(target_os = "macos")]
fn apps_for_file_sync(path: &str) -> Result<Vec<AppChoice>, String> {
    use objc2::rc::autoreleasepool;
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSString, NSURL};

    if !std::path::Path::new(path).exists() {
        return Err(format!("Path does not exist: {path}"));
    }
    autoreleasepool(|_| {
        let ws = NSWorkspace::sharedWorkspace();
        let url = NSURL::fileURLWithPath(&NSString::from_str(path));
        let url_path = |u: &NSURL| u.path().map(|p| p.to_string());

        let default = ws.URLForApplicationToOpenURL(&url).and_then(|u| url_path(&u));
        let mut seen = std::collections::HashSet::new();
        let mut apps: Vec<AppChoice> = ws
            .URLsForApplicationsToOpenURL(&url)
            .iter()
            .filter_map(|u| url_path(&u))
            .filter(|p| seen.insert(p.clone()))
            .map(|p| AppChoice {
                name: std::path::Path::new(&p)
                    .file_stem()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_else(|| p.clone()),
                is_default: default.as_deref() == Some(p.as_str()),
                path: p,
            })
            .collect();
        apps.sort_by(|a, b| {
            b.is_default
                .cmp(&a.is_default)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        Ok(apps)
    })
}

#[cfg(not(target_os = "macos"))]
fn apps_for_file_sync(_path: &str) -> Result<Vec<AppChoice>, String> {
    Ok(Vec::new())
}

/// Opens `paths` with the application bundle at `app`.
#[tauri::command]
pub fn open_with(paths: Vec<String>, app: String) -> Result<(), String> {
    if paths.is_empty() {
        return Ok(());
    }
    if let Some(missing) = paths.iter().find(|p| !std::path::Path::new(p).exists()) {
        return Err(format!("Path does not exist: {missing}"));
    }
    if !std::path::Path::new(&app).exists() {
        return Err(format!("Application not found: {app}"));
    }
    #[cfg(target_os = "macos")]
    {
        // `-a` takes the bundle path; `--` ends options so a file named
        // like a flag stays a file.
        std::process::Command::new("open")
            .arg("-a")
            .arg(&app)
            .arg("--")
            .args(&paths)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    Err("Open With is only available on macOS".into())
}

/// The system "Choose Application" dialog. Returns the picked bundle's path,
/// or None when the user cancels.
#[tauri::command]
pub async fn choose_application() -> Result<Option<String>, String> {
    #[cfg(target_os = "macos")]
    {
        crate::util::blocking(|| {
            let out = std::process::Command::new("osascript")
                .args([
                    "-e",
                    "POSIX path of (choose application with prompt \"Choose an application to open the document.\" as alias)",
                ])
                .output()
                .map_err(|e| e.to_string())?;
            // Cancel exits non-zero (error -128): not an error to report.
            if !out.status.success() {
                return Ok(None);
            }
            let p = String::from_utf8_lossy(&out.stdout).trim().trim_end_matches('/').to_string();
            Ok((!p.is_empty()).then_some(p))
        })
        .await
    }
    #[cfg(not(target_os = "macos"))]
    Ok(None)
}
