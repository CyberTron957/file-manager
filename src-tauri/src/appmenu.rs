//! The macOS menu bar: Files, File, Edit, View, Go, Tools, Window, Help.
//!
//! Items are plain ids. Choosing one sends the id to the file window in
//! front (`menu` event), which does it with the same store actions as its
//! toolbar and keyboard (src/menuBar.ts). That window also keeps the ticks,
//! greyed-out items and labels in step with what it shows (`menu_sync`).
//!
//! Shortcuts reach the page first (WKWebView hands key equivalents to the
//! page before the menu), so App.tsx's key handler still owns the keys it
//! knows; the menu only acts on a key the page lets through.
//!
//! Edit's Cut/Copy/Paste/Undo/Redo/Select All work on text as well as files:
//! the file window decides which (a text field has the keyboard, or not)
//! and asks for the text action through `menu_native_edit`; in any other
//! window (a tool dialog, Quick Look) they go straight to the text.

use std::collections::HashMap;
use std::sync::Mutex;

use serde::Deserialize;
use tauri::menu::{AboutMetadata, CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow, Wry};

/// Handles to the items whose state changes, by id, and the file window the
/// menu last spoke for.
#[derive(Default)]
pub struct MenuHandles {
    items: Mutex<HashMap<String, MenuItem<Wry>>>,
    checks: Mutex<HashMap<String, CheckMenuItem<Wry>>>,
    active: Mutex<Option<String>>,
}

/// One entry of a submenu.
enum E<'a> {
    /// id, title, shortcut
    Item(&'a str, &'a str, Option<&'a str>),
    /// A tick-able item: id, title, shortcut
    Check(&'a str, &'a str, Option<&'a str>),
    Sep,
    Native(PredefinedMenuItem<Wry>),
    Sub(Submenu<Wry>),
}
use E::*;

fn submenu(app: &AppHandle, h: &MenuHandles, title: &str, entries: Vec<E>) -> tauri::Result<Submenu<Wry>> {
    let sub = Submenu::new(app, title, true)?;
    for e in entries {
        match e {
            Item(id, text, accel) => {
                let it = MenuItem::with_id(app, id, text, true, accel)?;
                h.items.lock().unwrap().insert(id.to_string(), it.clone());
                sub.append(&it)?;
            }
            Check(id, text, accel) => {
                let it = CheckMenuItem::with_id(app, id, text, true, false, accel)?;
                h.checks.lock().unwrap().insert(id.to_string(), it.clone());
                sub.append(&it)?;
            }
            Sep => sub.append(&PredefinedMenuItem::separator(app)?)?,
            Native(it) => sub.append(&it)?,
            Sub(s) => sub.append(&s)?,
        }
    }
    Ok(sub)
}

/// Builds the menu bar, sets it and starts handling it. Called once from setup.
pub fn install(app: &AppHandle) -> tauri::Result<()> {
    let h = app.state::<MenuHandles>();
    let h = h.inner();

    let about = PredefinedMenuItem::about(
        app,
        Some("About Files"),
        Some(AboutMetadata {
            name: Some("Files".into()),
            version: Some(app.package_info().version.to_string()),
            ..Default::default()
        }),
    )?;
    let app_menu = submenu(app, h, "Files", vec![
        Native(about),
        Sep,
        Item("settings", "Settings…", Some("Cmd+Comma")),
        Sep,
        Native(PredefinedMenuItem::services(app, None)?),
        Sep,
        Native(PredefinedMenuItem::hide(app, Some("Hide Files"))?),
        Native(PredefinedMenuItem::hide_others(app, None)?),
        Native(PredefinedMenuItem::show_all(app, None)?),
        Sep,
        Native(PredefinedMenuItem::quit(app, Some("Quit Files"))?),
    ])?;

    let file = submenu(app, h, "File", vec![
        Item("new_window", "New Window", Some("Cmd+N")),
        Item("new_tab", "New Tab", Some("Cmd+T")),
        Item("new_folder", "New Folder", Some("Shift+Cmd+N")),
        Item("new_file", "New File", Some("Alt+Cmd+N")),
        Sep,
        Item("open", "Open", Some("Cmd+O")),
        Item("open_terminal", "Open in Terminal", None),
        Item("quick_look", "Quick Look", Some("Cmd+Y")),
        Item("get_info", "Get Info", Some("Cmd+I")),
        Item("rename", "Rename", None),
        Sep,
        Item("copy_to_pane", "Copy to Other Pane", Some("F5")),
        Item("move_to_pane", "Move to Other Pane", Some("F6")),
        Sep,
        Item("compress", "Compress…", None),
        Item("zip_submit", "Zip for Submission…", None),
        Item("print", "Print…", Some("Cmd+P")),
        Sep,
        Item("trash", "Move to Trash", Some("Cmd+Backspace")),
        Sep,
        Item("close_tab", "Close Tab", Some("Cmd+W")),
        Item("close_window", "Close Window", Some("Shift+Cmd+W")),
    ])?;

    let edit = submenu(app, h, "Edit", vec![
        Item("undo", "Undo", Some("Cmd+Z")),
        Item("redo", "Redo", Some("Shift+Cmd+Z")),
        Sep,
        Item("cut", "Cut", Some("Cmd+X")),
        Item("copy", "Copy", Some("Cmd+C")),
        Item("paste", "Paste", Some("Cmd+V")),
        Item("select_all", "Select All", Some("Cmd+A")),
        Sep,
        Item("copy_path", "Copy Path", Some("Alt+Cmd+C")),
        Sep,
        Item("find", "Find", Some("Cmd+F")),
        Item("find_file", "Find a File…", Some("Cmd+K")),
    ])?;

    let sort = submenu(app, h, "Sort By", vec![
        Check("sort_name", "Name", None),
        Check("sort_kind", "Kind", None),
        Check("sort_added", "Date Added", None),
        Check("sort_modified", "Date Modified", None),
        Check("sort_created", "Date Created", None),
        Check("sort_opened", "Date Last Opened", None),
        Check("sort_size", "Size", None),
        Sep,
        Check("sort_asc", "Ascending", None),
        Check("sort_desc", "Descending", None),
        Sep,
        Check("folders_first", "Keep Folders on Top", None),
    ])?;
    let group = submenu(app, h, "Group By", vec![
        Check("group_none", "None", None),
        Check("group_kind", "Kind", None),
        Check("group_date", "Date", None),
        Check("group_size", "Size", None),
        Check("group_name", "Name", None),
    ])?;
    let view = submenu(app, h, "View", vec![
        Check("view_list", "as List", Some("Cmd+1")),
        Check("view_icons", "as Icons", Some("Cmd+2")),
        Sep,
        Sub(sort),
        Sub(group),
        Sep,
        Check("hidden", "Show Hidden Files", Some("Shift+Cmd+Period")),
        Check("compact", "Compact Layout", None),
        Check("git_panel", "Show Git Panel", Some("Shift+Cmd+G")),
        Sep,
        Check("split_view", "Split View", Some("Cmd+Backslash")),
        Item("add_pane", "Add Pane", Some("Shift+Cmd+Backslash")),
        Item("next_pane", "Switch to Next Pane", Some("Alt+Cmd+Backslash")),
        Item("close_pane", "Close Pane", None),
        Sep,
        Item("icons_bigger", "Make Icons Bigger", Some("Cmd+Equal")),
        Item("icons_smaller", "Make Icons Smaller", Some("Cmd+Minus")),
        Sep,
        Item("refresh", "Refresh", Some("Cmd+R")),
        Sep,
        Native(PredefinedMenuItem::fullscreen(app, None)?),
    ])?;

    let go = submenu(app, h, "Go", vec![
        Item("back", "Back", Some("Cmd+BracketLeft")),
        Item("forward", "Forward", Some("Cmd+BracketRight")),
        Item("up", "Enclosing Folder", Some("Cmd+Up")),
        Sep,
        Item("go_home", "Home", Some("Shift+Cmd+H")),
        Item("go_desktop", "Desktop", Some("Shift+Cmd+D")),
        Item("go_documents", "Documents", Some("Shift+Cmd+O")),
        Item("go_downloads", "Downloads", Some("Alt+Cmd+L")),
        Item("go_applications", "Applications", Some("Shift+Cmd+A")),
        Sep,
        Item("go_to_folder", "Go to Folder…", Some("Cmd+L")),
        Item("connect_server", "Connect to Server…", Some("Shift+Cmd+K")),
    ])?;

    let tools = submenu(app, h, "Tools", vec![
        Item("tool_space", "What's Using Space…", None),
        Item("tool_large_old", "Large && Old Files…", None),
        Item("tool_dupes", "Find Duplicates…", None),
        Item("tool_tidy", "Tidy Up (Sort into Folders)…", None),
        Item("tool_flatten", "Flatten Subfolders…", None),
        Item("tool_compare_folders", "Compare Folders…", None),
        Sep,
        Item("tool_find", "Search Contents…", None),
        Item("tool_meaning", "Search by Meaning…", None),
        Item("tool_replace", "Find && Replace in Files…", None),
        Sep,
        Item("tool_rename_batch", "Rename Items…", None),
        Item("tool_smart_rename", "Smart Rename…", None),
        Item("tool_auto_tag", "Auto-Tag…", None),
        Sep,
        Item("tool_ask", "Ask AI About This Folder…", None),
        Item("tool_explain", "Explain This Project…", None),
        Item("tool_rules", "Folder Rules…", None),
    ])?;

    let window = submenu(app, h, "Window", vec![
        Native(PredefinedMenuItem::minimize(app, None)?),
        Native(PredefinedMenuItem::maximize(app, Some("Zoom"))?),
        Sep,
        Item("next_tab", "Show Next Tab", Some("Shift+Cmd+BracketRight")),
        Item("prev_tab", "Show Previous Tab", Some("Shift+Cmd+BracketLeft")),
        Sep,
        Native(PredefinedMenuItem::bring_all_to_front(app, None)?),
    ])?;

    let help = submenu(app, h, "Help", vec![
        Item("shortcuts", "Keyboard Shortcuts", None),
    ])?;

    let menu = Menu::new(app)?;
    for s in [&app_menu, &file, &edit, &view, &go, &tools, &window, &help] {
        menu.append(s)?;
    }
    app.set_menu(menu)?;
    // macOS lists the open windows under Window, and gives Help its search field.
    window.set_as_windows_menu_for_nsapp()?;
    help.set_as_help_menu_for_nsapp()?;
    app.on_menu_event(on_event);
    Ok(())
}

fn is_file_window(label: &str) -> bool {
    label == "main" || label.starts_with("win-")
}

fn focused(app: &AppHandle) -> Option<WebviewWindow> {
    app.webview_windows().into_values().find(|w| w.is_focused().unwrap_or(false))
}

/// The file window a menu item is for: the one in front, the one whose
/// Quick Look is in front, else the one the menu last spoke for, else any.
fn target(app: &AppHandle) -> Option<WebviewWindow> {
    if let Some(w) = focused(app) {
        let label = w.label().to_string();
        if is_file_window(&label) {
            return Some(w);
        }
        if let Some(parent) = label.strip_prefix("ql-") {
            if let Some(p) = app.get_webview_window(parent) {
                return Some(p);
            }
        }
    }
    let active = app.state::<MenuHandles>().active.lock().unwrap().clone();
    if let Some(w) = active.and_then(|l| app.get_webview_window(&l)) {
        return Some(w);
    }
    let windows = app.webview_windows();
    windows
        .values()
        .find(|w| is_file_window(w.label()) && w.is_visible().unwrap_or(false))
        .or_else(|| windows.get("main"))
        .cloned()
}

const TEXT_ACTIONS: [&str; 6] = ["undo", "redo", "cut", "copy", "paste", "select_all"];

fn on_event(app: &AppHandle, event: MenuEvent) {
    let id = event.id().as_ref().to_string();
    if id == "close_window" {
        // A close request, so a window with unsaved edits can still ask.
        if let Some(w) = focused(app) {
            let _ = w.close();
        }
        return;
    }
    if TEXT_ACTIONS.contains(&id.as_str()) {
        match focused(app) {
            // A tool dialog or Quick Look: its text.
            Some(w) if !is_file_window(w.label()) => send_text_action(app, &id),
            // A file window (or none in front): it knows whether a text
            // field has its keyboard, and does files otherwise.
            Some(w) => {
                let _ = app.emit_to(w.label(), "menu", &id);
            }
            None => {
                if let Some(w) = target(app) {
                    let _ = app.emit_to(w.label(), "menu", &id);
                }
            }
        }
        return;
    }
    match target(app) {
        Some(w) => {
            let _ = app.emit_to(w.label(), "menu", &id);
        }
        None if id == "new_window" => {
            let _ = crate::window::spawn_window(app, Some(&crate::window::home_dir().to_string_lossy()));
        }
        None => {}
    }
}

/// Sends Cut, Copy, Paste… down the responder chain, to whatever text has
/// the keyboard in the key window.
fn send_text_action(app: &AppHandle, action: &str) {
    #[cfg(target_os = "macos")]
    {
        use objc2::runtime::{AnyObject, Bool, Sel};
        use objc2::{class, msg_send, sel};
        let sel: Sel = match action {
            "undo" => sel!(undo:),
            "redo" => sel!(redo:),
            "cut" => sel!(cut:),
            "copy" => sel!(copy:),
            "paste" => sel!(paste:),
            "select_all" => sel!(selectAll:),
            _ => return,
        };
        let _ = app.run_on_main_thread(move || unsafe {
            let nsapp: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            let none: *mut AnyObject = std::ptr::null_mut();
            let _: Bool = msg_send![nsapp, sendAction: sel, to: none, from: none];
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, action);
}

/// A file window asks for the text action (a text field has its keyboard).
#[tauri::command]
pub fn menu_native_edit(app: AppHandle, action: String) {
    if TEXT_ACTIONS.contains(&action.as_str()) {
        send_text_action(&app, &action);
    }
}

#[derive(Deserialize)]
pub struct MenuSync {
    #[serde(default)]
    checks: HashMap<String, bool>,
    #[serde(default)]
    enabled: HashMap<String, bool>,
    #[serde(default)]
    labels: HashMap<String, String>,
}

/// The file window in front says what the menu should show for it.
#[tauri::command]
pub fn menu_sync(window: WebviewWindow, handles: State<'_, MenuHandles>, sync: MenuSync) {
    if is_file_window(window.label()) {
        *handles.active.lock().unwrap() = Some(window.label().to_string());
    }
    // Clone the handles out so no lock is held while AppKit is called.
    let items = handles.items.lock().unwrap().clone();
    let checks = handles.checks.lock().unwrap().clone();
    for (id, on) in sync.checks {
        if let Some(c) = checks.get(&id) {
            let _ = c.set_checked(on);
        }
    }
    for (id, on) in sync.enabled {
        if let Some(i) = items.get(&id) {
            let _ = i.set_enabled(on);
        } else if let Some(c) = checks.get(&id) {
            let _ = c.set_enabled(on);
        }
    }
    for (id, text) in sync.labels {
        if let Some(i) = items.get(&id) {
            let _ = i.set_text(text);
        }
    }
}
