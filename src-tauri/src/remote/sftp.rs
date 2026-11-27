//! SFTP: files over SSH, on russh (pure Rust, nothing to install).
//!
//! Logging in tries, in order: the key file the connection names (its
//! passphrase is the saved secret); else the password, by password and then
//! keyboard-interactive (what macOS's own sshd offers); else the SSH agent
//! and ~/.ssh's usual keys. Host keys are checked against ~/.ssh/known_hosts
//! and the app's own list; a server seen for the first time is refused until
//! the user accepts its fingerprint, which then goes in the app's list (never
//! the user's own known_hosts).
//!
//! russh is async; the `Backend` trait is called from worker threads, so each
//! call blocks on the app's runtime.

use super::{Backend, Connection, Item};
use russh::client::{self, KeyboardInteractiveAuthResponse};
use russh::keys::{self, ssh_key, HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::StatusCode;
use std::future::Future;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const BUF: usize = 256 * 1024;

/// Errors start with this when the host key needs the user's say-so; the
/// fingerprint follows.
pub const UNKNOWN_HOST: &str = "unknown-host-key ";
pub const CHANGED_HOST: &str = "changed-host-key ";

fn rt<F: Future>(f: F) -> F::Output {
    tauri::async_runtime::block_on(f)
}

pub struct Sftp {
    handle: client::Handle<Client>,
    sftp: SftpSession,
}

struct Client {
    host: String,
    port: u16,
    trust: Option<String>,
    known_file: PathBuf,
    /// What the host key check decided, when it refused.
    verdict: Arc<Mutex<Option<String>>>,
}

fn fingerprint(k: &ssh_key::PublicKey) -> String {
    k.fingerprint(HashAlg::Sha256).to_string()
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let pk = match key {
            PublicKeyOrCertificate::PublicKey { key, .. } => key.clone(),
            PublicKeyOrCertificate::Certificate(c) => ssh_key::PublicKey::new(c.public_key().clone(), ""),
        };
        let fp = fingerprint(&pk);
        let user_file = PathBuf::from(crate::util::dirs_home()).join(".ssh/known_hosts");
        for file in [&user_file, &self.known_file] {
            if !file.exists() {
                continue;
            }
            match keys::check_known_hosts_path(&self.host, self.port, &pk, file) {
                Ok(true) => return Ok(true),
                Ok(false) => {}
                Err(keys::Error::KeyChanged { .. }) => {
                    *self.verdict.lock().unwrap_or_else(|e| e.into_inner()) = Some(format!("{CHANGED_HOST}{fp}"));
                    return Ok(false);
                }
                Err(_) => {}
            }
        }
        if self.trust.as_deref() == Some(fp.as_str()) {
            let _ = keys::known_hosts::learn_known_hosts_path(&self.host, self.port, &pk, &self.known_file);
            return Ok(true);
        }
        *self.verdict.lock().unwrap_or_else(|e| e.into_inner()) = Some(format!("{UNKNOWN_HOST}{fp}"));
        Ok(false)
    }
}

fn expand_home(p: &str) -> PathBuf {
    match p.strip_prefix("~/") {
        Some(rest) => PathBuf::from(crate::util::dirs_home()).join(rest),
        None => PathBuf::from(p),
    }
}

fn sftp_err(e: russh_sftp::client::error::Error) -> String {
    match e {
        russh_sftp::client::error::Error::Status(s) => match s.status_code {
            StatusCode::NoSuchFile => "No such file or folder".into(),
            StatusCode::PermissionDenied => "Permission denied".into(),
            _ if !s.error_message.is_empty() => s.error_message,
            c => format!("{c}"),
        },
        e => e.to_string(),
    }
}

fn is_missing(e: &russh_sftp::client::error::Error) -> bool {
    matches!(e, russh_sftp::client::error::Error::Status(s) if s.status_code == StatusCode::NoSuchFile)
}

fn item(name: String, a: &russh_sftp::protocol::FileAttributes) -> Item {
    Item {
        name,
        is_dir: a.is_dir(),
        size: a.size.unwrap_or(0),
        modified: a.mtime.unwrap_or(0) as u64,
        is_symlink: a.is_symlink(),
    }
}

impl Sftp {
    pub fn connect(c: &Connection, secret: Option<&str>, trust: Option<&str>, config_dir: &Path) -> Result<Self, String> {
        let host = c.host.trim().to_string();
        if host.is_empty() {
            return Err("Enter the server's name or address".into());
        }
        let port = if c.port == 0 { 22 } else { c.port };
        let user = if c.user.trim().is_empty() {
            std::env::var("USER").unwrap_or_default()
        } else {
            c.user.trim().to_string()
        };
        let verdict = Arc::new(Mutex::new(None));
        let handler = Client {
            host: host.clone(),
            port,
            trust: trust.map(str::to_string),
            known_file: config_dir.join("known_hosts"),
            verdict: verdict.clone(),
        };
        let config = Arc::new(client::Config {
            keepalive_interval: Some(Duration::from_secs(30)),
            keepalive_max: 4,
            ..Default::default()
        });
        let key_file = c.key_file.trim().to_string();
        rt(async move {
            let mut handle = match tokio::time::timeout(CONNECT_TIMEOUT, client::connect(config, (host.as_str(), port), handler)).await {
                Err(_) => return Err(format!("{host} didn't answer")),
                Ok(Err(e)) => {
                    if let Some(v) = verdict.lock().unwrap_or_else(|e| e.into_inner()).take() {
                        return Err(v);
                    }
                    return Err(connect_error(&host, &e));
                }
                Ok(Ok(h)) => h,
            };
            if !authenticate(&mut handle, &user, secret, &key_file).await? {
                return Err(if !key_file.is_empty() {
                    "The server didn't accept that key".into()
                } else if secret.is_some() {
                    "The server didn't accept that user name and password".into()
                } else {
                    "The server wants a password, or a key it knows".into()
                });
            }
            let channel = handle.channel_open_session().await.map_err(|e| e.to_string())?;
            channel.request_subsystem(true, "sftp").await.map_err(|e| e.to_string())?;
            let sftp = SftpSession::new(channel.into_stream())
                .await
                .map_err(|e| format!("The server doesn't offer SFTP: {e}"))?;
            sftp.set_timeout(30);
            Ok(Sftp { handle, sftp })
        })
    }
}

fn connect_error(host: &str, e: &russh::Error) -> String {
    let s = e.to_string();
    if let russh::Error::IO(io) = e {
        return match io.kind() {
            std::io::ErrorKind::ConnectionRefused => format!("{host} refused the connection (is SSH on?)"),
            std::io::ErrorKind::NotFound => format!("Couldn't find {host}"),
            _ if s.contains("failed to lookup") || s.contains("nodename nor servname") => format!("Couldn't find {host}"),
            _ => s,
        };
    }
    s
}

async fn authenticate(h: &mut client::Handle<Client>, user: &str, secret: Option<&str>, key_file: &str) -> Result<bool, String> {
    // Which RSA signature the server wants (it says once logged in to the transport).
    let rsa = h.best_supported_rsa_hash().await.ok().flatten().flatten();
    if !key_file.is_empty() {
        let key = keys::load_secret_key(expand_home(key_file), secret)
            .map_err(|e| format!("Couldn't read the key file: {e}"))?;
        let hash = if key.algorithm().is_rsa() { rsa } else { None };
        let r = h
            .authenticate_publickey(user, PrivateKeyWithHashAlg::new(Arc::new(key), hash))
            .await
            .map_err(|e| e.to_string())?;
        return Ok(r.success());
    }
    if let Some(pw) = secret {
        if h.authenticate_password(user, pw).await.map_err(|e| e.to_string())?.success() {
            return Ok(true);
        }
        // macOS and many others only offer keyboard-interactive.
        let mut r = h
            .authenticate_keyboard_interactive_start(user, None)
            .await
            .map_err(|e| e.to_string())?;
        for _ in 0..4 {
            match r {
                KeyboardInteractiveAuthResponse::Success => return Ok(true),
                KeyboardInteractiveAuthResponse::Failure { .. } => break,
                KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. } => {
                    let answers = prompts.iter().map(|_| pw.to_string()).collect();
                    r = h
                        .authenticate_keyboard_interactive_respond(answers)
                        .await
                        .map_err(|e| e.to_string())?;
                }
            }
        }
    }
    // The SSH agent, then ~/.ssh's usual keys (unencrypted, or with the
    // saved secret as their passphrase).
    if let Ok(mut agent) = keys::agent::client::AgentClient::connect_env().await {
        if let Ok(ids) = agent.request_identities().await {
            for id in ids {
                let keys::agent::AgentIdentity::PublicKey { key, .. } = id else { continue };
                let hash = if key.algorithm().is_rsa() { rsa } else { None };
                if let Ok(r) = h.authenticate_publickey_with(user, key, hash, &mut agent).await {
                    if r.success() {
                        return Ok(true);
                    }
                }
            }
        }
    }
    let ssh = PathBuf::from(crate::util::dirs_home()).join(".ssh");
    for name in ["id_ed25519", "id_ecdsa", "id_rsa"] {
        let Ok(key) = keys::load_secret_key(ssh.join(name), secret) else { continue };
        let hash = if key.algorithm().is_rsa() { rsa } else { None };
        if let Ok(r) = h.authenticate_publickey(user, PrivateKeyWithHashAlg::new(Arc::new(key), hash)).await {
            if r.success() {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

struct Reader(russh_sftp::client::fs::File);

impl Read for Reader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        rt(self.0.read(buf))
    }
}

impl Backend for Sftp {
    fn list(&self, dir: &str) -> Result<Vec<Item>, String> {
        rt(async {
            let rd = self.sftp.read_dir(dir).await.map_err(sftp_err)?;
            let mut out = Vec::new();
            for e in rd {
                let name = e.file_name();
                if name == "." || name == ".." {
                    continue;
                }
                let mut it = item(name, &e.metadata());
                if it.is_symlink {
                    // Show what the link points at, so linked folders open.
                    if let Ok(t) = self.sftp.metadata(super::child(dir, &it.name)).await {
                        it.is_dir = t.is_dir();
                        it.size = t.size.unwrap_or(0);
                    }
                }
                out.push(it);
            }
            Ok(out)
        })
    }

    fn stat(&self, path: &str) -> Result<Option<Item>, String> {
        rt(async {
            match self.sftp.metadata(path).await {
                Ok(a) => Ok(Some(item(super::base_name(path), &a))),
                Err(e) if is_missing(&e) => Ok(None),
                Err(e) => Err(sftp_err(e)),
            }
        })
    }

    fn mkdir(&self, path: &str) -> Result<(), String> {
        rt(self.sftp.create_dir(path)).map_err(sftp_err)
    }

    fn remove_file(&self, path: &str) -> Result<(), String> {
        rt(self.sftp.remove_file(path)).map_err(sftp_err)
    }

    fn remove_dir(&self, path: &str) -> Result<(), String> {
        rt(self.sftp.remove_dir(path)).map_err(sftp_err)
    }

    fn rename(&self, from: &str, to: &str) -> Result<(), String> {
        rt(self.sftp.rename(from, to)).map_err(sftp_err)
    }

    fn open(&self, path: &str) -> Result<Box<dyn Read + Send>, String> {
        let f = rt(self.sftp.open(path)).map_err(sftp_err)?;
        Ok(Box::new(Reader(f)))
    }

    fn upload(&self, path: &str, _size: u64, src: &mut dyn Read) -> Result<(), String> {
        let mut f = rt(self.sftp.create(path)).map_err(sftp_err)?;
        let mut buf = vec![0u8; BUF];
        loop {
            let n = match src.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) => {
                    drop(f);
                    return Err(e.to_string());
                }
            };
            rt(f.write_all(&buf[..n])).map_err(|e| e.to_string())?;
        }
        rt(async {
            f.flush().await?;
            f.shutdown().await
        })
        .map_err(|e| e.to_string())
    }

    fn home(&self) -> Result<String, String> {
        rt(self.sftp.canonicalize(".")).map_err(sftp_err)
    }

    fn alive(&self) -> bool {
        !self.handle.is_closed()
    }
}
