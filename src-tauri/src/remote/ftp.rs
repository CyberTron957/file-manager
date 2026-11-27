//! FTP and FTPS (explicit TLS, the kind servers offer on port 21), on
//! suppaftp with macOS's own TLS.
//!
//! FTP does one thing at a time per connection, so browsing keeps one
//! connection and every download or upload opens its own: a big copy never
//! stalls the file list.

use super::{Backend, Connection, Item};
use std::io::{Read, Write};
use std::net::{SocketAddr, ToSocketAddrs};
use std::sync::Mutex;
use std::time::{Duration, UNIX_EPOCH};
use suppaftp::native_tls::TlsConnector;
use suppaftp::types::FileType;
use suppaftp::{FtpError, NativeTlsConnector, NativeTlsFtpStream, Status};

const TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone)]
struct Login {
    host: String,
    port: u16,
    user: String,
    pass: String,
    tls: bool,
}

pub struct Ftp {
    login: Login,
    ctrl: Mutex<Option<NativeTlsFtpStream>>,
    mlsd: Mutex<Option<bool>>,
}

fn err(e: FtpError) -> String {
    match e {
        FtpError::UnexpectedResponse(r) => {
            let body = String::from_utf8_lossy(&r.body).to_string();
            let msg = body.get(4..).unwrap_or(&body).trim().to_string();
            match r.status {
                Status::NotLoggedIn => "The server didn't accept that user name and password".into(),
                Status::FileUnavailable => if msg.is_empty() { "Not found, or not allowed".into() } else { msg },
                _ if !msg.is_empty() => msg,
                s => format!("The server said {s:?}"),
            }
        }
        e => e.to_string(),
    }
}

fn missing(e: &FtpError) -> bool {
    matches!(e, FtpError::UnexpectedResponse(r) if r.status == Status::FileUnavailable)
}

fn open(l: &Login) -> Result<NativeTlsFtpStream, String> {
    let addr: SocketAddr = (l.host.as_str(), l.port)
        .to_socket_addrs()
        .map_err(|_| format!("Couldn't find {}", l.host))?
        .next()
        .ok_or_else(|| format!("Couldn't find {}", l.host))?;
    let tls = || TlsConnector::new().map(NativeTlsConnector::from).map_err(|e| e.to_string());
    let mut s = {
        let s = NativeTlsFtpStream::connect_timeout(addr, TIMEOUT).map_err(|e| match e {
            FtpError::ConnectionError(io) if io.kind() == std::io::ErrorKind::ConnectionRefused => {
                format!("{} refused the connection", l.host)
            }
            FtpError::ConnectionError(io) if io.kind() == std::io::ErrorKind::TimedOut => format!("{} didn't answer", l.host),
            e => err(e),
        })?;
        if l.tls {
            s.into_secure(tls()?, &l.host).map_err(|e| format!("The server won't do FTPS: {}", err(e)))?
        } else {
            s
        }
    };
    s.get_ref().set_read_timeout(Some(TIMEOUT)).ok();
    s.set_passive_nat_workaround(true);
    let (user, pass) = if l.user.is_empty() { ("anonymous", "anonymous@") } else { (l.user.as_str(), l.pass.as_str()) };
    s.login(user, pass).map_err(err)?;
    let _ = s.opts("UTF8", Some("ON"));
    s.transfer_type(FileType::Binary).map_err(err)?;
    Ok(s)
}

fn to_item(f: &suppaftp::list::File) -> Item {
    Item {
        name: f.name().to_string(),
        is_dir: f.is_directory(),
        size: f.size() as u64,
        modified: f.modified().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0),
        is_symlink: f.is_symlink(),
    }
}

fn parse_line(line: &str, mlsd: bool) -> Option<suppaftp::list::File> {
    use suppaftp::list::ListParser;
    if mlsd {
        return ListParser::parse_mlsd(line).ok();
    }
    ListParser::parse_posix(line).or_else(|_| ListParser::parse_dos(line)).ok()
}

impl Ftp {
    pub fn connect(c: &Connection, secret: Option<&str>) -> Result<Self, String> {
        let host = c.host.trim().to_string();
        if host.is_empty() {
            return Err("Enter the server's name or address".into());
        }
        let tls = c.kind == "ftps";
        let login = Login {
            host,
            port: if c.port == 0 { 21 } else { c.port },
            user: c.user.trim().to_string(),
            pass: secret.unwrap_or("").to_string(),
            tls,
        };
        let s = open(&login)?;
        Ok(Ftp { login, ctrl: Mutex::new(Some(s)), mlsd: Mutex::new(None) })
    }

    /// Runs `f` on the browsing connection, logging in again once if the
    /// server had dropped it.
    fn ctrl<T>(&self, f: impl Fn(&mut NativeTlsFtpStream) -> Result<T, FtpError>) -> Result<T, String> {
        let mut g = self.ctrl.lock().unwrap_or_else(|e| e.into_inner());
        if g.is_none() {
            *g = Some(open(&self.login)?);
        }
        match f(g.as_mut().unwrap()) {
            Ok(v) => Ok(v),
            Err(e @ (FtpError::ConnectionError(_) | FtpError::BadResponse)) => {
                let _ = e;
                *g = Some(open(&self.login)?);
                f(g.as_mut().unwrap()).map_err(err)
            }
            Err(e) => Err(err(e)),
        }
    }

    fn uses_mlsd(&self) -> bool {
        if let Some(v) = *self.mlsd.lock().unwrap_or_else(|e| e.into_inner()) {
            return v;
        }
        let v = self
            .ctrl(|s| s.feat())
            .map(|f| f.keys().any(|k| k.eq_ignore_ascii_case("MLST")))
            .unwrap_or(false);
        *self.mlsd.lock().unwrap_or_else(|e| e.into_inner()) = Some(v);
        v
    }
}

/// A download's data connection, which reports how the transfer went when finished.
trait DataIn: Read + Send {
    fn done(self: Box<Self>) -> Result<(), String>;
}

impl<T: suppaftp::TlsStream + Send> DataIn for suppaftp::TransferStream<T>
where
    suppaftp::TransferStream<T>: Read,
{
    fn done(self: Box<Self>) -> Result<(), String> {
        (*self).finish().map_err(err)
    }
}

struct Download {
    stream: Option<Box<dyn DataIn>>,
    _conn: NativeTlsFtpStream,
}

impl Read for Download {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let Some(s) = self.stream.as_mut() else { return Ok(0) };
        let n = s.read(buf)?;
        if n == 0 {
            if let Some(s) = self.stream.take() {
                s.done().map_err(std::io::Error::other)?;
            }
        }
        Ok(n)
    }
}

impl Backend for Ftp {
    fn list(&self, dir: &str) -> Result<Vec<Item>, String> {
        let mlsd = self.uses_mlsd();
        let lines = self.ctrl(|s| if mlsd { s.mlsd(Some(dir)) } else { s.list(Some(dir)) })?;
        Ok(lines
            .iter()
            .filter_map(|l| parse_line(l, mlsd))
            .filter(|f| f.name() != "." && f.name() != "..")
            .map(|f| to_item(&f))
            .collect())
    }

    fn stat(&self, path: &str) -> Result<Option<Item>, String> {
        if path == "/" {
            return Ok(Some(Item { name: "/".into(), is_dir: true, ..Default::default() }));
        }
        let name = super::base_name(path);
        if self.uses_mlsd() {
            let mut g = self.ctrl.lock().unwrap_or_else(|e| e.into_inner());
            if g.is_none() {
                *g = Some(open(&self.login)?);
            }
            match g.as_mut().unwrap().mlst(Some(path)) {
                Ok(line) => {
                    return Ok(parse_line(line.trim(), true).map(|f| Item { name, ..to_item(&f) }));
                }
                Err(e) if missing(&e) => return Ok(None),
                Err(FtpError::ConnectionError(_)) => *g = None,
                Err(_) => {}
            }
        }
        Ok(self.list(&super::parent(path))?.into_iter().find(|it| it.name == name))
    }

    fn mkdir(&self, path: &str) -> Result<(), String> {
        self.ctrl(|s| s.mkdir(path))
    }

    fn remove_file(&self, path: &str) -> Result<(), String> {
        self.ctrl(|s| s.rm(path))
    }

    fn remove_dir(&self, path: &str) -> Result<(), String> {
        self.ctrl(|s| s.rmdir(path))
    }

    fn rename(&self, from: &str, to: &str) -> Result<(), String> {
        self.ctrl(|s| s.rename(from, to))
    }

    fn open(&self, path: &str) -> Result<Box<dyn Read + Send>, String> {
        let mut conn = open(&self.login)?;
        let stream = conn.retr_as_stream(path).map_err(err)?;
        Ok(Box::new(Download { stream: Some(Box::new(stream)), _conn: conn }))
    }

    fn upload(&self, path: &str, _size: u64, src: &mut dyn Read) -> Result<(), String> {
        let mut conn = open(&self.login)?;
        let mut w = conn.put_with_stream(path).map_err(err)?;
        let mut buf = vec![0u8; 256 * 1024];
        loop {
            let n = src.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            w.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        }
        w.flush().map_err(|e| e.to_string())?;
        w.finish().map_err(err)?;
        let _ = conn.quit();
        Ok(())
    }

    fn home(&self) -> Result<String, String> {
        self.ctrl(|s| s.pwd()).map(|p| if p.is_empty() { "/".into() } else { p })
    }
}
