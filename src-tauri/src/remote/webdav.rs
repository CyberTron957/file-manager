//! WebDAV (Nextcloud, ownCloud, Synology, Box, pCloud, Koofr, Apache and
//! nginx shares…), on the app's HTTP client.
//!
//! The connection's address is the folder the server calls its root; paths
//! in the app are below it. Logins are HTTP Basic, which is what these
//! servers use over HTTPS.

use super::{Backend, Connection, Item};
use base64::Engine;
use std::io::Read;

pub struct WebDav {
    /// `https://host[:port]`
    origin: String,
    /// The address's own path, without a trailing slash (may be empty).
    root: String,
    auth: Option<String>,
}

const PROPS: &str = r#"<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>"#;

fn enc_path(p: &str) -> String {
    p.split('/').map(|s| urlencoding::encode(s).into_owned()).collect::<Vec<_>>().join("/")
}

fn decode(s: &str) -> String {
    urlencoding::decode(s).map(|c| c.into_owned()).unwrap_or_else(|_| s.to_string())
}

fn parse_http_date(s: &str) -> u64 {
    let f = time::format_description::well_known::Rfc2822;
    time::OffsetDateTime::parse(&s.replace("GMT", "+0000"), &f)
        .map(|t| t.unix_timestamp().max(0) as u64)
        .unwrap_or(0)
}

/// `https://h/a/b/` → (`https://h`, `/a/b`).
fn split_url(url: &str) -> Result<(String, String), String> {
    let url = url.trim();
    let url = if url.contains("://") { url.to_string() } else { format!("https://{url}") };
    let (scheme, rest) = url.split_once("://").unwrap();
    if scheme != "https" && scheme != "http" {
        return Err("The address should start with https://".into());
    }
    let (host, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, ""),
    };
    if host.is_empty() {
        return Err("Enter the server's address".into());
    }
    Ok((format!("{scheme}://{host}"), decode(path.trim_end_matches('/'))))
}

impl WebDav {
    pub fn connect(c: &Connection, secret: Option<&str>) -> Result<Self, String> {
        if c.host.trim().is_empty() {
            return Err("Enter the server's address".into());
        }
        let (origin, root) = split_url(&c.host)?;
        let auth = (!c.user.trim().is_empty()).then(|| {
            let raw = format!("{}:{}", c.user.trim(), secret.unwrap_or(""));
            format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(raw))
        });
        let dav = WebDav { origin, root, auth };
        match dav.propfind("/", "0") {
            Ok(_) => Ok(dav),
            Err((401, _)) => Err("The server didn't accept that user name and password".into()),
            Err((404, _)) => Err("There's no WebDAV folder at that address".into()),
            Err((405 | 501, _)) => Err("That address doesn't speak WebDAV".into()),
            Err((_, e)) => Err(e),
        }
    }

    fn url(&self, p: &str) -> String {
        format!("{}{}{}", self.origin, enc_path(&self.root), enc_path(p))
    }

    fn host(&self) -> &str {
        self.origin.split("://").nth(1).unwrap_or(&self.origin)
    }

    fn send(&self, method: &str, p: &str, headers: &[(&str, String)], body: Vec<u8>) -> Result<ureq::http::Response<ureq::Body>, (u16, String)> {
        let mut req = ureq::http::Request::builder().method(method).uri(self.url(p));
        if let Some(a) = &self.auth {
            req = req.header("authorization", a);
        }
        for (k, v) in headers {
            req = req.header(*k, v);
        }
        let req = req.body(body).map_err(|e| (0, e.to_string()))?;
        super::http().run(req).map_err(|e| (0, super::http_error(self.host(), e)))
    }

    fn ok(&self, method: &str, p: &str, headers: &[(&str, String)], body: Vec<u8>) -> Result<ureq::http::Response<ureq::Body>, String> {
        let r = self.send(method, p, headers, body).map_err(|e| e.1)?;
        let s = r.status().as_u16();
        if (200..300).contains(&s) {
            return Ok(r);
        }
        Err(match s {
            401 => "The server didn't accept that user name and password".into(),
            403 => "Not allowed".into(),
            404 => "Not found".into(),
            405 => "The server won't do that here".into(),
            409 => "The folder it goes in isn't there".into(),
            412 => "Something by that name is already there".into(),
            423 => "It's locked".into(),
            507 => "The server is out of space".into(),
            s => format!("The server answered {s}"),
        })
    }

    /// The (path, item) pairs PROPFIND reports, `p` itself included.
    fn propfind(&self, p: &str, depth: &str) -> Result<Vec<(String, Item)>, (u16, String)> {
        let r = self.send(
            "PROPFIND",
            p,
            &[("depth", depth.into()), ("content-type", "application/xml; charset=utf-8".into())],
            PROPS.as_bytes().to_vec(),
        )?;
        let status = r.status().as_u16();
        if status != 207 {
            return Err((status, format!("The server answered {status}")));
        }
        let text = r.into_body().with_config().limit(64 * 1024 * 1024).read_to_string().map_err(|e| (0, e.to_string()))?;
        let doc = roxmltree::Document::parse(&text).map_err(|e| (0, e.to_string()))?;
        let mut out = Vec::new();
        for resp in doc.descendants().filter(|n| n.tag_name().name() == "response") {
            let Some(href) = resp.descendants().find(|n| n.tag_name().name() == "href").and_then(|n| n.text()) else { continue };
            // Hrefs are absolute paths or whole URLs, percent-encoded.
            let href = href.strip_prefix(&self.origin).unwrap_or(href);
            let path = decode(href);
            let Some(rel) = path.strip_prefix(&self.root) else { continue };
            let rel = rel.trim_end_matches('/');
            let rel = if rel.is_empty() { "/".to_string() } else { rel.to_string() };
            // Only the propstat that worked (200) has the values.
            let prop = resp
                .children()
                .filter(|n| n.tag_name().name() == "propstat")
                .find(|ps| {
                    ps.children()
                        .find(|n| n.tag_name().name() == "status")
                        .and_then(|n| n.text())
                        .is_none_or(|t| t.contains(" 200"))
                })
                .and_then(|ps| ps.children().find(|n| n.tag_name().name() == "prop"));
            let text_of = |tag: &str| prop.and_then(|p| p.children().find(|n| n.tag_name().name() == tag)).and_then(|n| n.text());
            let is_dir = prop
                .and_then(|p| p.children().find(|n| n.tag_name().name() == "resourcetype"))
                .is_some_and(|rt| rt.children().any(|n| n.tag_name().name() == "collection"));
            out.push((
                rel.clone(),
                Item {
                    name: super::base_name(&rel),
                    is_dir,
                    size: text_of("getcontentlength").and_then(|s| s.trim().parse().ok()).unwrap_or(0),
                    modified: text_of("getlastmodified").map(parse_http_date).unwrap_or(0),
                    is_symlink: false,
                },
            ));
        }
        Ok(out)
    }
}

impl Backend for WebDav {
    fn list(&self, dir: &str) -> Result<Vec<Item>, String> {
        let me = dir.trim_end_matches('/');
        let me = if me.is_empty() { "/" } else { me };
        let all = self.propfind(dir, "1").map_err(|(s, e)| if s == 404 { "Not found".into() } else { e })?;
        Ok(all.into_iter().filter(|(p, _)| p != me).map(|(_, it)| it).collect())
    }

    fn stat(&self, path: &str) -> Result<Option<Item>, String> {
        match self.propfind(path, "0") {
            Ok(v) => Ok(v.into_iter().next().map(|(_, mut it)| {
                it.name = super::base_name(path);
                it
            })),
            Err((404, _)) => Ok(None),
            Err((_, e)) => Err(e),
        }
    }

    fn mkdir(&self, path: &str) -> Result<(), String> {
        self.ok("MKCOL", path, &[], Vec::new()).map(|_| ())
    }

    fn remove_file(&self, path: &str) -> Result<(), String> {
        self.ok("DELETE", path, &[], Vec::new()).map(|_| ())
    }

    fn remove_dir(&self, path: &str) -> Result<(), String> {
        self.ok("DELETE", &format!("{}/", path.trim_end_matches('/')), &[], Vec::new()).map(|_| ())
    }

    fn rename(&self, from: &str, to: &str) -> Result<(), String> {
        self.ok("MOVE", from, &[("destination", self.url(to)), ("overwrite", "F".into())], Vec::new()).map(|_| ())
    }

    fn open(&self, path: &str) -> Result<Box<dyn Read + Send>, String> {
        let r = self.ok("GET", path, &[], Vec::new())?;
        Ok(Box::new(r.into_body().into_reader()))
    }

    fn upload(&self, path: &str, size: u64, src: &mut dyn Read) -> Result<(), String> {
        let mut req = ureq::http::Request::builder()
            .method("PUT")
            .uri(self.url(path))
            .header("content-length", size.to_string());
        if let Some(a) = &self.auth {
            req = req.header("authorization", a);
        }
        let req = req.body(ureq::SendBody::from_reader(src)).map_err(|e| e.to_string())?;
        let r = super::http().run(req).map_err(|e| super::http_error(self.host(), e))?;
        match r.status().as_u16() {
            200..=299 => Ok(()),
            401 => Err("The server didn't accept that user name and password".into()),
            403 => Err("Not allowed".into()),
            409 => Err("The folder it goes in isn't there".into()),
            507 => Err("The server is out of space".into()),
            s => Err(format!("The server answered {s}")),
        }
    }

    fn copy(&self, from: &str, to: &str) -> Option<Result<(), String>> {
        Some(self.ok("COPY", from, &[("destination", self.url(to)), ("overwrite", "F".into())], Vec::new()).map(|_| ()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_addresses() {
        assert_eq!(split_url("https://cloud.example.com/remote.php/dav/files/me/").unwrap(), ("https://cloud.example.com".into(), "/remote.php/dav/files/me".into()));
        assert_eq!(split_url("nas.local:5006").unwrap(), ("https://nas.local:5006".into(), "".into()));
        assert!(split_url("ftp://x").is_err());
    }

    #[test]
    fn encodes_each_segment() {
        assert_eq!(enc_path("/My Files/a#b.txt"), "/My%20Files/a%23b.txt");
    }
}
