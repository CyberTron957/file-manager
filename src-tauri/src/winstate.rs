//! Remembers how the user left their windows: where the last file window
//! was and how big (or that it was zoomed to fill the screen), and the size
//! they gave Quick Look. New windows and the next launch open that way.
//!
//! Kept in `window-state.json` in the app's config folder, written by one
//! background thread a moment after the last move or resize, so dragging a
//! window round never writes on every frame.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Monitor, WebviewWindow, WindowEvent};

/// A window's outer top-left and inner size, in logical points.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
pub struct Frame {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct State {
    /// The last file window's frame (its un-zoomed frame when zoomed).
    #[serde(default)]
    pub window: Option<Frame>,
    /// It filled the screen (green button / double-click on the toolbar).
    #[serde(default)]
    pub maximized: bool,
    /// Quick Look's size, once the user has resized it.
    #[serde(default)]
    pub quicklook: Option<(f64, f64)>,
    /// The size of the large tool windows (Print, the editors), once the
    /// user has resized one.
    #[serde(default)]
    pub tool: Option<(f64, f64)>,
}

static STATE: Mutex<Option<State>> = Mutex::new(None);
static SAVER: OnceLock<Mutex<mpsc::Sender<State>>> = OnceLock::new();

/// Gap between a cascaded window and the one it would have covered.
const CASCADE: f64 = 26.0;

fn file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("window-state.json"))
}

pub fn load(app: &AppHandle) -> State {
    let mut g = STATE.lock().unwrap_or_else(|e| e.into_inner());
    if g.is_none() {
        let read = file(app)
            .and_then(|p| std::fs::read(p).ok())
            .and_then(|b| serde_json::from_slice::<State>(&b).ok())
            .unwrap_or_default();
        *g = Some(read);
    }
    g.clone().unwrap_or_default()
}

fn update(app: &AppHandle, f: impl FnOnce(&mut State)) {
    let snapshot = {
        let _ = load(app);
        let mut g = STATE.lock().unwrap_or_else(|e| e.into_inner());
        let s = g.get_or_insert_with(State::default);
        let before = s.clone();
        f(s);
        if *s == before {
            return;
        }
        s.clone()
    };
    let tx = SAVER.get_or_init(|| Mutex::new(start_saver(app.clone())));
    if let Ok(tx) = tx.lock() {
        let _ = tx.send(snapshot);
    }
}

/// Writes the newest state once 400 ms pass without another change.
fn start_saver(app: AppHandle) -> mpsc::Sender<State> {
    let (tx, rx) = mpsc::channel::<State>();
    std::thread::spawn(move || {
        while let Ok(mut latest) = rx.recv() {
            while let Ok(next) = rx.recv_timeout(Duration::from_millis(400)) {
                latest = next;
            }
            if let Some(p) = file(&app) {
                if let Some(dir) = p.parent() {
                    let _ = std::fs::create_dir_all(dir);
                }
                if let Ok(json) = serde_json::to_vec_pretty(&latest) {
                    let tmp = p.with_extension("json.tmp");
                    if std::fs::write(&tmp, json).is_ok() {
                        let _ = std::fs::rename(&tmp, &p);
                    }
                }
            }
        }
    });
    tx
}

/// A monitor's usable area (no menu bar or Dock), in logical points.
pub fn work_area(m: &Monitor) -> Frame {
    let s = m.scale_factor();
    let r = m.work_area();
    let p = r.position.to_logical::<f64>(s);
    let z = r.size.to_logical::<f64>(s);
    Frame { x: p.x, y: p.y, w: z.width, h: z.height }
}

/// The usable area of the display `win` is on (the main display when it
/// can't tell).
pub fn area_of(win: &WebviewWindow) -> Frame {
    win.current_monitor()
        .ok()
        .flatten()
        .or_else(|| win.primary_monitor().ok().flatten())
        .map(|m| work_area(&m))
        .unwrap_or(Frame { x: 0.0, y: 25.0, w: 1440.0, h: 875.0 })
}

/// A `w`×`h` frame centred in `area`, shrunk to fit inside it with a margin.
pub fn centred(area: Frame, w: f64, h: f64) -> Frame {
    let w = w.min(area.w - 32.0).max(200.0).round();
    let h = h.min(area.h - 24.0).max(120.0).round();
    Frame { x: (area.x + (area.w - w) / 2.0).round(), y: (area.y + (area.h - h) / 2.0).round(), w, h }
}

/// Whether enough of `f` (its title bar) is on some display to grab it.
fn reachable(app: &AppHandle, f: &Frame) -> bool {
    let Ok(monitors) = app.available_monitors() else { return true };
    monitors.iter().any(|m| {
        let a = work_area(m);
        let (cx, ty) = (f.x + f.w / 2.0, f.y + 14.0);
        cx >= a.x && cx <= a.x + a.w && ty >= a.y - 4.0 && ty <= a.y + a.h - 20.0
    })
}

fn outer_pos(w: &WebviewWindow) -> Option<(f64, f64)> {
    let s = w.scale_factor().ok()?;
    let p = w.outer_position().ok()?.to_logical::<f64>(s);
    Some((p.x, p.y))
}

/// Where a new file window should open: the remembered frame, nudged down
/// and right past any open window it would land exactly on (as Finder
/// cascades), or None to centre a default-sized one.
pub fn initial_frame(app: &AppHandle) -> Option<(Frame, bool)> {
    let st = load(app);
    let mut f = st.window?;
    if !reachable(app, &f) {
        return None;
    }
    let taken: Vec<(f64, f64)> = app
        .webview_windows()
        .into_iter()
        .filter(|(label, w)| is_file_window(label) && w.is_visible().unwrap_or(false))
        .filter_map(|(_, w)| outer_pos(&w))
        .collect();
    for _ in 0..12 {
        if !taken.iter().any(|(x, y)| (x - f.x).abs() < 6.0 && (y - f.y).abs() < 6.0) {
            break;
        }
        let next = Frame { x: f.x + CASCADE, y: f.y + CASCADE, ..f };
        if !reachable(app, &next) {
            break;
        }
        f = next;
    }
    Some((f, st.maximized))
}

/// The windows whose frame is remembered: the configured one and spawned ones.
pub fn is_file_window(label: &str) -> bool {
    label == "main" || label.starts_with("win-")
}

/// Puts an already-built window (the configured `main`) where the user left
/// the last one.
pub fn restore(win: &WebviewWindow) {
    let app = win.app_handle();
    if let Some((f, maximized)) = initial_frame(app) {
        let _ = win.set_size(LogicalSize::new(f.w, f.h));
        let _ = win.set_position(LogicalPosition::new(f.x, f.y));
        if maximized {
            let _ = win.maximize();
        }
    }
}

/// AppKit can reset the overlay title bar after the webview sets its inset.
/// Match the 52-point toolbar in layout.css, even when web content is zoomed.
#[cfg(target_os = "macos")]
fn align_controls(win: &WebviewWindow) {
    use objc2_app_kit::{NSWindow, NSWindowButton};
    let w = win.clone();
    // Wait for AppKit to finish laying out the overlay on focus changes.
    let Ok(when) = dispatch2::DispatchTime::try_from(Duration::from_millis(50)) else { return };
    let _ = dispatch2::DispatchQueue::main().after(when, move || {
        if w.is_fullscreen().unwrap_or(true) {
            return;
        }
        let Ok(ptr) = w.ns_window() else { return };
        // The webview owns this NSWindow. Only access its views on the main thread.
        let window = unsafe { &*ptr.cast::<NSWindow>() };
        let Some(close) = window.standardWindowButton(NSWindowButton::CloseButton) else { return };
        // Use the same title bar container as Wry. Leave the button spacing to AppKit.
        let Some(bar) = (unsafe { close.superview().and_then(|v| v.superview()) }) else { return };
        let mut frame = bar.frame();
        let height = window.frame().size.height;
        let button = close.convertRect_toView(close.bounds(), None);
        let center = height - button.origin.y - button.size.height / 2.0;
        let delta = 26.0 - center;
        let target = frame.size.height + delta;
        if delta.abs() < 0.5 || !(24.0..=60.0).contains(&target) {
            return;
        }
        frame.size.height = target;
        frame.origin.y = height - target;
        bar.setFrame(frame);
    });
}

/// Follows a file window's moves and resizes from now on.
pub fn track(win: &WebviewWindow) {
    let w = win.clone();
    #[cfg(target_os = "macos")]
    {
        use tauri::Listener;
        align_controls(win);
        let target = win.clone();
        win.listen("file-title-updated", move |_| align_controls(&target));
    }
    win.on_window_event(move |e| {
        #[cfg(target_os = "macos")]
        if matches!(e, WindowEvent::Resized(_) | WindowEvent::Focused(_)) {
            align_controls(&w);
        }
        if !matches!(e, WindowEvent::Moved(_) | WindowEvent::Resized(_)) {
            return;
        }
        // Minimizing reports a move off screen; ignore it.
        if w.is_minimized().unwrap_or(false) || !w.is_visible().unwrap_or(true) {
            return;
        }
        let zoomed = w.is_maximized().unwrap_or(false) || w.is_fullscreen().unwrap_or(false);
        let app = w.app_handle();
        if zoomed {
            update(app, |s| s.maximized = true);
            return;
        }
        let Ok(scale) = w.scale_factor() else { return };
        let (Ok(pos), Ok(size)) = (w.outer_position(), w.inner_size()) else { return };
        let p = pos.to_logical::<f64>(scale);
        let z = size.to_logical::<f64>(scale);
        if z.width < 100.0 || z.height < 100.0 {
            return;
        }
        let f = Frame { x: p.x.round(), y: p.y.round(), w: z.width.round(), h: z.height.round() };
        update(app, |s| {
            s.window = Some(f);
            s.maximized = false;
        });
    });
}

/// Remembers the size the user gave Quick Look.
#[allow(dead_code)] // called from the Quick Look window code in window.rs
pub fn set_quicklook_size(app: &AppHandle, w: f64, h: f64) {
    update(app, |s| s.quicklook = Some((w.round(), h.round())));
}

/// Remembers the size the user gave a large tool window.
pub fn set_tool_size(app: &AppHandle, w: f64, h: f64) {
    update(app, |s| s.tool = Some((w.round(), h.round())));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_or_partial_files_still_load() {
        let s: State = serde_json::from_str("{}").unwrap();
        assert_eq!(s, State::default());
        let s: State = serde_json::from_str(r#"{"window":{"x":10,"y":20,"w":900,"h":600}}"#).unwrap();
        assert_eq!(s.window, Some(Frame { x: 10.0, y: 20.0, w: 900.0, h: 600.0 }));
        assert!(!s.maximized);
        assert_eq!(s.quicklook, None);
        assert_eq!(s.tool, None);
    }

    #[test]
    fn centred_frames_fit_the_screen() {
        let area = Frame { x: 0.0, y: 25.0, w: 1440.0, h: 875.0 };
        assert_eq!(centred(area, 440.0, 300.0), Frame { x: 500.0, y: 313.0, w: 440.0, h: 300.0 });
        // Too big: shrunk to the screen less a margin, still centred.
        let f = centred(area, 3000.0, 3000.0);
        assert_eq!((f.w, f.h), (1408.0, 851.0));
        assert_eq!((f.x, f.y), (16.0, 37.0));
    }

    #[test]
    fn labels_that_are_file_windows() {
        assert!(is_file_window("main"));
        assert!(is_file_window("win-3"));
        assert!(!is_file_window("ql-win-3"));
    }
}
