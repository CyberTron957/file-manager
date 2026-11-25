//! NSWindow behaviour Tauri doesn't expose: opacity fades, and showing a
//! window as a child of another (it stays above that window and moves with
//! it) without taking the keyboard.

#![cfg(target_os = "macos")]

use objc2::runtime::AnyObject;
use objc2::{class, msg_send};
use tauri::WebviewWindow;

fn ns(w: &WebviewWindow) -> Option<*mut AnyObject> {
    w.ns_window().ok().map(|p| p as *mut AnyObject)
}

/// Animates the window's opacity to `to` over `secs`.
pub fn animate(w: &WebviewWindow, to: f64, secs: f64) {
    let Some(win) = ns(w) else { return };
    unsafe {
        let cls = class!(NSAnimationContext);
        let _: () = msg_send![cls, beginGrouping];
        let ctx: *mut AnyObject = msg_send![cls, currentContext];
        let _: () = msg_send![ctx, setDuration: secs];
        let anim: *mut AnyObject = msg_send![win, animator];
        let _: () = msg_send![anim, setAlphaValue: to];
        let _: () = msg_send![cls, endGrouping];
    }
}

/// Orders `child` in above `parent` as its child window (so it stays above
/// it and moves with it) without making it key, and fades it in. Hiding a
/// child window detaches it, so this re-attaches every time.
pub fn reveal(parent: Option<&WebviewWindow>, child: &WebviewWindow, from_clear: bool) {
    let Some(c) = ns(child) else { return };
    let p = parent.filter(|p| p.is_visible().unwrap_or(false)).and_then(ns);
    unsafe {
        if from_clear {
            let _: () = msg_send![c, setAlphaValue: 0.0f64];
        }
        match p {
            // NSWindowAbove = 1
            Some(p) => {
                let _: () = msg_send![p, addChildWindow: c, ordered: 1isize];
            }
            None => {
                let _: () = msg_send![c, orderFront: std::ptr::null_mut::<AnyObject>()];
            }
        }
    }
    animate(child, 1.0, 0.2);
}
