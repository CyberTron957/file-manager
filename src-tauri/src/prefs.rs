//! Preferences that need the native side (Settings → Appearance).

use tauri::{AppHandle, Theme};

/// Light or dark for the whole app (windows, menus, the web views'
/// `prefers-color-scheme`), or "system" to follow macOS again.
#[tauri::command]
pub fn set_app_theme(app: AppHandle, theme: String) {
    app.set_theme(match theme.as_str() {
        "light" => Some(Theme::Light),
        "dark" => Some(Theme::Dark),
        _ => None,
    });
}

/// A fresh, ordinary directory gives NSWorkspace the folder content type
/// without touching user documents or setting a per-folder override.
fn folder_handler(files: Option<bool>) -> Result<String, String> {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSBundle, NSError, NSString, NSURL};

    let sample = tempfile::Builder::new().prefix("FilesFolder").tempdir().map_err(|e| e.to_string())?;
    let url = NSURL::fileURLWithPath(&NSString::from_str(&sample.path().to_string_lossy()));
    let ws = NSWorkspace::sharedWorkspace();
    let current = || {
        ws.URLForApplicationToOpenURL(&url)
            .and_then(|u| NSBundle::bundleWithURL(&u))
            .and_then(|b| b.bundleIdentifier())
            .map(|id| id.to_string())
            .ok_or_else(|| "Could not identify the default folder app.".to_string())
    };
    let Some(files) = files else { return current() };
    if !objc2::available!(macos = 12.0) {
        return Err("Changing the folder app requires macOS 12 or later.".into());
    }
    let expected = if files { "com.pradhyun.files" } else { "com.apple.finder" };
    let app = if files {
        let bundle = NSBundle::mainBundle();
        if bundle.bundleIdentifier().map(|id| id.to_string()).as_deref() != Some(expected) {
            return Err("Open the installed Files app to set it as default.".into());
        }
        bundle.bundleURL()
    } else {
        NSURL::fileURLWithPath(&NSString::from_str("/System/Library/CoreServices/Finder.app"))
    };
    let (tx, rx) = std::sync::mpsc::channel();
    let callback = block2::RcBlock::new(move |error: *mut NSError| {
        let result = match unsafe { error.as_ref() } {
            Some(e) => Err(e.localizedDescription().to_string()),
            None => Ok(()),
        };
        let _ = tx.send(result);
    });
    ws.setDefaultApplicationAtURL_toOpenContentTypeOfFileAtURL_completionHandler(
        &app, &url, Some(&callback),
    );
    rx.recv_timeout(std::time::Duration::from_secs(120))
        .map_err(|_| "macOS did not confirm the change. Check the current default again.")??;
    let actual = current()?;
    if actual != expected {
        return Err("macOS did not confirm the requested folder app.".into());
    }
    Ok(actual)
}

#[tauri::command]
pub async fn default_folder_app(files: Option<bool>) -> Result<String, String> {
    crate::util::blocking(move || objc2::rc::autoreleasepool(|_| folder_handler(files))).await
}

#[test]
fn reads_folder_handler_without_changing_it() {
    objc2::rc::autoreleasepool(|_| assert!(!folder_handler(None).unwrap().is_empty()));
}
