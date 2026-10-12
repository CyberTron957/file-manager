//! Development hooks: snapshot the webview's rendered pixels and evaluate
//! JS inside it. Lets automated tooling see and drive the UI without
//! screen-recording or accessibility permissions — the WKWebView APIs run
//! inside our own process.

use crate::util::blocking;
use std::sync::mpsc;
use std::time::Duration;
use tauri::{command, AppHandle, Manager};

#[cfg(target_os = "macos")]
mod imp {
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{
        NSAppearance, NSAppearanceCustomization, NSAppearanceNameAqua,
        NSAppearanceNameDarkAqua, NSBitmapImageFileType, NSBitmapImageRep, NSImage,
        NSView, NSWindow,
    };
    use objc2_foundation::{NSDictionary, NSError, NSString};
    use objc2::msg_send;
    use objc2_web_kit::WKWebView;
    use std::sync::mpsc;
    use tauri::{AppHandle, Manager};

    /// Depth-first search for the WKWebView inside the window's view tree.
    fn find_webview(view: &NSView) -> Option<Retained<WKWebView>> {
        for sub in view.subviews().iter() {
            if let Ok(wk) = sub.clone().downcast::<WKWebView>() {
                return Some(wk);
            }
            if let Some(wk) = find_webview(&sub) {
                return Some(wk);
            }
        }
        None
    }

    fn wkwebview(app: &AppHandle, label: &str) -> Result<Retained<WKWebView>, String> {
        let win = app.get_webview_window(label).ok_or("no such window")?;
        let raw = win.ns_window().map_err(|e| e.to_string())?;
        let nswin: &NSWindow = unsafe { &*(raw as *const NSWindow) };
        let cv = nswin.contentView().ok_or("no content view")?;
        find_webview(&cv).ok_or_else(|| "WKWebView not in view tree".into())
    }

    fn nsimage_png(img: &NSImage) -> Result<Vec<u8>, String> {
        let tiff = img.TIFFRepresentation().ok_or("no TIFF rep")?;
        let rep = NSBitmapImageRep::imageRepWithData(&tiff)
            .ok_or("no bitmap rep")?;
        let props =
            NSDictionary::<objc2_app_kit::NSBitmapImageRepPropertyKey, AnyObject>::new();
        let data = unsafe {
            rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &props)
        }
        .ok_or("PNG encode failed")?;
        Ok(unsafe { data.as_bytes_unchecked() }.to_vec())
    }

    /// Start a snapshot of the webview; PNG bytes arrive on the returned
    /// channel. Must run on the main thread — the *caller* blocks on the
    /// channel (blocking main deadlocks the completion handler).
    pub fn snapshot(
        app: &AppHandle,
        label: &str,
    ) -> Result<mpsc::Receiver<Result<Vec<u8>, String>>, String> {
        let wk = wkwebview(app, label)?;
        let (tx, rx) = mpsc::channel();
        let block = RcBlock::new(move |img: *mut NSImage, err: *mut NSError| {
            let r = if let Some(e) = unsafe { err.as_ref() } {
                Err(e.localizedDescription().to_string())
            } else if let Some(i) = unsafe { img.as_ref() } {
                nsimage_png(i)
            } else {
                Err("nil snapshot".into())
            };
            let _ = tx.send(r);
        });
        unsafe { wk.takeSnapshotWithConfiguration_completionHandler(None, &block) };
        Ok(rx)
    }

    /// Start a JS evaluation; the stringified result arrives on the channel.
    /// Must run on the main thread; the *caller* waits for the result.
    pub fn eval(
        app: &AppHandle,
        label: &str,
        js: &str,
    ) -> Result<mpsc::Receiver<Result<String, String>>, String> {
        let wk = wkwebview(app, label)?;
        let (tx, rx) = mpsc::channel();
        let block = RcBlock::new(move |res: *mut AnyObject, err: *mut NSError| {
            let r = if let Some(e) = unsafe { err.as_ref() } {
                Err(e.localizedDescription().to_string())
            } else if res.is_null() {
                Ok("undefined".into())
            } else {
                // description() works for every NSObject — strings, numbers,
                // arrays — whereas casting the *result* blindly to NSString
                // crashed on numeric returns (learned the hard way).
                let desc: Retained<NSString> = unsafe { msg_send![&*res, description] };
                Ok(desc.to_string())
            };
            let _ = tx.send(r);
        });
        let js = NSString::from_str(js);
        unsafe { wk.evaluateJavaScript_completionHandler(&js, Some(&block)) };
        Ok(rx)
    }

    /// Force the window's appearance so prefers-color-scheme flips without
    /// changing the whole system. "system" restores inherited appearance.
    pub fn appearance(app: &AppHandle, label: &str, mode: &str) -> Result<(), String> {
        let win = app.get_webview_window(label).ok_or("no such window")?;
        let raw = win.ns_window().map_err(|e| e.to_string())?;
        let nswin: &NSWindow = unsafe { &*(raw as *const NSWindow) };
        match mode {
            "system" => nswin.setAppearance(None),
            "light" | "dark" => {
                let name = unsafe {
                    if mode == "light" {
                        NSAppearanceNameAqua
                    } else {
                        NSAppearanceNameDarkAqua
                    }
                };
                let ap = NSAppearance::appearanceNamed(name).ok_or("no such appearance")?;
                nswin.setAppearance(Some(&ap));
            }
            other => return Err(format!("appearance must be light|dark|system, got {other}")),
        }
        Ok(())
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use std::sync::mpsc;
    use tauri::AppHandle;
    pub fn snapshot(
        _: &AppHandle,
        _: &str,
    ) -> Result<mpsc::Receiver<Result<Vec<u8>, String>>, String> {
        Err("debug tools are macOS-only".into())
    }
    pub fn eval(
        _: &AppHandle,
        _: &str,
        _: &str,
    ) -> Result<mpsc::Receiver<Result<String, String>>, String> {
        Err("debug tools are macOS-only".into())
    }
    pub fn appearance(_: &AppHandle, _: &str, _: &str) -> Result<(), String> {
        Err("debug tools are macOS-only".into())
    }
}

fn on_main_thread<T: Send + 'static>(
    app: &AppHandle,
    f: impl FnOnce(&AppHandle) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (tx, rx) = mpsc::channel();
    let app2 = app.clone();
    app.run_on_main_thread(move || {
        let _ = tx.send(f(&app2));
    })
    .map_err(|e| e.to_string())?;
    rx.recv_timeout(Duration::from_secs(30))
        .map_err(|_| "main thread never answered".to_string())?
}

/// Wait for a webview eval scheduled on the main thread to produce its
/// result. Runs on whatever thread calls it — never main.
fn run_eval(app: &AppHandle, label: &str, arg: &str) -> Result<String, String> {
    let label = label.to_string();
    let arg = arg.to_string();
    let rx = on_main_thread(app, move |a| imp::eval(a, &label, &arg))?;
    rx.recv_timeout(Duration::from_secs(20))
        .map_err(|_| "eval timed out".to_string())?
}

/// Wait for a snapshot scheduled on the main thread, then write the PNG.
fn run_snapshot(app: &AppHandle, label: &str, path: &str) -> Result<(), String> {
    let label = label.to_string();
    let rx = on_main_thread(app, move |a| imp::snapshot(a, &label))?;
    let png = rx
        .recv_timeout(Duration::from_secs(15))
        .map_err(|_| "snapshot timed out".to_string())??;
    std::fs::write(path, png).map_err(|e| e.to_string())
}

/// Render `window` (default "main") to a PNG file — no screen-recording
/// permission needed since the webview snapshots itself.
#[command]
pub async fn debug_snapshot(
    app: AppHandle,
    path: String,
    window: Option<String>,
) -> Result<(), String> {
    blocking(move || {
        let label = window.unwrap_or_else(|| "main".into());
        run_snapshot(&app, &label, &path)
    })
    .await
}

/// Evaluate a JS expression in `window` (default "main") and return the
/// stringified result. Fire-and-forget DOM events work too — the result is
/// whatever the expression evaluates to.
#[command]
pub async fn debug_eval(
    app: AppHandle,
    script: String,
    window: Option<String>,
) -> Result<String, String> {
    blocking(move || {
        let label = window.unwrap_or_else(|| "main".into());
        run_eval(&app, &label, &script)
    })
    .await
}

// ── File-driven debug loop ─────────────────────────────────
// Write {"cmd":"eval|snap","arg":"…","window":"main?"} to REQ_PATH;
// the poller executes it on the main thread and drops RES_PATH.
// External automation hooks can't reach the webview bridge, so this is
// how screenshots and UI-driving scripts get in.

const REQ_PATH: &str = "/tmp/devin-dbg-request";
const RES_PATH: &str = "/tmp/devin-dbg-result";

#[derive(serde::Deserialize)]
struct DebugReq {
    cmd: String,
    arg: String,
    window: Option<String>,
}

/// Spawned once at app setup; drains the request file every 300ms.
pub fn start_poller(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(300));
        let Ok(raw) = std::fs::read_to_string(REQ_PATH) else { continue };
        let _ = std::fs::remove_file(REQ_PATH);
        let out = match serde_json::from_str::<DebugReq>(&raw) {
            Err(e) => Err(e.to_string()),
            Ok(req) => {
                let label = req.window.unwrap_or_else(|| "main".into());
                match req.cmd.as_str() {
                    "eval" => run_eval(&app, &label, &req.arg),
                    "snap" => run_snapshot(&app, &label, &req.arg).map(|_| "done".to_string()),
                    "resize" => {
                        let mut parts = req.arg.split('x');
                        let (w, h) = (
                            parts.next().and_then(|s| s.parse::<f64>().ok()),
                            parts.next().and_then(|s| s.parse::<f64>().ok()),
                        );
                        match (w, h) {
                            (Some(w), Some(h)) => {
                                let l = label.clone();
                                on_main_thread(&app, move |a| {
                                    let win = a
                                        .get_webview_window(&l)
                                        .ok_or("no such window")?;
                                    win.set_size(tauri::LogicalSize::new(w, h))
                                        .map_err(|e| e.to_string())
                                })
                                .map(|_| "done".to_string())
                            }
                            _ => Err("resize arg must be WxH".into()),
                        }
                    }
                    "appearance" => {
                        let l = label.clone();
                        let mode = req.arg.clone();
                        on_main_thread(&app, move |a| imp::appearance(a, &l, &mode))
                            .map(|_| "done".to_string())
                    }
                    other => Err(format!("unknown cmd {other}")),
                }
            }
        };
        let res = match &out {
            Ok(s) => format!("{{\"ok\":true,\"result\":{}}}", serde_json::to_string(s).unwrap_or_default()),
            Err(e) => format!("{{\"ok\":false,\"error\":{}}}", serde_json::to_string(e).unwrap_or_default()),
        };
        let _ = std::fs::write(RES_PATH, res);
    });
}
