//! SMB, AFP and NFS shares, mounted by macOS (NetFS, what Finder's Connect
//! to Server uses). A mounted share is an ordinary folder under /Volumes, so
//! everything in the app works on it, and it shows under Locations.
//!
//! Without a saved password macOS asks for one in its own sheet, which can
//! also keep it in the Keychain.

use super::Connection;
use std::ffi::{c_char, c_void, CStr};

type CFRef = *const c_void;

#[link(name = "NetFS", kind = "framework")]
extern "C" {
    fn NetFSMountURLSync(
        url: CFRef,
        mountpath: CFRef,
        user: CFRef,
        passwd: CFRef,
        open_options: CFRef,
        mount_options: CFRef,
        mountpoints: *mut CFRef,
    ) -> i32;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFStringCreateWithBytes(alloc: CFRef, bytes: *const u8, len: isize, encoding: u32, external: u8) -> CFRef;
    fn CFURLCreateWithString(alloc: CFRef, s: CFRef, base: CFRef) -> CFRef;
    fn CFDictionaryCreateMutable(alloc: CFRef, capacity: isize, keys: *const c_void, values: *const c_void) -> CFRef;
    fn CFDictionarySetValue(d: CFRef, k: CFRef, v: CFRef);
    fn CFArrayGetCount(a: CFRef) -> isize;
    fn CFArrayGetValueAtIndex(a: CFRef, i: isize) -> CFRef;
    fn CFStringGetCString(s: CFRef, buf: *mut c_char, size: isize, encoding: u32) -> u8;
    fn CFRelease(p: CFRef);
    static kCFTypeDictionaryKeyCallBacks: c_void;
    static kCFTypeDictionaryValueCallBacks: c_void;
    static kCFBooleanTrue: CFRef;
}

const UTF8: u32 = 0x0800_0100;

/// An owned CoreFoundation object, released on drop.
struct Cf(CFRef);

impl Drop for Cf {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CFRelease(self.0) }
        }
    }
}

fn cf_str(s: &str) -> Cf {
    Cf(unsafe { CFStringCreateWithBytes(std::ptr::null(), s.as_ptr(), s.len() as isize, UTF8, 0) })
}

fn rust_str(s: CFRef) -> Option<String> {
    let mut buf = vec![0 as c_char; 4096];
    let ok = unsafe { CFStringGetCString(s, buf.as_mut_ptr(), buf.len() as isize, UTF8) };
    (ok != 0).then(|| unsafe { CStr::from_ptr(buf.as_ptr()) }.to_string_lossy().into_owned())
}

/// `smb://host/share/sub` for a connection.
pub fn url_for(c: &Connection) -> Result<String, String> {
    let host = c.host.trim().trim_start_matches(&format!("{}://", c.kind)).trim_matches('/');
    if host.is_empty() {
        return Err("Enter the server's name or address".into());
    }
    let host = if c.port != 0 { format!("{host}:{}", c.port) } else { host.to_string() };
    let share: String = c
        .path
        .trim()
        .trim_matches('/')
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|s| urlencoding::encode(s).into_owned())
        .collect::<Vec<_>>()
        .join("/");
    Ok(if share.is_empty() { format!("{}://{host}", c.kind) } else { format!("{}://{host}/{share}", c.kind) })
}

fn explain(code: i32, host: &str) -> String {
    match code {
        -128 => "Cancelled".into(),
        2 => "There's no share by that name".into(),
        13 | 80 | -5045 | -5046 => "The server didn't accept that user name and password".into(),
        60 | 64 | 65 => format!("{host} isn't answering"),
        61 => format!("{host} refused the connection"),
        -5998 | -6003 => "The server has no shares you can open".into(),
        -5999 => "That account isn't allowed to connect".into(),
        -6004 => "The server doesn't let guests in".into(),
        -5997 | -5996 => "The server and this Mac don't speak a common version".into(),
        c => format!("macOS couldn't connect (error {c})"),
    }
}

/// Where a share from `host` is already mounted, if it is.
fn mounted(host: &str, share: &str) -> Option<String> {
    let mut list: *mut libc::statfs = std::ptr::null_mut();
    let n = unsafe { libc::getmntinfo(&mut list, libc::MNT_NOWAIT) };
    if n <= 0 || list.is_null() {
        return None;
    }
    let mounts = unsafe { std::slice::from_raw_parts(list, n as usize) };
    let host = host.to_lowercase();
    let share = share.trim_matches('/').to_lowercase();
    let share_last = share.rsplit('/').next().unwrap_or("").to_string();
    mounts.iter().find_map(|m| {
        let from = unsafe { CStr::from_ptr(m.f_mntfromname.as_ptr()) }.to_string_lossy().to_lowercase();
        let on = unsafe { CStr::from_ptr(m.f_mntonname.as_ptr()) }.to_string_lossy().into_owned();
        // "//user@host/share", "host:/export", "afp_xxx@host/share"…
        let from = urlencoding::decode(&from).map(|s| s.into_owned()).unwrap_or(from);
        let names_host = from.contains(&format!("@{host}/"))
            || from.contains(&format!("//{host}/"))
            || from.starts_with(&format!("{host}:"));
        let names_share = share.is_empty() || from.trim_end_matches('/').ends_with(&format!("/{share}")) || from.ends_with(&format!("/{share_last}"));
        (names_host && names_share && on.starts_with("/Volumes/")).then_some(on)
    })
}

/// Mounts the share (or finds where it's already mounted) and returns the folder.
pub fn mount(c: &Connection, secret: Option<&str>) -> Result<String, String> {
    let url = url_for(c)?;
    let host = c.host.trim().trim_start_matches(&format!("{}://", c.kind)).trim_matches('/').to_string();
    if let Some(at) = mounted(&host, &c.path) {
        return Ok(at);
    }
    // SMB's guest login: user "guest", no password.
    let as_guest = c.kind == "smb" && c.user.trim().eq_ignore_ascii_case("guest") && secret.is_none_or(str::is_empty);
    let user = (!as_guest && !c.user.trim().is_empty()).then(|| c.user.trim());
    let pass = secret.filter(|s| !s.is_empty() && !as_guest);
    mount_url(&url, user, pass, as_guest, true).or_else(|e| {
        // Already mounted (by Finder, say), but not where we looked.
        if e == ALREADY { mounted(&host, &c.path).ok_or_else(|| "It's already connected, but macOS didn't say where".into()) } else { Err(e) }
    })
    .map_err(|e| if e.starts_with("code ") { explain(e[5..].parse().unwrap_or(0), &host) } else { e })
}

const ALREADY: &str = "already mounted";

/// NetFS's mount of one URL. `ui` lets macOS ask for a password itself.
/// Errors are "code N" for NetFS's own codes, explained by the caller.
fn mount_url(url: &str, user: Option<&str>, pass: Option<&str>, as_guest: bool, ui: bool) -> Result<String, String> {
    let url_s = cf_str(url);
    let cf_url = Cf(unsafe { CFURLCreateWithString(std::ptr::null(), url_s.0, std::ptr::null()) });
    if cf_url.0.is_null() {
        return Err("That isn't a server address macOS understands".into());
    }
    let user = user.map(cf_str);
    let pass = pass.map(cf_str);
    let open = Cf(unsafe {
        CFDictionaryCreateMutable(
            std::ptr::null(),
            0,
            &kCFTypeDictionaryKeyCallBacks as *const _ as *const c_void,
            &kCFTypeDictionaryValueCallBacks as *const _ as *const c_void,
        )
    });
    let ui_key = cf_str("UIOption");
    let ui = cf_str(if ui { "AllowUI" } else { "NoUI" });
    let loopback = cf_str("AllowLoopback");
    let guest = cf_str("Guest");
    unsafe {
        CFDictionarySetValue(open.0, ui_key.0, ui.0);
        CFDictionarySetValue(open.0, loopback.0, kCFBooleanTrue);
        if as_guest {
            CFDictionarySetValue(open.0, guest.0, kCFBooleanTrue);
        }
    }
    let mut points: CFRef = std::ptr::null();
    let code = unsafe {
        NetFSMountURLSync(
            cf_url.0,
            std::ptr::null(),
            user.as_ref().map_or(std::ptr::null(), |u| u.0),
            pass.as_ref().map_or(std::ptr::null(), |p| p.0),
            open.0,
            std::ptr::null(),
            &mut points,
        )
    };
    let points = Cf(points);
    if code == 17 {
        return Err(ALREADY.into());
    }
    if code != 0 {
        return Err(format!("code {code}"));
    }
    if points.0.is_null() || unsafe { CFArrayGetCount(points.0) } == 0 {
        return Err(ALREADY.into());
    }
    let first = unsafe { CFArrayGetValueAtIndex(points.0, 0) };
    rust_str(first).ok_or_else(|| "macOS connected but didn't say where".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Mounts the local WebDAV test server through NetFS (no UI) and unmounts
    /// it: `REMOTE_LIVE=1 cargo test --lib netmount -- --ignored`.
    #[test]
    #[ignore]
    fn mounts_through_netfs() {
        if std::env::var_os("REMOTE_LIVE").is_none() {
            return;
        }
        let bad = mount_url("http://127.0.0.1:8088/dav", Some("tester"), Some("wrong"), false, false);
        assert!(bad.is_err(), "a wrong password mounted: {bad:?}");
        println!("wrong password: {}", explain(bad.unwrap_err().trim_start_matches("code ").parse().unwrap_or(0), "127.0.0.1"));
        let at = mount_url("http://127.0.0.1:8088/dav", Some("tester"), Some("pw-test"), false, false).unwrap();
        assert!(at.starts_with("/Volumes/"), "{at}");
        let names: Vec<String> = std::fs::read_dir(&at).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        let out = std::process::Command::new("diskutil").args(["unmount", &at]).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        println!("mounted at {at}, saw {names:?}");
    }

    #[test]
    fn builds_share_urls() {
        let c = Connection { kind: "smb".into(), host: "nas.local".into(), path: "/Media/Films 2026/".into(), ..Default::default() };
        assert_eq!(url_for(&c).unwrap(), "smb://nas.local/Media/Films%202026");
        let n = Connection { kind: "nfs".into(), host: "nfs://10.0.0.2/".into(), port: 2049, path: "export".into(), ..Default::default() };
        assert_eq!(url_for(&n).unwrap(), "nfs://10.0.0.2:2049/export");
        assert!(url_for(&Connection { kind: "afp".into(), ..Default::default() }).is_err());
    }
}
