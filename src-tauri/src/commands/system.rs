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
