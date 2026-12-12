//! Remote servers and cloud storage, browsed like folders.
//!
//! A folder on a server has a path of its own in the app:
//! `/@remote/<connection id>/<path on the server>`. It's shaped like any other
//! absolute path, so the file list, tabs, history, breadcrumbs and path field
//! take it unchanged; the commands that touch files (listing, new folder,
//! rename, delete, copy and move) send these paths here instead of to the
//! disk. `/@remote` can't be a real folder: the Mac's root volume is read-only.
//!
//! Two kinds of server:
//! - SMB, AFP and NFS are mounted by macOS itself (`netmount`), like Finder's
//!   Connect to Server, and then are ordinary folders under /Volumes.
//! - SFTP, FTP, WebDAV and S3 are spoken here (`sftp`, `ftp`, `webdav`, `s3`),
//!   each behind the same small `Backend` trait.
//!
//! Connections are saved in `remotes.json` without their secrets; passwords,
//! key passphrases and secret keys go in the Keychain (`secrets`).

pub mod ftp;
pub mod netmount;
pub mod s3;
mod secrets;
pub mod sftp;
pub mod webdav;
pub mod xfer;

use crate::models::{DirListing, FileEntry};
use crate::util::blocking;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

/// Every remote path starts with this.
pub const ROOT: &str = "/@remote";

// ── Paths ──────────────────────────────────────────────────

/// `/@remote/<id>/a/b` → (`id`, `/a/b`). The connection's root is `/`.
pub fn split(path: &str) -> Option<(String, String)> {
    let rest = path.strip_prefix(ROOT)?.strip_prefix('/')?;
    let (id, inner) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    if id.is_empty() {
        return None;
    }
    let inner = inner.trim_end_matches('/');
    Some((id.to_string(), if inner.is_empty() { "/".into() } else { inner.to_string() }))
}

pub fn is_remote(path: &str) -> bool {
    path == ROOT || path.starts_with("/@remote/")
}

/// The app's path for `inner` on connection `id`.
pub fn join(id: &str, inner: &str) -> String {
    let inner = inner.trim_end_matches('/');
    if inner.is_empty() {
        format!("{ROOT}/{id}")
    } else if inner.starts_with('/') {
        format!("{ROOT}/{id}{inner}")
    } else {
        format!("{ROOT}/{id}/{inner}")
    }
}

/// `dir` + `name` on a server.
pub fn child(dir: &str, name: &str) -> String {
    if dir.ends_with('/') { format!("{dir}{name}") } else { format!("{dir}/{name}") }
}

/// The folder holding `path` on a server (`/` for top-level items).
pub fn parent(path: &str) -> String {
    match path.trim_end_matches('/').rfind('/') {
        Some(0) | None => "/".into(),
        Some(i) => path[..i].to_string(),
    }
}

pub fn base_name(path: &str) -> String {
    path.trim_end_matches('/').rsplit('/').next().unwrap_or("").to_string()
}

// ── What a server can do ───────────────────────────────────

/// One file or folder on a server.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Item {
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    /// Unix seconds; 0 when the server doesn't say.
    pub modified: u64,
    pub is_symlink: bool,
}

/// Paths are the server's own: absolute and `/`-separated.
pub trait Backend: Send + Sync {
    fn list(&self, dir: &str) -> Result<Vec<Item>, String>;
    /// `None` when nothing is there.
    fn stat(&self, path: &str) -> Result<Option<Item>, String>;
    fn mkdir(&self, path: &str) -> Result<(), String>;
    fn remove_file(&self, path: &str) -> Result<(), String>;
    /// Removes an empty folder.
    fn remove_dir(&self, path: &str) -> Result<(), String>;
    /// Renames or moves within this server. Refuses to replace.
    fn rename(&self, from: &str, to: &str) -> Result<(), String>;
    fn open(&self, path: &str) -> Result<Box<dyn Read + Send>, String>;
    /// Writes `size` bytes read from `src` to `path`, replacing what's there.
    fn upload(&self, path: &str, size: u64, src: &mut dyn Read) -> Result<(), String>;
    /// True when a PUT or multipart completion already publishes atomically.
    fn atomic_upload(&self) -> bool { false }
    /// Where browsing starts.
    fn home(&self) -> Result<String, String> {
        Ok("/".into())
    }
    /// Copies a file without its bytes coming down and back up, when the
    /// server can; `None` when it can't.
    fn copy(&self, _from: &str, _to: &str) -> Option<Result<(), String>> {
        None
    }
    /// False once the connection has dropped, so the next use reconnects.
    fn alive(&self) -> bool {
        true
    }
}

// ── HTTP, for S3 and WebDAV ────────────────────────────────

pub(crate) fn http() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        let tls = ureq::tls::TlsConfig::builder()
            .provider(ureq::tls::TlsProvider::NativeTls)
            .root_certs(ureq::tls::RootCerts::PlatformVerifier)
            .build();
        ureq::Agent::config_builder()
            .tls_config(tls)
            .http_status_as_error(false)
            // WebDAV's PROPFIND, MKCOL, MOVE and COPY.
            .allow_non_standard_methods(true)
            // S3 and WebDAV answer redirects themselves (regions, folders).
            .max_redirects(0)
            .timeout_connect(Some(std::time::Duration::from_secs(20)))
            .timeout_recv_response(Some(std::time::Duration::from_secs(120)))
            .timeout_per_read(Some(std::time::Duration::from_secs(120)))
            .build()
            .new_agent()
    })
}

pub(crate) fn http_error(host: &str, e: ureq::Error) -> String {
    match e {
        ureq::Error::HostNotFound => format!("Couldn't find {host}"),
        ureq::Error::ConnectionFailed => format!("{host} refused the connection"),
        ureq::Error::Timeout(_) => format!("{host} didn't answer"),
        ureq::Error::Io(io) if io.kind() == std::io::ErrorKind::ConnectionRefused => format!("{host} refused the connection"),
        e => {
            let s = e.to_string();
            if s.to_lowercase().contains("certificate") {
                format!("{host}'s certificate isn't trusted")
            } else {
                s
            }
        }
    }
}

// ── Saved connections ──────────────────────────────────────

/// The kinds of server, as the dialog and `remotes.json` name them.
pub const KINDS: &[&str] = &["sftp", "ftp", "ftps", "webdav", "s3", "smb", "afp", "nfs"];

/// Kinds macOS mounts itself (they browse as /Volumes folders).
pub fn is_mounted_kind(kind: &str) -> bool {
    matches!(kind, "smb" | "afp" | "nfs")
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Connection {
    /// Stays the same for the life of the connection: it's in its paths.
    pub id: String,
    pub name: String,
    pub kind: String,
    /// Server name or address. WebDAV: the full URL.
    pub host: String,
    /// 0: the protocol's usual port.
    pub port: u16,
    /// User name. S3: the access key ID.
    pub user: String,
    /// The folder to start in. SMB/AFP/NFS: the share. S3: the bucket (empty: all buckets).
    pub path: String,
    /// SFTP: a private key file (empty: the SSH agent, then ~/.ssh's usual keys).
    pub key_file: String,
    /// S3: the region (empty: us-east-1).
    pub region: String,
    /// S3-compatible services (R2, B2, MinIO, Wasabi…): their endpoint URL.
    pub endpoint: String,
    /// Read only, set when listing: whether a secret is saved.
    #[serde(skip_deserializing)]
    pub has_secret: bool,
}

struct Dirs {
    config: PathBuf,
    cache: PathBuf,
}
static DIRS: OnceLock<Dirs> = OnceLock::new();

/// Called once at startup with the app's config and cache folders.
pub fn init(config_dir: PathBuf, cache_dir: PathBuf) {
    let _ = DIRS.set(Dirs { config: config_dir, cache: cache_dir.join("remote") });
}

fn dirs() -> &'static Dirs {
    DIRS.get_or_init(|| {
        // Before setup (tests): the same places Tauri would pick.
        let id = "com.pradhyun.files";
        Dirs {
            config: dirs::config_dir().unwrap_or_else(std::env::temp_dir).join(id),
            cache: dirs::cache_dir().unwrap_or_else(std::env::temp_dir).join(id).join("remote"),
        }
    })
}

fn config_file() -> PathBuf {
    dirs().config.join("remotes.json")
}

static CONFIG_LOCK: Mutex<()> = Mutex::new(());

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn load_connections() -> Vec<Connection> {
    std::fs::read(config_file())
        .ok()
        .and_then(|b| serde_json::from_slice::<Vec<Connection>>(&b).ok())
        .unwrap_or_default()
}

fn save_connections(list: &[Connection]) -> Result<(), String> {
    let path = config_file();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_vec_pretty(list).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

pub fn connection(id: &str) -> Result<Connection, String> {
    load_connections()
        .into_iter()
        .find(|c| c.id == id)
        .ok_or_else(|| "That server isn't saved any more".to_string())
}

/// A short id from the name: lower case, letters, digits and dashes, unique.
fn new_id(name: &str, taken: &[Connection]) -> String {
    let mut slug: String = name
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    while slug.contains("--") {
        slug = slug.replace("--", "-");
    }
    let slug = slug.trim_matches('-');
    let slug = if slug.is_empty() { "server" } else { &slug[..slug.len().min(32)] };
    let slug = slug.trim_end_matches('-');
    let mut id = slug.to_string();
    let mut n = 2;
    while taken.iter().any(|c| c.id == id) {
        id = format!("{slug}-{n}");
        n += 1;
    }
    id
}

/// A name for a connection the user didn't name: "pi@raspberrypi.local".
pub fn default_name(c: &Connection) -> String {
    let host = if c.kind == "webdav" {
        c.host
            .split("://")
            .nth(1)
            .unwrap_or(&c.host)
            .split('/')
            .next()
            .unwrap_or("")
            .to_string()
    } else if c.kind == "s3" {
        if !c.path.is_empty() {
            return c.path.clone();
        }
        if c.endpoint.is_empty() { "Amazon S3".into() } else { url_host(&c.endpoint) }
    } else {
        c.host.clone()
    };
    if !c.user.is_empty() && matches!(c.kind.as_str(), "sftp" | "ftp" | "ftps") {
        format!("{}@{host}", c.user)
    } else if host.is_empty() {
        c.kind.to_uppercase()
    } else {
        host
    }
}

fn url_host(url: &str) -> String {
    url.split("://").nth(1).unwrap_or(url).split('/').next().unwrap_or("").to_string()
}

/// The same server and account (whatever it's called).
fn same_server(a: &Connection, b: &Connection) -> bool {
    let norm = |s: &str| s.trim().trim_end_matches('/').to_lowercase();
    a.kind == b.kind
        && norm(&a.host) == norm(&b.host)
        && a.port == b.port
        && a.user.trim() == b.user.trim()
        && norm(&a.path) == norm(&b.path)
        && norm(&a.endpoint) == norm(&b.endpoint)
        && a.key_file.trim() == b.key_file.trim()
}

/// Saves (or updates) a connection, and its secret when one is given.
fn upsert(mut c: Connection, secret: Option<String>) -> Result<Connection, String> {
    let _g = lock(&CONFIG_LOCK);
    let mut list = load_connections();
    if c.name.trim().is_empty() {
        c.name = default_name(&c);
    }
    c.name = c.name.trim().to_string();
    // Connecting again to a server already saved updates that one.
    if c.id.is_empty() {
        if let Some(same) = list.iter().find(|x| same_server(x, &c)) {
            c.id = same.id.clone();
        }
    }
    if c.id.is_empty() || !list.iter().any(|x| x.id == c.id) {
        c.id = new_id(&c.name, &list);
        list.push(c.clone());
    } else if let Some(slot) = list.iter_mut().find(|x| x.id == c.id) {
        *slot = c.clone();
    }
    save_connections(&list)?;
    if let Some(s) = secret {
        if s.is_empty() {
            secrets::delete(&c.id);
        } else {
            secrets::set(&c.id, &s)?;
        }
    }
    c.has_secret = secrets::get(&c.id).is_some();
    Ok(c)
}

// ── Live connections ───────────────────────────────────────

static LIVE: OnceLock<Mutex<HashMap<String, Arc<dyn Backend>>>> = OnceLock::new();

fn live() -> &'static Mutex<HashMap<String, Arc<dyn Backend>>> {
    LIVE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Logs in to a server. `trust` is a host key fingerprint the user has
/// just agreed to (SFTP's first connection).
fn connect(c: &Connection, secret: Option<&str>, trust: Option<&str>) -> Result<Arc<dyn Backend>, String> {
    Ok(match c.kind.as_str() {
        "sftp" => Arc::new(sftp::Sftp::connect(c, secret, trust, &dirs().config)?),
        "ftp" | "ftps" => Arc::new(ftp::Ftp::connect(c, secret)?),
        "webdav" => Arc::new(webdav::WebDav::connect(c, secret)?),
        "s3" => Arc::new(s3::S3::connect(c, secret)?),
        k if is_mounted_kind(k) => return Err("macOS mounts this kind of server; open it from /Volumes".into()),
        k => return Err(format!("Unknown kind of server: {k}")),
    })
}

/// The live connection for `id`, logging in again if it dropped.
pub fn backend(id: &str) -> Result<Arc<dyn Backend>, String> {
    if let Some(b) = lock(live()).get(id) {
        if b.alive() {
            return Ok(b.clone());
        }
    }
    let c = connection(id)?;
    let secret = secrets::get(id);
    let b = connect(&c, secret.as_deref(), None)?;
    lock(live()).insert(id.to_string(), b.clone());
    Ok(b)
}

fn forget_live(id: &str) {
    lock(live()).remove(id);
}

/// Runs `f` on the server behind an app path, with the server's own path.
pub fn with<T>(path: &str, f: impl FnOnce(&dyn Backend, &str) -> Result<T, String>) -> Result<T, String> {
    let (id, inner) = split(path).ok_or_else(|| format!("Not a server path: {path}"))?;
    let b = backend(&id)?;
    f(b.as_ref(), &inner)
}

// ── File list ──────────────────────────────────────────────

fn ext_of(name: &str) -> String {
    Path::new(name)
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default()
}

pub fn entry(id: &str, dir: &str, it: &Item) -> FileEntry {
    FileEntry {
        name: it.name.clone(),
        path: join(id, &child(dir, &it.name)),
        is_dir: it.is_dir,
        size: if it.is_dir { 0 } else { it.size },
        modified: it.modified,
        created: 0,
        added: 0,
        opened: 0,
        ext: if it.is_dir { String::new() } else { ext_of(&it.name) },
        is_hidden: it.name.starts_with('.'),
        is_symlink: it.is_symlink,
        tags: Vec::new(),
    }
}

/// A server folder, as the file list shows it.
pub fn list_listing(path: &str, show_hidden: bool) -> Result<DirListing, String> {
    let (id, inner) = split(path).ok_or("Choose a server in the sidebar")?;
    let b = backend(&id)?;
    let items = match b.list(&inner) {
        Ok(items) => items,
        // One retry on a fresh login: servers drop idle connections.
        Err(_) if !b.alive() => backend(&id)?.list(&inner)?,
        Err(e) => return Err(e),
    };
    let mut entries: Vec<FileEntry> = items
        .iter()
        .filter(|it| show_hidden || !it.name.starts_with('.'))
        .map(|it| entry(&id, &inner, it))
        .collect();
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(DirListing { path: join(&id, &inner), entries })
}

pub fn create_folder(path: &str) -> Result<(), String> {
    with(path, |b, p| {
        if b.stat(p)?.is_some() {
            return Err(format!("\"{}\" already exists", base_name(p)));
        }
        b.mkdir(p)
    })
}

pub fn create_file(path: &str) -> Result<(), String> {
    with(path, |b, p| {
        if b.stat(p)?.is_some() {
            return Err(format!("\"{}\" already exists", base_name(p)));
        }
        b.upload(p, 0, &mut std::io::empty())
    })
}

pub fn rename(from: &str, to: &str) -> Result<(), String> {
    let (a, pa) = split(from).ok_or("Not a server path")?;
    let (b_id, pb) = split(to).ok_or("Not a server path")?;
    if a != b_id {
        return Err("Can't rename across servers".into());
    }
    let b = backend(&a)?;
    if pa != pb && b.stat(&pb)?.is_some() {
        return Err(format!("\"{}\" already exists", base_name(&pb)));
    }
    b.rename(&pa, &pb)
}

/// Deletes a file, or a folder and everything in it.
pub fn remove_tree(b: &dyn Backend, path: &str) -> Result<(), String> {
    match b.stat(path)? {
        None => Ok(()),
        Some(it) if it.is_dir && !it.is_symlink => {
            for c in b.list(path)? {
                remove_tree(b, &child(path, &c.name))?;
            }
            b.remove_dir(path)
        }
        Some(_) => b.remove_file(path),
    }
}

/// Get Info for a server item. Folder sizes aren't totted up (it would
/// mean listing everything under them).
pub fn item_info(path: &str) -> Result<crate::models::ItemInfo, String> {
    with(path, |b, inner| {
        let it = if inner == "/" {
            Item { name: base_name(path), is_dir: true, ..Default::default() }
        } else {
            b.stat(inner)?.ok_or_else(|| format!("\"{}\" isn't there any more", base_name(inner)))?
        };
        Ok(crate::models::ItemInfo {
            name: if inner == "/" { connection(&split(path).unwrap().0).map(|c| c.name).unwrap_or(it.name.clone()) } else { it.name.clone() },
            path: path.to_string(),
            is_dir: it.is_dir,
            size: it.size,
            modified: it.modified,
            created: 0,
            permissions: String::new(),
            ext: if it.is_dir { String::new() } else { ext_of(&it.name) },
        })
    })
}

/// Fetches a server file into the cache, unless the copy there is current,
/// and returns where it is. `max` refuses anything bigger (previews).
pub fn fetch(path: &str, max: Option<u64>) -> Result<String, String> {
    let (id, inner) = split(path).ok_or("Not a server path")?;
    let b = backend(&id)?;
    let it = b.stat(&inner)?.ok_or_else(|| format!("\"{}\" isn't there any more", base_name(&inner)))?;
    if it.is_dir {
        return Err("That's a folder".into());
    }
    if let Some(max) = max {
        if it.size > max {
            return Err(format!("too big to preview from the server ({} MB)", it.size / 1_000_000));
        }
    }
    let local = dirs().cache.join(&id).join(inner.trim_start_matches('/'));
    if let Ok(m) = std::fs::metadata(&local) {
        if m.len() == it.size && crate::util::mtime_secs(&m) == it.modified && it.modified != 0 {
            return Ok(local.to_string_lossy().to_string());
        }
    }
    if let Some(dir) = local.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = local.with_file_name(format!(".{}.part", base_name(&inner)));
    let mut r = b.open(&inner)?;
    let mut w = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
    std::io::copy(&mut r, &mut w).map_err(|e| e.to_string())?;
    drop(w);
    std::fs::rename(&tmp, &local).map_err(|e| e.to_string())?;
    if it.modified != 0 {
        let t = std::time::UNIX_EPOCH + std::time::Duration::from_secs(it.modified);
        let _ = std::fs::File::options().write(true).open(&local).and_then(|f| f.set_modified(t));
    }
    Ok(local.to_string_lossy().to_string())
}

// ── Commands ───────────────────────────────────────────────

/// The saved servers, for the sidebar.
#[tauri::command]
pub fn remote_connections() -> Vec<Connection> {
    load_connections()
        .into_iter()
        .map(|mut c| {
            c.has_secret = secrets::get(&c.id).is_some();
            c
        })
        .collect()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    pub connection: Connection,
    /// Where to go: a server path, or a mounted share's folder.
    pub path: String,
}

/// Connects with the details from the Connect to Server dialog and, once
/// that works, saves them. `secret: None` keeps a saved secret; `Some("")`
/// clears it. `trust` accepts an SFTP server's fingerprint on first use.
/// Every window's sidebar reloads its servers on this.
fn tell_windows(app: &tauri::AppHandle) {
    use tauri::Emitter;
    let _ = app.emit("remotes-changed", ());
}

#[tauri::command]
pub async fn remote_open(app: tauri::AppHandle, conn: Connection, secret: Option<String>, trust: Option<String>) -> Result<Opened, String> {
    let opened = remote_open_sync(conn, secret, trust).await?;
    tell_windows(&app);
    Ok(opened)
}

async fn remote_open_sync(conn: Connection, secret: Option<String>, trust: Option<String>) -> Result<Opened, String> {
    blocking(move || {
        if !KINDS.contains(&conn.kind.as_str()) {
            return Err(format!("Unknown kind of server: {}", conn.kind));
        }
        let use_secret = match &secret {
            Some(s) => (!s.is_empty()).then(|| s.clone()),
            None if !conn.id.is_empty() => secrets::get(&conn.id),
            None => None,
        };
        if is_mounted_kind(&conn.kind) {
            let at = netmount::mount(&conn, use_secret.as_deref())?;
            let saved = upsert(conn, secret)?;
            return Ok(Opened { connection: saved, path: at });
        }
        let b = connect(&conn, use_secret.as_deref(), trust.as_deref())?;
        let start = if conn.path.trim().is_empty() {
            b.home()?
        } else {
            let p = conn.path.trim();
            let p = if p.starts_with('/') { p.to_string() } else { format!("/{p}") };
            match b.stat(&p)? {
                Some(it) if it.is_dir => p,
                _ => return Err(format!("There's no folder \"{p}\" on the server")),
            }
        };
        let saved = upsert(conn, secret)?;
        lock(live()).insert(saved.id.clone(), b);
        Ok(Opened { path: join(&saved.id, &start), connection: saved })
    })
    .await
}

/// Opens a saved server (a click in the sidebar): logs in if need be and
/// says where to go.
#[tauri::command]
pub async fn remote_connect(id: String) -> Result<String, String> {
    blocking(move || {
        let c = connection(&id)?;
        if is_mounted_kind(&c.kind) {
            return netmount::mount(&c, secrets::get(&id).as_deref());
        }
        let b = backend(&id)?;
        let start = if c.path.trim().is_empty() {
            b.home()?
        } else {
            let p = c.path.trim();
            if p.starts_with('/') { p.to_string() } else { format!("/{p}") }
        };
        Ok(join(&id, &start))
    })
    .await
}

#[tauri::command]
pub fn remote_disconnect(id: String) {
    forget_live(&id);
}

/// Forgets a saved server and its secret.
#[tauri::command]
pub fn remote_remove(app: tauri::AppHandle, id: String) -> Result<(), String> {
    {
        let _g = lock(&CONFIG_LOCK);
        let list: Vec<Connection> = load_connections().into_iter().filter(|c| c.id != id).collect();
        save_connections(&list)?;
    }
    secrets::delete(&id);
    forget_live(&id);
    let _ = std::fs::remove_dir_all(dirs().cache.join(&id));
    tell_windows(&app);
    Ok(())
}

/// Deletes server items for good (servers have no Trash). Returns how many went.
#[tauri::command]
pub async fn remote_delete(paths: Vec<String>) -> Result<usize, String> {
    blocking(move || {
        let mut done = 0;
        let mut errs = Vec::new();
        for p in &paths {
            match with(p, |b, inner| remove_tree(b, inner)) {
                Ok(()) => done += 1,
                Err(e) => errs.push(format!("{}: {e}", base_name(p))),
            }
        }
        if done == 0 && !errs.is_empty() {
            return Err(errs.join("; "));
        }
        Ok(done)
    })
    .await
}

/// A local copy of a server file, for opening or previewing it.
#[tauri::command]
pub async fn remote_fetch(path: String, max_bytes: Option<u64>) -> Result<String, String> {
    blocking(move || fetch(&path, max_bytes)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_and_joins_server_paths() {
        assert_eq!(split("/@remote/pi/home/pi"), Some(("pi".into(), "/home/pi".into())));
        assert_eq!(split("/@remote/pi"), Some(("pi".into(), "/".into())));
        assert_eq!(split("/@remote/pi/"), Some(("pi".into(), "/".into())));
        assert_eq!(split("/@remote"), None);
        assert_eq!(split("/@remotex/pi"), None);
        assert_eq!(split("/Users/me"), None);
        assert_eq!(join("pi", "/"), "/@remote/pi");
        assert_eq!(join("pi", "/home/pi"), "/@remote/pi/home/pi");
        assert_eq!(child("/", "a"), "/a");
        assert_eq!(child("/a", "b"), "/a/b");
        assert_eq!(parent("/a/b"), "/a");
        assert_eq!(parent("/a"), "/");
        assert_eq!(base_name("/a/b.txt"), "b.txt");
    }

    #[test]
    fn ids_come_from_names_and_stay_unique() {
        let taken = vec![Connection { id: "my-pi".into(), ..Default::default() }];
        assert_eq!(new_id("My Pi", &taken), "my-pi-2");
        assert_eq!(new_id("work@s3.example.com", &[]), "work-s3-example-com");
        assert_eq!(new_id("***", &[]), "server");
    }

    #[test]
    fn the_same_server_is_recognised_whatever_its_name() {
        let a = Connection { kind: "sftp".into(), host: "Pi.local".into(), user: "pi".into(), name: "Pi".into(), ..Default::default() };
        let b = Connection { host: "pi.local".into(), name: "Other".into(), ..a.clone() };
        assert!(same_server(&a, &b));
        assert!(!same_server(&a, &Connection { user: "root".into(), ..a.clone() }));
        assert!(!same_server(&a, &Connection { kind: "ftp".into(), ..a.clone() }));
    }

    #[test]
    fn default_names_say_who_and_where() {
        let c = Connection { kind: "sftp".into(), host: "raspberrypi.local".into(), user: "pi".into(), ..Default::default() };
        assert_eq!(default_name(&c), "pi@raspberrypi.local");
        let w = Connection { kind: "webdav".into(), host: "https://cloud.example.com/remote.php/dav".into(), ..Default::default() };
        assert_eq!(default_name(&w), "cloud.example.com");
        let s = Connection { kind: "s3".into(), path: "photos".into(), ..Default::default() };
        assert_eq!(default_name(&s), "photos");
    }
}

/// Against real servers: `REMOTE_LIVE=1 cargo test --lib remote::live -- --ignored --test-threads=1`
/// with the local test servers running (SFTP :2222, FTP :2121, WebDAV :8088/dav,
/// S3 :5005), all with user "tester" / "pw-test".
#[cfg(test)]
mod live {
    use super::*;

    fn scenario(b: &dyn Backend, root: &str) {
        let dir = child(root, "fm test");
        let _ = remove_tree(b, &dir);
        b.mkdir(&dir).unwrap();
        // Big enough for S3 to go up in parts.
        let data: Vec<u8> = (0..20_000_000u32).map(|i| (i % 251) as u8).collect();
        b.upload(&child(&dir, "big.bin"), data.len() as u64, &mut &data[..]).unwrap();
        b.upload(&child(&dir, "a b.txt"), 5, &mut &b"hello"[..]).unwrap();
        b.mkdir(&child(&dir, "sub")).unwrap();
        let mut names: Vec<String> = b.list(&dir).unwrap().into_iter().map(|i| i.name).collect();
        names.sort();
        assert_eq!(names, ["a b.txt", "big.bin", "sub"]);
        let big = b.stat(&child(&dir, "big.bin")).unwrap().unwrap();
        assert_eq!((big.size, big.is_dir), (20_000_000, false));
        assert!(b.stat(&child(&dir, "sub")).unwrap().unwrap().is_dir);
        assert_eq!(b.stat(&child(&dir, "nope")).unwrap(), None);
        let mut back = Vec::new();
        b.open(&child(&dir, "big.bin")).unwrap().read_to_end(&mut back).unwrap();
        assert!(back == data, "read back {} bytes", back.len());
        b.rename(&child(&dir, "a b.txt"), &child(&dir, "sub/moved.txt")).unwrap();
        let sub: Vec<String> = b.list(&child(&dir, "sub")).unwrap().into_iter().map(|i| i.name).collect();
        assert_eq!(sub, ["moved.txt"]);
        if let Some(r) = b.copy(&child(&dir, "sub/moved.txt"), &child(&dir, "copied.txt")) {
            r.unwrap();
            let mut s = String::new();
            b.open(&child(&dir, "copied.txt")).unwrap().read_to_string(&mut s).unwrap();
            assert_eq!(s, "hello");
        }
        // A whole folder renames too.
        b.rename(&child(&dir, "sub"), &child(&dir, "sub2")).unwrap();
        assert!(b.stat(&child(&dir, "sub2/moved.txt")).unwrap().is_some());
        remove_tree(b, &dir).unwrap();
        assert_eq!(b.stat(&dir).unwrap(), None);
    }

    fn conn(kind: &str, host: &str, port: u16) -> Connection {
        Connection { kind: kind.into(), host: host.into(), port, user: "tester".into(), ..Default::default() }
    }

    fn on() -> bool {
        std::env::var_os("REMOTE_LIVE").is_some()
    }

    #[test]
    #[ignore]
    fn sftp() {
        if !on() { return }
        let cfg = tempfile::tempdir().unwrap();
        let c = conn("sftp", "127.0.0.1", 2222);
        // A server never seen: refused, with its fingerprint to show.
        let err = sftp::Sftp::connect(&c, Some("pw-test"), None, cfg.path()).err().unwrap();
        let fp = err.strip_prefix(sftp::UNKNOWN_HOST).expect(&err).to_string();
        assert!(fp.starts_with("SHA256:"));
        assert!(sftp::Sftp::connect(&c, Some("wrong"), Some(&fp), cfg.path()).is_err());
        // Trusted once, known after.
        let b = sftp::Sftp::connect(&c, Some("pw-test"), None, cfg.path()).unwrap();
        assert_eq!(b.home().unwrap(), "/");
        scenario(&b, "/home/tester");
    }

    #[test]
    #[ignore]
    fn ftp() {
        if !on() { return }
        let b = ftp::Ftp::connect(&conn("ftp", "127.0.0.1", 2121), Some("pw-test")).unwrap();
        assert!(ftp::Ftp::connect(&conn("ftp", "127.0.0.1", 2121), Some("wrong")).is_err());
        scenario(&b, "/");
    }

    #[test]
    #[ignore]
    fn webdav() {
        if !on() { return }
        let b = webdav::WebDav::connect(&conn("webdav", "http://127.0.0.1:8088/dav", 0), Some("pw-test")).unwrap();
        let err = webdav::WebDav::connect(&conn("webdav", "http://127.0.0.1:8088/dav", 0), Some("wrong")).err().unwrap();
        assert!(err.contains("didn't accept"), "{err}");
        scenario(&b, "/");
    }

    #[test]
    #[ignore]
    fn s3() {
        if !on() { return }
        let mut c = conn("s3", "", 0);
        c.endpoint = "http://127.0.0.1:5005".into();
        c.region = "us-east-1".into();
        let b = s3::S3::connect(&c, Some("testing-secret")).unwrap();
        if b.stat("/fm-bucket").unwrap().is_none() {
            b.mkdir("/fm-bucket").unwrap();
        }
        assert!(b.list("/").unwrap().iter().any(|i| i.name == "fm-bucket" && i.is_dir));
        scenario(&b, "/fm-bucket");
        // A connection to one bucket browses inside it.
        c.path = "fm-bucket".into();
        let one = s3::S3::connect(&c, Some("testing-secret")).unwrap();
        one.upload("/x.txt", 1, &mut &b"x"[..]).unwrap();
        assert!(one.list("/").unwrap().iter().any(|i| i.name == "x.txt"));
        one.remove_file("/x.txt").unwrap();
    }
}
