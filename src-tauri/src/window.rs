//! Multi-window support + the shared file clipboard.
//!
//! Every window runs the same frontend; the starting directory travels in
//! the URL (`index.html?dir=…`). The file clipboard lives in Rust so a copy
//! in one window can be pasted in another — the JS store is only a cache
//! for the current window.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::window::{Effect, EffectState, EffectsBuilder};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, TitleBarStyle, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use crate::winstate;
use tauri::command;

static WINDOW_SEQ: AtomicUsize = AtomicUsize::new(1);

/// Spawn a Files window at `dir` (home when None). Shared by the
/// `open_new_window` command and the macOS reopen/opened run events.
pub fn spawn_window(app: &AppHandle, dir: Option<&str>) -> Result<(), String> {
    let n = WINDOW_SEQ.fetch_add(1, Ordering::Relaxed);
    let url = match dir {
        Some(d) => WebviewUrl::App(format!("index.html?dir={}", urlencoding::encode(d)).into()),
        None => WebviewUrl::App("index.html".into()),
    };
    // Where the user left the last window (cascaded off any window already
    // there), else a default-sized one in the middle of the screen.
    let frame = winstate::initial_frame(app);
    let builder = WebviewWindowBuilder::new(app, format!("win-{n}"), url)
        .title("Files")
        .min_inner_size(700.0, 450.0)
        // No Web Inspector, even in debug builds: it put "Inspect Element"
        // in every right-click menu the app doesn't draw itself.
        .devtools(false)
        // Same chrome as the configured main window: the toolbar *is* the
        // title bar (traffic lights centred in it), and the window is a
        // native sidebar-material vibrancy surface that the transparent
        // webview's glass panes sit on. Vibrancy turns opaque by itself
        // under Reduce Transparency.
        .title_bar_style(TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(LogicalPosition::new(20.0, 24.0))
        .transparent(true)
        .effects(
            EffectsBuilder::new()
                .effect(Effect::Sidebar)
                .state(EffectState::FollowsWindowActiveState)
                .build(),
        );
    let builder = match frame {
        Some((f, _)) => builder.inner_size(f.w, f.h).position(f.x, f.y),
        None => builder.inner_size(1100.0, 700.0).center(),
    };
    let win = builder.build().map_err(|e| e.to_string())?;
    if matches!(frame, Some((_, true))) {
        let _ = win.maximize();
    }
    winstate::track(&win);
    Ok(())
}

#[command]
pub fn open_new_window(app: AppHandle, path: Option<String>) -> Result<(), String> {
    spawn_window(&app, path.as_deref())
}

// ── Quick Look window ───────────────────────────────────────
//
// The preview floats in a window of its own, large and centred on the
// screen the file window is on — however small that window is or wherever
// it sits — and it can be moved or sized past the file window's edges (or
// onto another display). One per file window, labelled `ql-<parent>`.
//
// It's made once and then kept: closing hides it, so the next Space opens
// at once, and it fades in only after the new file is drawn
// (`quicklook_reveal`, called by the window itself) instead of flashing up
// empty or showing the last file. While shown it's a child of its file
// window, so it stays above it and moves with it. The parent keeps keyboard
// focus, so arrows keep walking the file list.

fn quicklook_label(parent: &str) -> String {
    format!("ql-{parent}")
}

/// Bumped by every reveal and close, so a fade-out that ends after Quick
/// Look was opened again doesn't hide it.
static QL_GEN: Mutex<Vec<(String, u64)>> = Mutex::new(Vec::new());

fn ql_gen(label: &str, bump: bool) -> u64 {
    let mut g = QL_GEN.lock().unwrap_or_else(|e| e.into_inner());
    let i = match g.iter().position(|(l, _)| l == label) {
        Some(i) => i,
        None => {
            g.push((label.to_string(), 0));
            g.len() - 1
        }
    };
    if bump {
        g[i].1 += 1;
    }
    g[i].1
}

/// File windows whose close already tears down their Quick Look window.
static QL_HOOKED: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// Quick Look's frame: the size the user last gave it, or most of the
/// screen, centred on the display its file window is on.
fn quicklook_frame(app: &AppHandle, parent: &WebviewWindow) -> winstate::Frame {
    let area = parent
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| parent.primary_monitor().ok().flatten())
        .map(|m| winstate::work_area(&m))
        .unwrap_or(winstate::Frame { x: 0.0, y: 25.0, w: 1440.0, h: 875.0 });
    let fit = |v: f64, lo: f64, hi: f64| v.max(lo.min(hi)).min(hi);
    let (w, h) = match winstate::load(app).quicklook {
        Some((w, h)) => (w, h),
        None => ((area.w * 0.72).min(1800.0), (area.h * 0.86).min(1250.0)),
    };
    let w = fit(w, 480.0, area.w - 32.0).round();
    let h = fit(h, 360.0, area.h - 24.0).round();
    winstate::Frame {
        x: (area.x + (area.w - w) / 2.0).round(),
        y: (area.y + (area.h - h) / 2.0).round(),
        w,
        h,
    }
}

#[command]
pub fn quicklook_open(app: AppHandle, parent: String) -> Result<(), String> {
    let label = quicklook_label(&parent);
    let parent_win = app
        .get_webview_window(&parent)
        .ok_or_else(|| format!("no window {parent}"))?;
    let f = quicklook_frame(&app, &parent_win);

    if let Some(w) = app.get_webview_window(&label) {
        // Kept from last time: re-centre it while it's still hidden. It
        // shows itself once the file is drawn.
        if !w.is_visible().unwrap_or(false) {
            let _ = w.set_size(LogicalSize::new(f.w, f.h));
            let _ = w.set_position(LogicalPosition::new(f.x, f.y));
        }
        return Ok(());
    }

    let url = WebviewUrl::App(
        format!("index.html?quicklook={}", urlencoding::encode(&parent)).into(),
    );
    let win = WebviewWindowBuilder::new(&app, &label, url)
        .title("Quick Look")
        .inner_size(f.w, f.h)
        .min_inner_size(320.0, 240.0)
        .position(f.x, f.y)
        // Shown by quicklook_reveal once the preview is drawn.
        .visible(false)
        // Opening it must not take the keyboard from the file list.
        .focused(false)
        .minimizable(false)
        .devtools(false)
        // The preview's own header is the title bar; the window buttons
        // sit in it, vertically centred on its 44 px.
        .title_bar_style(TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(LogicalPosition::new(14.0, 20.0))
        .build()
        .map_err(|e| e.to_string())?;

    // Closing it any way (its ×, the red button, ⌘W) only hides it for next
    // time, and the parent drops its "preview open" state. A size the user
    // gives it is remembered.
    let app2 = app.clone();
    let parent2 = parent.clone();
    let label2 = label.clone();
    let w2 = win.clone();
    win.on_window_event(move |e| match e {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            quicklook_hide(&app2, &label2);
            let _ = app2.emit_to(parent2.as_str(), "ql:closed", ());
        }
        WindowEvent::Resized(size) => {
            if w2.is_visible().unwrap_or(false) && !w2.is_fullscreen().unwrap_or(false) {
                if let Ok(s) = w2.scale_factor() {
                    let z = size.to_logical::<f64>(s);
                    if z.width >= 200.0 && z.height >= 150.0 {
                        winstate::set_quicklook_size(&app2, z.width, z.height);
                    }
                }
            }
        }
        WindowEvent::Destroyed => {
            let _ = app2.emit_to(parent2.as_str(), "ql:closed", ());
        }
        _ => {}
    });

    // And it never outlives the file window it belongs to.
    let mut hooked = QL_HOOKED.lock().map_err(|e| e.to_string())?;
    if !hooked.contains(&parent) {
        hooked.push(parent.clone());
        let app3 = app.clone();
        let label3 = label.clone();
        let parent3 = parent.clone();
        parent_win.on_window_event(move |e| {
            if matches!(e, WindowEvent::Destroyed) {
                if let Some(w) = app3.get_webview_window(&label3) {
                    let _ = w.destroy();
                }
                if let Ok(mut h) = QL_HOOKED.lock() {
                    h.retain(|p| p != &parent3);
                }
            }
        });
    }
    Ok(())
}

/// Called by the Quick Look window once the new file is drawn: fades it in
/// above its file window without taking the keyboard.
#[command]
pub fn quicklook_reveal(app: AppHandle, window: WebviewWindow) {
    let label = window.label().to_string();
    let Some(parent) = label.strip_prefix("ql-") else { return };
    ql_gen(&label, true);
    #[cfg(target_os = "macos")]
    {
        let from_clear = !window.is_visible().unwrap_or(false);
        let parent_win = app.get_webview_window(parent);
        fade::reveal(parent_win.as_ref(), &window, from_clear);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, parent);
        let _ = window.show();
    }
}

#[command]
pub fn quicklook_close(app: AppHandle, parent: String) {
    quicklook_hide(&app, &quicklook_label(&parent));
}

/// Fades Quick Look out and hides it, then tells it to drop its file.
fn quicklook_hide(app: &AppHandle, label: &str) {
    let Some(w) = app.get_webview_window(label) else { return };
    if !w.is_visible().unwrap_or(false) {
        return;
    }
    let gen = ql_gen(label, true);
    #[cfg(target_os = "macos")]
    fade::animate(&w, 0.0, 0.14);
    let app2 = app.clone();
    let label2 = label.to_string();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(if cfg!(target_os = "macos") { 150 } else { 0 }));
        let app3 = app2.clone();
        let _ = app2.run_on_main_thread(move || {
            if ql_gen(&label2, false) != gen {
                return; // opened again meanwhile
            }
            if let Some(w) = app3.get_webview_window(&label2) {
                let _ = w.hide();
                let _ = app3.emit_to(label2.as_str(), "ql:hidden", ());
            }
        });
    });
}

/// Window fades and child-window attachment, which Tauri doesn't expose.
#[cfg(target_os = "macos")]
use crate::macwin as fade;

// ── Shared clipboard ────────────────────────────────────────

#[derive(Clone, Serialize, Deserialize)]
pub struct ClipboardEntry {
    pub op: String,
    pub paths: Vec<String>,
}

#[derive(Default)]
pub struct SharedClipboard(pub Mutex<Option<ClipboardEntry>>);

#[command]
pub fn clipboard_set(
    state: tauri::State<'_, SharedClipboard>,
    entry: Option<ClipboardEntry>,
) -> Result<(), String> {
    *state.0.lock().map_err(|e| e.to_string())? = entry;
    Ok(())
}

#[command]
pub fn clipboard_get(
    state: tauri::State<'_, SharedClipboard>,
) -> Result<Option<ClipboardEntry>, String> {
    Ok(state.0.lock().map_err(|e| e.to_string())?.clone())
}

/// Home dir for windows spawned outside a frontend context (reopen events).
pub fn home_dir() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clipboard_roundtrip() {
        let clip = SharedClipboard::default();
        {
            let mut g = clip.0.lock().unwrap();
            *g = Some(ClipboardEntry { op: "copy".into(), paths: vec!["/a".into()] });
        }
        let g = clip.0.lock().unwrap();
        assert_eq!(g.as_ref().unwrap().paths, vec!["/a".to_string()]);
    }
}
