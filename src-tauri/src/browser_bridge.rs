//! Dev-only HTTP bridge so the frontend can run in a normal browser (e.g.
//! for Playwright) while still talking to the real Rust backend.
//!
//! Enabled only in debug builds, and only when `FILES_BROWSER_BRIDGE` is set
//! (`1` = default port 1430, or a port number). Vite proxies `/__bridge/*`
//! to it, and `src/dev/tauriBrowserShim.ts` stands in for Tauri's injected
//! IPC object in the browser.
//!
//! Every invoke is dispatched through the main webview's own IPC entry point
//! (`Webview::on_message`), so commands, managed state and ACL checks behave
//! exactly as they do for the native window.
//!
//! Endpoints (paths as seen by this server; Vite strips `/__bridge`):
//!   GET  /health              → "ok"
//!   POST /invoke/<cmd>        → run a command (JSON or raw body)
//!   POST /subscribe/<event>   → start forwarding a backend event to /events
//!   GET  /events              → Server-Sent Events stream of forwarded events
//!   GET  /asset?path=<path>   → stream a local file (stands in for asset://)
//!
//! It binds to 127.0.0.1 only, and rejects requests whose `Host` isn't
//! loopback or whose `Sec-Fetch-Site` says another website sent them, so
//! pages on other origins can't drive the backend.

use std::collections::HashSet;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::http::HeaderMap;
use tauri::ipc::{CallbackFn, InvokeBody, InvokeResponse, InvokeResponseBody};
use tauri::webview::InvokeRequest;
use tauri::{AppHandle, Listener, Manager};
use tiny_http::{Header, Method, Request, Response, Server};

pub const DEFAULT_PORT: u16 = 1430;

/// Port from `FILES_BROWSER_BRIDGE`, or `None` when the bridge is off.
pub fn configured_port() -> Option<u16> {
    let v = std::env::var("FILES_BROWSER_BRIDGE").ok()?;
    match v.trim() {
        "" | "0" | "false" => None,
        "1" | "true" => Some(DEFAULT_PORT),
        other => other.parse().ok(),
    }
}

#[derive(Default)]
struct Shared {
    /// One sender per connected `/events` client.
    clients: Mutex<Vec<mpsc::Sender<String>>>,
    /// Backend events already hooked with `listen_any`.
    subscribed: Mutex<HashSet<String>>,
}

pub fn start(app: AppHandle, port: u16) {
    let server = match Server::http(("127.0.0.1", port)) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[browser-bridge] could not bind 127.0.0.1:{port}: {e}");
            return;
        }
    };
    eprintln!("[browser-bridge] listening on http://127.0.0.1:{port}");
    let shared = Arc::new(Shared::default());
    std::thread::spawn(move || {
        for req in server.incoming_requests() {
            let app = app.clone();
            let shared = shared.clone();
            std::thread::spawn(move || handle(app, shared, req, port));
        }
    });
}

fn header<'a>(req: &'a Request, name: &'static str) -> Option<&'a str> {
    req.headers()
        .iter()
        .find(|h| h.field.equiv(name))
        .map(|h| h.value.as_str())
}

fn text(status: u16, body: &str) -> Response<std::io::Cursor<Vec<u8>>> {
    Response::from_string(body).with_status_code(status)
}

fn ct(value: &str) -> Header {
    Header::from_bytes("Content-Type", value).unwrap()
}

fn allowed(req: &Request, port: u16) -> bool {
    let host_ok = header(req, "Host").is_some_and(|h| {
        h == format!("127.0.0.1:{port}") || h == format!("localhost:{port}")
    });
    // Browsers set this on every fetch; anything but same-origin/none means
    // another site is making the request.
    let site_ok = header(req, "Sec-Fetch-Site")
        .is_none_or(|s| s == "same-origin" || s == "none");
    host_ok && site_ok
}

fn handle(app: AppHandle, shared: Arc<Shared>, mut req: Request, port: u16) {
    if !allowed(&req, port) {
        let _ = req.respond(text(403, "forbidden"));
        return;
    }
    let url = req.url().to_string();
    let (path, query) = url.split_once('?').unwrap_or((&url, ""));
    let method = req.method().clone();

    match (method, path) {
        (Method::Get, "/health") => {
            let _ = req.respond(text(200, "ok"));
        }
        (Method::Get, "/events") => serve_events(shared, req),
        (Method::Get, "/asset") => serve_asset(req, query),
        (Method::Post, p) if p.starts_with("/invoke/") || p.starts_with("/subscribe/") => {
            // A custom header can't be sent cross-origin without a CORS
            // preflight, which this server never approves.
            if header(&req, "X-Files-Bridge") != Some("1") {
                let _ = req.respond(text(403, "missing X-Files-Bridge header"));
                return;
            }
            if let Some(cmd) = p.strip_prefix("/invoke/") {
                let cmd = urlencoding::decode(cmd).map(|c| c.into_owned()).unwrap_or_default();
                let mut body = Vec::new();
                let _ = req.as_reader().read_to_end(&mut body);
                let is_json = header(&req, "Content-Type")
                    .is_some_and(|c| c.starts_with("application/json"));
                let resp = invoke(&app, cmd, body, is_json);
                let _ = req.respond(resp);
            } else if let Some(ev) = p.strip_prefix("/subscribe/") {
                let ev = urlencoding::decode(ev).map(|c| c.into_owned()).unwrap_or_default();
                subscribe(&app, &shared, ev);
                let _ = req.respond(text(200, "ok"));
            }
        }
        _ => {
            let _ = req.respond(text(404, "not found"));
        }
    }
}

/// Run one command through the main webview's IPC pipeline and wait for it.
fn invoke(
    app: &AppHandle,
    cmd: String,
    body: Vec<u8>,
    is_json: bool,
) -> Response<std::io::Cursor<Vec<u8>>> {
    let Some(window) = app
        .get_webview_window("main")
        .or_else(|| app.webview_windows().into_values().next())
    else {
        return text(503, "no webview to dispatch through");
    };
    let webview: tauri::Webview = window.as_ref().clone();
    let Ok(url) = webview.url() else {
        return text(500, "webview has no URL");
    };
    let body = if is_json {
        InvokeBody::Json(if body.is_empty() {
            serde_json::Value::Object(Default::default())
        } else {
            match serde_json::from_slice(&body) {
                Ok(v) => v,
                Err(e) => return text(400, &format!("bad JSON body: {e}")),
            }
        })
    } else {
        InvokeBody::Raw(body)
    };
    let request = InvokeRequest {
        cmd,
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url,
        body,
        headers: HeaderMap::new(),
        invoke_key: app.invoke_key().to_string(),
    };

    let (tx, rx) = mpsc::channel::<InvokeResponse>();
    // The native ipc:// handler runs on the main thread; match that so
    // AppKit-touching sync commands behave the same.
    let dispatched = app.run_on_main_thread(move || {
        webview.on_message(
            request,
            Box::new(move |_wv, _cmd, response, _cb, _err| {
                let _ = tx.send(response);
            }),
        );
    });
    if let Err(e) = dispatched {
        return text(500, &format!("dispatch failed: {e}"));
    }

    match rx.recv() {
        Ok(InvokeResponse::Ok(InvokeResponseBody::Json(s))) => {
            Response::from_string(s).with_header(ct("application/json"))
        }
        Ok(InvokeResponse::Ok(InvokeResponseBody::Raw(v))) => {
            Response::from_data(v).with_header(ct("application/octet-stream"))
        }
        Ok(InvokeResponse::Err(e)) => Response::from_string(e.0.to_string())
            .with_status_code(400)
            .with_header(ct("application/json")),
        // The responder was dropped without answering (e.g. rejected
        // invoke key or unknown command that never resolved).
        Err(_) => text(500, "command produced no response"),
    }
}

fn subscribe(app: &AppHandle, shared: &Arc<Shared>, event: String) {
    // Native window events (close-requested, drag-drop…) belong to the
    // native window, not the browser tab.
    if event.starts_with("tauri://") {
        return;
    }
    if !shared.subscribed.lock().unwrap().insert(event.clone()) {
        return;
    }
    let shared = shared.clone();
    let name = event.clone();
    app.listen_any(event, move |ev| {
        let name_json = serde_json::to_string(&name).unwrap_or_default();
        let payload = if ev.payload().is_empty() { "null" } else { ev.payload() };
        let msg = format!(r#"{{"event":{name_json},"payload":{payload}}}"#);
        shared
            .clients
            .lock()
            .unwrap()
            .retain(|c| c.send(msg.clone()).is_ok());
    });
}

/// Hand-written SSE: tiny_http buffers normal responses, so take the raw
/// socket and flush each event as it arrives.
fn serve_events(shared: Arc<Shared>, req: Request) {
    let (tx, rx) = mpsc::channel::<String>();
    shared.clients.lock().unwrap().push(tx);
    let mut w = req.into_writer();
    let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\
                Cache-Control: no-cache\r\nConnection: keep-alive\r\n\r\n: connected\n\n";
    if w.write_all(head.as_bytes()).and_then(|_| w.flush()).is_err() {
        return;
    }
    loop {
        let chunk = match rx.recv_timeout(Duration::from_secs(15)) {
            Ok(msg) => format!("data: {msg}\n\n"),
            Err(mpsc::RecvTimeoutError::Timeout) => ": ping\n\n".to_string(),
            Err(mpsc::RecvTimeoutError::Disconnected) => return,
        };
        // A failed write means the client went away; dropping `rx` makes the
        // next broadcast prune this client's sender.
        if w.write_all(chunk.as_bytes()).and_then(|_| w.flush()).is_err() {
            return;
        }
    }
}

fn mime_for(path: &str) -> &'static str {
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "tif" | "tiff" => "image/tiff",
        "heic" => "image/heic",
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "flac" => "audio/flac",
        "pdf" => "application/pdf",
        "json" => "application/json",
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "txt" | "md" | "log" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Parse a single `bytes=start-end` range against a file of length `len`.
fn parse_range(h: &str, len: u64) -> Option<(u64, u64)> {
    let spec = h.strip_prefix("bytes=")?;
    if spec.contains(',') || len == 0 {
        return None;
    }
    let (a, b) = spec.split_once('-')?;
    let (start, end) = if a.is_empty() {
        let n: u64 = b.parse().ok()?;
        (len.saturating_sub(n), len - 1)
    } else {
        let s: u64 = a.parse().ok()?;
        let e = if b.is_empty() { len - 1 } else { b.parse::<u64>().ok()?.min(len - 1) };
        (s, e)
    };
    (start <= end && start < len).then_some((start, end))
}

/// Same reach as the app's asset protocol (scope `**/*` in tauri.conf.json),
/// with Range support so <video>/<audio> can seek.
fn serve_asset(req: Request, query: &str) {
    let path = query
        .split('&')
        .find_map(|kv| kv.strip_prefix("path="))
        .and_then(|v| urlencoding::decode(v).ok())
        .map(|v| v.into_owned());
    let Some(path) = path else {
        let _ = req.respond(text(400, "missing path"));
        return;
    };
    let mut file = match File::open(&path) {
        Ok(f) => f,
        Err(e) => {
            let _ = req.respond(text(404, &e.to_string()));
            return;
        }
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let mime = ct(mime_for(&path));
    let accept = Header::from_bytes("Accept-Ranges", "bytes").unwrap();

    if let Some((start, end)) = header(&req, "Range").and_then(|h| parse_range(h, len)) {
        if file.seek(SeekFrom::Start(start)).is_err() {
            let _ = req.respond(text(500, "seek failed"));
            return;
        }
        let n = end - start + 1;
        let range =
            Header::from_bytes("Content-Range", format!("bytes {start}-{end}/{len}")).unwrap();
        let resp = Response::new(
            206.into(),
            vec![mime, accept, range],
            file.take(n),
            Some(n as usize),
            None,
        );
        let _ = req.respond(resp);
    } else {
        let resp = Response::new(200.into(), vec![mime, accept], file, Some(len as usize), None);
        let _ = req.respond(resp);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn range_parsing() {
        assert_eq!(parse_range("bytes=0-99", 1000), Some((0, 99)));
        assert_eq!(parse_range("bytes=500-", 1000), Some((500, 999)));
        assert_eq!(parse_range("bytes=-100", 1000), Some((900, 999)));
        assert_eq!(parse_range("bytes=900-5000", 1000), Some((900, 999)));
        assert_eq!(parse_range("bytes=1000-", 1000), None);
        assert_eq!(parse_range("bytes=0-1,5-6", 1000), None);
        assert_eq!(parse_range("bytes=0-0", 0), None);
    }

    #[test]
    fn mime_lookup() {
        assert_eq!(mime_for("/a/B.PNG"), "image/png");
        assert_eq!(mime_for("/a/noext"), "application/octet-stream");
    }
}
