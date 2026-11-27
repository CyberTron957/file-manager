//! Tool dialogs in windows of their own.
//!
//! Print, the image and PDF editors, Compress and the other tools open in a
//! window centred on the screen (sized to the dialog, or large for the
//! editors) that can sit past the file window's edges or on another
//! display. While shown it's a child of the file window that opened it, so
//! it stays above that window and moves with it.
//!
//! The windows (`tool-N`) are kept and reused: closing one hides it until
//! the next tool, and one is made ahead of time, so a tool opens at once.
//! The dialog to show travels as JSON: a window still loading asks for it
//! once it's ready (`tool_window_ready`), a ready one is sent it
//! (`tool:show`). The window lays the dialog out while hidden, then asks to
//! be sized and shown (`tool_window_reveal`).

use crate::winstate::{self, Frame};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;
use tauri::{
    command, AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, TitleBarStyle, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

static SEQ: AtomicUsize = AtomicUsize::new(1);

#[derive(Default)]
struct Slot {
    /// The file window the dialog belongs to (None while idle).
    parent: Option<String>,
    /// The dialog, until the window takes it.
    pending: Option<String>,
    /// The page has loaded and listens for `tool:show`.
    ready: bool,
    /// Showing, or about to show, a dialog.
    busy: bool,
    /// The dialog is a large one, whose size is remembered.
    large: bool,
    /// The size this code last gave the window, so that resize isn't taken
    /// for the user's.
    placed: Option<(f64, f64)>,
    /// Bumped by every open, reveal and close, so a fade-out that finishes
    /// after the window was reused doesn't hide it.
    gen: u64,
    /// Showing Settings, which there is only ever one of.
    settings: bool,
}

static SLOTS: Mutex<BTreeMap<String, Slot>> = Mutex::new(BTreeMap::new());
/// File windows whose closing already closes their tool windows.
static HOOKED: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn slots() -> MutexGuard<'static, BTreeMap<String, Slot>> {
    SLOTS.lock().unwrap_or_else(|e| e.into_inner())
}

const FALLBACK_AREA: Frame = Frame { x: 0.0, y: 25.0, w: 1440.0, h: 875.0 };

/// The large tools' frame: the size the user last gave one, or most of the
/// screen, centred.
fn large_frame(app: &AppHandle, area: Frame) -> Frame {
    let (w, h) = winstate::load(app)
        .tool
        .unwrap_or(((area.w * 0.8).min(1560.0), (area.h * 0.9).min(1120.0)));
    winstate::centred(area, w.max(640.0), h.max(420.0))
}

fn place(w: &WebviewWindow, f: Frame) {
    let _ = w.set_size(LogicalSize::new(f.w, f.h));
    let _ = w.set_position(LogicalPosition::new(f.x, f.y));
}

/// Makes a hidden tool window at the large size, so a dialog can lay itself
/// out at its natural size before the window is fitted to it.
fn create(app: &AppHandle, near: Option<&WebviewWindow>) -> Result<String, String> {
    let label = format!("tool-{}", SEQ.fetch_add(1, Ordering::Relaxed));
    let f = large_frame(app, near.map(winstate::area_of).unwrap_or(FALLBACK_AREA));
    let win = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html?toolwin=1".into()))
        .title("Files")
        .inner_size(f.w, f.h)
        .position(f.x, f.y)
        .min_inner_size(320.0, 160.0)
        .visible(false)
        .focused(false)
        .minimizable(false)
        .devtools(false)
        // The dialog's header is the title bar, with the window buttons in it.
        .title_bar_style(TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(LogicalPosition::new(18.0, 24.0))
        .build()
        .map_err(|e| e.to_string())?;
    slots().insert(label.clone(), Slot::default());

    let app2 = app.clone();
    let label2 = label.clone();
    let w2 = win.clone();
    win.on_window_event(move |e| match e {
        // The red button or ⌘W: the page closes its dialog the way Escape
        // does, so nothing it has to hand back to the file window is lost.
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let _ = app2.emit_to(label2.as_str(), "tool:close-request", ());
        }
        WindowEvent::Resized(size) => {
            let Ok(scale) = w2.scale_factor() else { return };
            let z = size.to_logical::<f64>(scale);
            let theirs = slots().get(&label2).is_some_and(|s| {
                s.busy && s.large && s.placed.is_none_or(|(w, h)| (w - z.width).abs() > 1.0 || (h - z.height).abs() > 1.0)
            });
            if theirs && w2.is_visible().unwrap_or(false) && !w2.is_fullscreen().unwrap_or(false) {
                winstate::set_tool_size(&app2, z.width, z.height);
            }
        }
        WindowEvent::Destroyed => {
            slots().remove(&label2);
        }
        _ => {}
    });
    Ok(label)
}

/// Tool windows never outlive the file window they belong to.
fn hook_parent(app: &AppHandle, parent: &WebviewWindow) {
    let label = parent.label().to_string();
    let mut hooked = HOOKED.lock().unwrap_or_else(|e| e.into_inner());
    if hooked.contains(&label) {
        return;
    }
    hooked.push(label.clone());
    let app2 = app.clone();
    parent.on_window_event(move |e| {
        if !matches!(e, WindowEvent::Destroyed) {
            return;
        }
        let mine: Vec<String> = slots()
            .iter()
            .filter(|(_, s)| s.parent.as_deref() == Some(label.as_str()))
            .map(|(l, _)| l.clone())
            .collect();
        for l in mine {
            if let Some(w) = app2.get_webview_window(&l) {
                let _ = w.destroy();
            }
        }
        HOOKED.lock().unwrap_or_else(|e| e.into_inner()).retain(|p| p != &label);
    });
}

/// Shows a tool dialog (`payload`, JSON) for the file window `parent`, in a
/// free tool window or a new one.
#[command]
pub fn tool_window_open(app: AppHandle, parent: String, payload: String) -> Result<(), String> {
    let parent_win = app
        .get_webview_window(&parent)
        .ok_or_else(|| format!("no window {parent}"))?;
    hook_parent(&app, &parent_win);
    // Settings is one window: ⌘, while it's open brings it forward (on the
    // pane asked for) instead of opening another.
    let is_settings = serde_json::from_str::<serde_json::Value>(&payload)
        .ok()
        .and_then(|v| v["modal"]["kind"].as_str().map(|k| k == "settings"))
        .unwrap_or(false);
    if is_settings {
        let open = slots().iter().find(|(_, s)| s.busy && s.settings).map(|(l, _)| l.clone());
        if let Some(label) = open {
            if let Some(w) = app.get_webview_window(&label) {
                app.emit_to(label.as_str(), "tool:show", payload).map_err(|e| e.to_string())?;
                let _ = w.set_focus();
                return Ok(());
            }
        }
    }
    let free = slots().iter().find(|(_, s)| !s.busy).map(|(l, _)| l.clone());
    let label = match free {
        Some(l) => l,
        None => create(&app, Some(&parent_win))?,
    };
    let send_now = {
        let mut g = slots();
        let s = g.get_mut(&label).ok_or("the tool window closed")?;
        s.busy = true;
        s.settings = is_settings;
        s.parent = Some(parent);
        s.large = false;
        s.placed = None;
        s.gen += 1;
        s.pending = if s.ready { None } else { Some(payload.clone()) };
        s.ready
    };
    if send_now {
        app.emit_to(label.as_str(), "tool:show", payload).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Called by a tool window once it listens for `tool:show`: hands over the
/// dialog it was opened for, if that came first.
#[command]
pub fn tool_window_ready(window: WebviewWindow) -> Option<String> {
    let mut g = slots();
    let s = g.entry(window.label().to_string()).or_default();
    s.ready = true;
    s.pending.take()
}

/// Called by a tool window once its dialog is laid out: sizes it (`w`×`h`,
/// or the large frame), centres it on its file window's screen and fades it
/// in above that window, with the keyboard.
#[command]
pub fn tool_window_reveal(app: AppHandle, window: WebviewWindow, title: String, w: f64, h: f64, large: bool) -> Result<(), String> {
    let label = window.label().to_string();
    let parent = {
        let mut g = slots();
        let s = g.get_mut(&label).ok_or("not a tool window")?;
        if !s.busy {
            return Ok(()); // closed before it was ready to show
        }
        s.large = large;
        s.gen += 1;
        s.parent.clone()
    };
    let parent_win = parent.and_then(|p| app.get_webview_window(&p));
    let area = winstate::area_of(parent_win.as_ref().unwrap_or(&window));
    let f = if large { large_frame(&app, area) } else { winstate::centred(area, w, h) };
    if let Some(s) = slots().get_mut(&label) {
        s.placed = Some((f.w, f.h));
    }
    let _ = window.set_title(&title);
    place(&window, f);
    #[cfg(target_os = "macos")]
    crate::macwin::reveal(parent_win.as_ref(), &window, !window.is_visible().unwrap_or(false));
    #[cfg(not(target_os = "macos"))]
    let _ = window.show();
    let _ = window.set_focus();
    Ok(())
}

/// Called when a dialog's content grows or shrinks: the window follows its
/// height (and, after a new interface size, its width). The top left stays
/// put, so the dialog doesn't jump about; it moves only when it would run off
/// the screen.
#[command]
pub fn tool_window_fit(window: WebviewWindow, h: f64, w: Option<f64>) {
    let large = slots().get(window.label()).is_none_or(|s| s.large || !s.busy);
    if large || !window.is_visible().unwrap_or(false) {
        return;
    }
    let (Ok(scale), Ok(pos), Ok(size)) = (window.scale_factor(), window.outer_position(), window.inner_size()) else {
        return;
    };
    let p = pos.to_logical::<f64>(scale);
    let z = size.to_logical::<f64>(scale);
    let area = winstate::area_of(&window);
    let h = h.min(area.h - 24.0).max(120.0).round();
    // A width only comes with a new interface size; otherwise the user's stays.
    let w = w.map_or(z.width, |w| w.min(area.w - 24.0).max(200.0).round());
    if (h - z.height).abs() < 2.0 && (w - z.width).abs() < 2.0 {
        return;
    }
    let bottom = area.y + area.h - 12.0;
    let y = if p.y + h > bottom { (bottom - h).max(area.y + 12.0) } else { p.y };
    let right = area.x + area.w - 12.0;
    let x = if p.x + w > right { (right - w).max(area.x + 12.0) } else { p.x };
    if let Some(s) = slots().get_mut(window.label()) {
        s.placed = Some((w, h));
    }
    place(&window, Frame { x, y, w, h });
}

/// Closes a tool window's dialog: fades the window out and hides it for the
/// next tool (or closes it, when another free one is already waiting), and
/// gives the keyboard back to the file window.
#[command]
pub fn tool_window_close(app: AppHandle, window: WebviewWindow) {
    let label = window.label().to_string();
    let (gen, parent, keep) = {
        let mut g = slots();
        let other_free = g.iter().any(|(l, s)| l != &label && !s.busy);
        let Some(s) = g.get_mut(&label) else { return };
        s.busy = false;
        s.settings = false;
        s.pending = None;
        s.large = false;
        s.placed = None;
        s.gen += 1;
        (s.gen, s.parent.take(), !other_free)
    };
    if let Some(p) = parent.as_deref().and_then(|p| app.get_webview_window(p)) {
        let _ = p.set_focus();
    }
    let visible = window.is_visible().unwrap_or(false);
    #[cfg(target_os = "macos")]
    if visible {
        crate::macwin::animate(&window, 0.0, 0.14);
    }
    let wait = if visible && cfg!(target_os = "macos") { 150 } else { 0 };
    let app2 = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(wait));
        let app3 = app2.clone();
        let _ = app2.run_on_main_thread(move || {
            if slots().get(&label).map(|s| s.gen) != Some(gen) {
                return; // reused meanwhile
            }
            let Some(w) = app3.get_webview_window(&label) else { return };
            if !keep {
                let _ = w.destroy();
                return;
            }
            let _ = w.hide();
            // Back to the large size, ready to lay out the next dialog.
            place(&w, large_frame(&app3, winstate::area_of(&w)));
            let _ = app3.emit_to(label.as_str(), "tool:hidden", ());
        });
    });
}

/// Makes a hidden tool window ahead of time (near the calling file window),
/// so the first tool opens at once.
#[command]
pub fn tool_window_prewarm(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    if !slots().is_empty() {
        return Ok(());
    }
    create(&app, Some(&window)).map(|_| ())
}
