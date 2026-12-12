//! Amazon S3 and the services that speak its API (Cloudflare R2, Backblaze
//! B2, Wasabi, MinIO, DigitalOcean Spaces…), on the app's HTTP client with
//! Signature Version 4 done here.
//!
//! S3 has no folders, only keys; like every S3 browser, a key prefix ending
//! in `/` shows as a folder, and New Folder writes an empty `name/` key. With
//! no bucket in the connection the top level lists the account's buckets.
//! Renaming is copy-then-delete (S3 can't rename); big uploads go up in
//! parts so nothing has to fit in memory.

use super::{Backend, Connection, Item};
use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::Read;
use std::sync::Mutex;

type HmacSha256 = Hmac<Sha256>;

/// Uploads up to this size go in one request; bigger ones in parts this size.
const PART: usize = 8 * 1024 * 1024;
/// S3 allows 10,000 parts; leave room.
const MAX_PARTS: u64 = 9_000;
const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

pub struct S3 {
    access: String,
    secret: String,
    /// `https://s3.amazonaws.com` style base, or the S3-compatible endpoint.
    endpoint: Option<(String, String)>,
    region: String,
    /// The connection's bucket; `None` browses all of them.
    bucket: Option<String>,
    /// Buckets AWS said live in another region.
    regions: Mutex<HashMap<String, String>>,
}

struct Resp {
    status: u16,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

// ── Encoding and signing ───────────────────────────────────

fn enc(s: &str, keep_slash: bool) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        let c = b as char;
        if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '~') || (keep_slash && c == '/') {
            out.push(c);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn sha_hex(b: &[u8]) -> String {
    hex(&Sha256::digest(b))
}

fn hmac(key: &[u8], msg: &str) -> Vec<u8> {
    let mut m = <HmacSha256 as KeyInit>::new_from_slice(key).expect("any key length");
    m.update(msg.as_bytes());
    m.finalize().into_bytes().to_vec()
}

/// (`20260101T120000Z`, `20260101`) for now, in UTC.
fn stamp() -> (String, String) {
    let t = time::OffsetDateTime::now_utc();
    let date = format!("{:04}{:02}{:02}", t.year(), t.month() as u8, t.day());
    (format!("{date}T{:02}{:02}{:02}Z", t.hour(), t.minute(), t.second()), date)
}

/// The `Authorization` header for one request (Signature Version 4).
#[allow(clippy::too_many_arguments)]
fn authorization(
    method: &str,
    host: &str,
    uri: &str,
    query: &[(String, String)],
    extra: &[(String, String)],
    payload: &str,
    amz_date: &str,
    date: &str,
    region: &str,
    access: &str,
    secret: &str,
) -> String {
    let mut q: Vec<(String, String)> = query.iter().map(|(k, v)| (enc(k, false), enc(v, false))).collect();
    q.sort();
    let canonical_query = q.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&");
    let mut headers: Vec<(String, String)> = vec![
        ("host".into(), host.to_string()),
        ("x-amz-content-sha256".into(), payload.to_string()),
        ("x-amz-date".into(), amz_date.to_string()),
    ];
    headers.extend(extra.iter().map(|(k, v)| (k.to_lowercase(), v.trim().to_string())));
    headers.sort();
    let canonical_headers: String = headers.iter().map(|(k, v)| format!("{k}:{v}\n")).collect();
    let signed = headers.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>().join(";");
    let request = format!("{method}\n{uri}\n{canonical_query}\n{canonical_headers}\n{signed}\n{payload}");
    let scope = format!("{date}/{region}/s3/aws4_request");
    let to_sign = format!("AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}", sha_hex(request.as_bytes()));
    let k = hmac(format!("AWS4{secret}").as_bytes(), date);
    let k = hmac(&k, region);
    let k = hmac(&k, "s3");
    let k = hmac(&k, "aws4_request");
    let sig = hex(&hmac(&k, &to_sign));
    format!("AWS4-HMAC-SHA256 Credential={access}/{scope}, SignedHeaders={signed}, Signature={sig}")
}

/// `https://host:port/x` → (`https`, `host:port`), leaving out a default port.
fn split_endpoint(url: &str) -> Result<(String, String), String> {
    let url = url.trim().trim_end_matches('/');
    let (scheme, rest) = match url.split_once("://") {
        Some((s, r)) => (s.to_lowercase(), r),
        None => ("https".to_string(), url),
    };
    if scheme != "https" && scheme != "http" {
        return Err("The endpoint should start with https://".into());
    }
    let host = rest.split('/').next().unwrap_or("");
    if host.is_empty() {
        return Err("Enter the endpoint's address".into());
    }
    let host = match (scheme.as_str(), host.rsplit_once(':')) {
        ("https", Some((h, "443"))) | ("http", Some((h, "80"))) => h,
        _ => host,
    };
    Ok((scheme, host.to_string()))
}

fn xml_text<'a>(n: roxmltree::Node<'a, 'a>, tag: &str) -> Option<&'a str> {
    n.children().find(|c| c.tag_name().name() == tag).and_then(|c| c.text())
}

/// S3's `2026-01-02T03:04:05.000Z` as Unix seconds.
fn parse_time(s: &str) -> u64 {
    let f = time::format_description::well_known::Rfc3339;
    time::OffsetDateTime::parse(s, &f).map(|t| t.unix_timestamp().max(0) as u64).unwrap_or(0)
}

/// HTTP dates (`Last-Modified`), as Unix seconds.
fn parse_http_date(s: &str) -> u64 {
    let f = time::format_description::well_known::Rfc2822;
    time::OffsetDateTime::parse(&s.replace("GMT", "+0000"), &f)
        .map(|t| t.unix_timestamp().max(0) as u64)
        .unwrap_or(0)
}

fn error_of(r: &Resp) -> String {
    let text = String::from_utf8_lossy(&r.body);
    let (code, msg) = roxmltree::Document::parse(&text)
        .ok()
        .map(|d| {
            let root = d.root_element();
            (xml_text(root, "Code").unwrap_or("").to_string(), xml_text(root, "Message").unwrap_or("").to_string())
        })
        .unwrap_or_default();
    match code.as_str() {
        "InvalidAccessKeyId" => "The access key ID isn't right".into(),
        "SignatureDoesNotMatch" => "The secret access key isn't right".into(),
        "AccessDenied" => "Access denied".into(),
        "NoSuchBucket" => "There's no bucket by that name".into(),
        "BucketAlreadyExists" | "BucketAlreadyOwnedByYou" => "That bucket name is taken".into(),
        _ if !msg.is_empty() => msg,
        _ if !code.is_empty() => code,
        _ => match r.status {
            403 => "Access denied".into(),
            404 => "Not found".into(),
            s => format!("The server answered {s}"),
        },
    }
}

impl S3 {
    pub fn connect(c: &Connection, secret: Option<&str>) -> Result<Self, String> {
        let access = c.user.trim().to_string();
        let secret = secret.unwrap_or("").trim().to_string();
        if access.is_empty() || secret.is_empty() {
            return Err("Enter the access key ID and the secret access key".into());
        }
        let endpoint = if c.endpoint.trim().is_empty() { None } else { Some(split_endpoint(&c.endpoint)?) };
        let bucket = c.path.trim().trim_matches('/');
        let s3 = S3 {
            access,
            secret,
            endpoint,
            region: if c.region.trim().is_empty() {
                if c.endpoint.trim().is_empty() { "us-east-1".into() } else { "auto".into() }
            } else {
                c.region.trim().to_string()
            },
            bucket: (!bucket.is_empty()).then(|| bucket.to_string()),
            regions: Mutex::new(HashMap::new()),
        };
        // Check the keys (and the bucket) now, not on the first click.
        s3.list("/")?;
        Ok(s3)
    }

    /// (bucket, key) for a path; no bucket at the top of an all-buckets connection.
    fn locate(&self, path: &str) -> (Option<String>, String) {
        let p = path.trim_start_matches('/');
        match &self.bucket {
            Some(b) => (Some(b.clone()), p.to_string()),
            None => match p.split_once('/') {
                Some((b, k)) => (Some(b.to_string()), k.to_string()),
                None if p.is_empty() => (None, String::new()),
                None => (Some(p.to_string()), String::new()),
            },
        }
    }

    fn region_for(&self, bucket: Option<&str>) -> String {
        bucket
            .and_then(|b| self.regions.lock().ok()?.get(b).cloned())
            .unwrap_or_else(|| self.region.clone())
    }

    /// (scheme, host, path) for a request to `bucket`/`key`.
    fn address(&self, bucket: Option<&str>, key: &str, region: &str) -> (String, String, String) {
        let key = enc(key, true);
        match (&self.endpoint, bucket) {
            // S3-compatible services: path style, which all of them take.
            (Some((scheme, host)), Some(b)) => (scheme.clone(), host.clone(), format!("/{}/{key}", enc(b, false))),
            (Some((scheme, host)), None) => (scheme.clone(), host.clone(), "/".into()),
            (None, None) => ("https".into(), format!("s3.{region}.amazonaws.com"), "/".into()),
            // AWS: virtual-hosted style, unless the name can't be a host name.
            (None, Some(b)) if !b.contains('.') && b.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') => {
                ("https".into(), format!("{b}.s3.{region}.amazonaws.com"), format!("/{key}"))
            }
            (None, Some(b)) => ("https".into(), format!("s3.{region}.amazonaws.com"), format!("/{}/{key}", enc(b, false))),
        }
    }

    fn request(
        &self,
        method: &str,
        bucket: Option<&str>,
        key: &str,
        query: &[(&str, &str)],
        extra: &[(&str, &str)],
        body: Option<&[u8]>,
        stream: bool,
    ) -> Result<(Resp, Option<ureq::BodyReader<'static>>), String> {
        for attempt in 0..2 {
            let region = self.region_for(bucket);
            let (scheme, host, uri) = self.address(bucket, key, &region);
            let query: Vec<(String, String)> = query.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
            let extra: Vec<(String, String)> = extra.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
            let payload = body.map(sha_hex).unwrap_or_else(|| EMPTY_SHA256.into());
            let (amz_date, date) = stamp();
            let auth = authorization(method, &host, &uri, &query, &extra, &payload, &amz_date, &date, &region, &self.access, &self.secret);
            let qs = {
                let mut q: Vec<String> = query.iter().map(|(k, v)| if v.is_empty() && k == "uploads" { enc(k, false) } else { format!("{}={}", enc(k, false), enc(v, false)) }).collect();
                q.sort();
                q.join("&")
            };
            let url = if qs.is_empty() { format!("{scheme}://{host}{uri}") } else { format!("{scheme}://{host}{uri}?{qs}") };
            let mut req = ureq::http::Request::builder()
                .method(method)
                .uri(&url)
                .header("x-amz-date", &amz_date)
                .header("x-amz-content-sha256", &payload)
                .header("authorization", auth);
            for (k, v) in &extra {
                req = req.header(k.as_str(), v.as_str());
            }
            let res = match body {
                Some(b) => super::http().run(req.body(b.to_vec()).map_err(|e| e.to_string())?),
                None => super::http().run(req.body(()).map_err(|e| e.to_string())?),
            }
            .map_err(|e| super::http_error(&host, e))?;
            let status = res.status().as_u16();
            let headers: HashMap<String, String> = res
                .headers()
                .iter()
                .map(|(k, v)| (k.as_str().to_lowercase(), v.to_str().unwrap_or("").to_string()))
                .collect();
            // AWS: the bucket lives in another region; ask there.
            if attempt == 0 && self.endpoint.is_none() && matches!(status, 301 | 307 | 400) {
                if let (Some(b), Some(r)) = (bucket, headers.get("x-amz-bucket-region")) {
                    if *r != region {
                        if let Ok(mut m) = self.regions.lock() {
                            m.insert(b.to_string(), r.clone());
                        }
                        continue;
                    }
                }
            }
            if stream && (200..300).contains(&status) {
                return Ok((Resp { status, headers, body: Vec::new() }, Some(res.into_body().into_reader())));
            }
            let body = res.into_body().read_to_vec().unwrap_or_default();
            return Ok((Resp { status, headers, body }, None));
        }
        Err("The bucket moved region twice".into())
    }

    fn call(&self, method: &str, bucket: Option<&str>, key: &str, query: &[(&str, &str)], extra: &[(&str, &str)], body: Option<&[u8]>) -> Result<Resp, String> {
        let (r, _) = self.request(method, bucket, key, query, extra, body, false)?;
        if !(200..300).contains(&r.status) {
            return Err(error_of(&r));
        }
        Ok(r)
    }

    fn list_buckets(&self) -> Result<Vec<Item>, String> {
        let r = self.call("GET", None, "", &[], &[], None)?;
        let text = String::from_utf8_lossy(&r.body);
        let doc = roxmltree::Document::parse(&text).map_err(|e| e.to_string())?;
        Ok(doc
            .descendants()
            .filter(|n| n.tag_name().name() == "Bucket")
            .filter_map(|b| {
                Some(Item {
                    name: xml_text(b, "Name")?.to_string(),
                    is_dir: true,
                    modified: xml_text(b, "CreationDate").map(parse_time).unwrap_or(0),
                    ..Default::default()
                })
            })
            .collect())
    }

    /// One page of keys under `prefix`; with `delimiter`, folders too.
    fn list_page(&self, bucket: &str, prefix: &str, delimiter: bool, token: Option<&str>, max: Option<&str>) -> Result<(Vec<(String, u64, u64)>, Vec<String>, Option<String>), String> {
        let mut q: Vec<(&str, &str)> = vec![("list-type", "2"), ("prefix", prefix)];
        if delimiter {
            q.push(("delimiter", "/"));
        }
        if let Some(t) = token {
            q.push(("continuation-token", t));
        }
        if let Some(m) = max {
            q.push(("max-keys", m));
        }
        let r = self.call("GET", Some(bucket), "", &q, &[], None)?;
        let text = String::from_utf8_lossy(&r.body);
        let doc = roxmltree::Document::parse(&text).map_err(|e| e.to_string())?;
        let root = doc.root_element();
        let files = root
            .children()
            .filter(|n| n.tag_name().name() == "Contents")
            .filter_map(|n| {
                Some((
                    xml_text(n, "Key")?.to_string(),
                    xml_text(n, "Size").and_then(|s| s.parse().ok()).unwrap_or(0),
                    xml_text(n, "LastModified").map(parse_time).unwrap_or(0),
                ))
            })
            .collect();
        let dirs = root
            .children()
            .filter(|n| n.tag_name().name() == "CommonPrefixes")
            .filter_map(|n| xml_text(n, "Prefix").map(str::to_string))
            .collect();
        let next = (xml_text(root, "IsTruncated") == Some("true"))
            .then(|| xml_text(root, "NextContinuationToken").map(str::to_string))
            .flatten();
        Ok((files, dirs, next))
    }

    /// Every key under `prefix` (no folders), for renaming a folder.
    fn all_keys(&self, bucket: &str, prefix: &str) -> Result<Vec<String>, String> {
        let mut out = Vec::new();
        let mut token = None;
        loop {
            let (files, _, next) = self.list_page(bucket, prefix, false, token.as_deref(), None)?;
            out.extend(files.into_iter().map(|f| f.0));
            match next {
                Some(t) => token = Some(t),
                None => return Ok(out),
            }
        }
    }

    fn copy_key(&self, bucket: &str, from: &str, to: &str) -> Result<(), String> {
        let source = format!("/{}/{}", enc(bucket, false), enc(from, true));
        let response = self.call("PUT", Some(bucket), to, &[], &[("x-amz-copy-source", &source)], Some(&[]))?;
        // A server-side copy can report an error inside a successful HTTP response.
        let body = String::from_utf8_lossy(&response.body);
        let doc = roxmltree::Document::parse(body.trim()).map_err(|e| e.to_string())?;
        if doc.root_element().tag_name().name() != "CopyObjectResult" {
            return Err("S3 did not confirm the copy. Original kept.".into());
        }
        Ok(())
    }

    fn put_parts(&self, bucket: &str, key: &str, size: u64, first: Vec<u8>, src: &mut dyn Read) -> Result<(), String> {
        let part = PART.max(size.div_ceil(MAX_PARTS) as usize);
        let r = self.call("POST", Some(bucket), key, &[("uploads", "")], &[], Some(&[]))?;
        let text = String::from_utf8_lossy(&r.body);
        let upload_id = roxmltree::Document::parse(&text)
            .ok()
            .and_then(|d| xml_text(d.root_element(), "UploadId").map(str::to_string))
            .ok_or("The server didn't start the upload")?;
        let abort = |e: String| {
            let _ = self.call("DELETE", Some(bucket), key, &[("uploadId", &upload_id)], &[], None);
            e
        };
        let mut etags = Vec::new();
        let mut buf = first;
        loop {
            if buf.len() < part {
                let more = read_up_to(src, part - buf.len()).map_err(&abort)?;
                buf.extend(more);
            }
            if buf.is_empty() {
                break;
            }
            let n = (etags.len() + 1).to_string();
            let r = self
                .call("PUT", Some(bucket), key, &[("partNumber", &n), ("uploadId", &upload_id)], &[], Some(&buf))
                .map_err(&abort)?;
            etags.push(r.headers.get("etag").cloned().unwrap_or_default());
            let last = buf.len() < part;
            buf.clear();
            if last {
                break;
            }
        }
        let mut xml = String::from("<CompleteMultipartUpload>");
        for (i, e) in etags.iter().enumerate() {
            xml.push_str(&format!("<Part><PartNumber>{}</PartNumber><ETag>{}</ETag></Part>", i + 1, e.replace('&', "&amp;").replace('"', "&quot;")));
        }
        xml.push_str("</CompleteMultipartUpload>");
        let r = self
            .call("POST", Some(bucket), key, &[("uploadId", &upload_id)], &[("content-type", "application/xml")], Some(xml.as_bytes()))
            .map_err(&abort)?;
        // A completion can fail with a 200 that carries an error.
        let body = String::from_utf8_lossy(&r.body);
        if !roxmltree::Document::parse(body.trim()).is_ok_and(|doc| {
            doc.root_element().tag_name().name() == "CompleteMultipartUploadResult"
        }) {
            return Err(abort(error_of(&Resp { status: 500, ..r })));
        }
        Ok(())
    }
}

fn read_up_to(src: &mut dyn Read, n: usize) -> Result<Vec<u8>, String> {
    let mut buf = Vec::with_capacity(n.min(PART));
    src.take(n as u64).read_to_end(&mut buf).map_err(|e| e.to_string())?;
    Ok(buf)
}

impl Backend for S3 {
    fn atomic_upload(&self) -> bool { true }

    fn list(&self, dir: &str) -> Result<Vec<Item>, String> {
        let (bucket, key) = self.locate(dir);
        let Some(bucket) = bucket else { return self.list_buckets() };
        let prefix = if key.is_empty() { String::new() } else { format!("{}/", key.trim_end_matches('/')) };
        let mut out = Vec::new();
        let mut token = None;
        for _ in 0..50 {
            let (files, dirs, next) = self.list_page(&bucket, &prefix, true, token.as_deref(), None)?;
            for d in dirs {
                let name = d[prefix.len()..].trim_end_matches('/').to_string();
                if !name.is_empty() {
                    out.push(Item { name, is_dir: true, ..Default::default() });
                }
            }
            for (k, size, modified) in files {
                let name = k[prefix.len()..].to_string();
                // The folder's own marker isn't in it.
                if !name.is_empty() && !name.contains('/') {
                    out.push(Item { name, size, modified, ..Default::default() });
                }
            }
            match next {
                Some(t) => token = Some(t),
                None => break,
            }
        }
        Ok(out)
    }

    fn stat(&self, path: &str) -> Result<Option<Item>, String> {
        let (bucket, key) = self.locate(path);
        let name = super::base_name(path);
        let Some(bucket) = bucket else { return Ok(Some(Item { name, is_dir: true, ..Default::default() })) };
        if key.is_empty() {
            let (r, _) = self.request("HEAD", Some(&bucket), "", &[], &[], None, false)?;
            return Ok((200..300).contains(&r.status).then(|| Item { name, is_dir: true, ..Default::default() }));
        }
        let (r, _) = self.request("HEAD", Some(&bucket), &key, &[], &[], None, false)?;
        if (200..300).contains(&r.status) {
            return Ok(Some(Item {
                name,
                size: r.headers.get("content-length").and_then(|s| s.parse().ok()).unwrap_or(0),
                modified: r.headers.get("last-modified").map(|s| parse_http_date(s)).unwrap_or(0),
                ..Default::default()
            }));
        }
        if r.status != 404 {
            return Err(error_of(&r));
        }
        let (files, dirs, _) = self.list_page(&bucket, &format!("{}/", key.trim_end_matches('/')), true, None, Some("1"))?;
        Ok((!files.is_empty() || !dirs.is_empty()).then(|| Item { name, is_dir: true, ..Default::default() }))
    }

    fn mkdir(&self, path: &str) -> Result<(), String> {
        let (bucket, key) = self.locate(path);
        let Some(bucket) = bucket else { return Err("Can't make a folder here".into()) };
        if key.is_empty() {
            // A new bucket, in the connection's region.
            let body = if self.endpoint.is_none() && self.region != "us-east-1" {
                format!("<CreateBucketConfiguration><LocationConstraint>{}</LocationConstraint></CreateBucketConfiguration>", self.region)
            } else {
                String::new()
            };
            return self.call("PUT", Some(&bucket), "", &[], &[], Some(body.as_bytes())).map(|_| ());
        }
        self.call("PUT", Some(&bucket), &format!("{}/", key.trim_end_matches('/')), &[], &[], Some(&[])).map(|_| ())
    }

    fn remove_file(&self, path: &str) -> Result<(), String> {
        let (bucket, key) = self.locate(path);
        let bucket = bucket.ok_or("Not a file")?;
        self.call("DELETE", Some(&bucket), &key, &[], &[], None).map(|_| ())
    }

    fn remove_dir(&self, path: &str) -> Result<(), String> {
        let (bucket, key) = self.locate(path);
        let bucket = bucket.ok_or("Not a folder")?;
        if key.is_empty() {
            return self.call("DELETE", Some(&bucket), "", &[], &[], None).map(|_| ());
        }
        self.call("DELETE", Some(&bucket), &format!("{}/", key.trim_end_matches('/')), &[], &[], None).map(|_| ())
    }

    fn rename(&self, from: &str, to: &str) -> Result<(), String> {
        let (fb, fk) = self.locate(from);
        let (tb, tk) = self.locate(to);
        let (Some(fb), Some(tb)) = (fb, tb) else { return Err("Buckets can't be renamed".into()) };
        if fk.is_empty() || tk.is_empty() {
            return Err("Buckets can't be renamed".into());
        }
        if fb != tb {
            return Err("Can't rename into another bucket".into());
        }
        let is_dir = self.stat(from)?.ok_or("It isn't there any more")?.is_dir;
        if !is_dir {
            self.copy_key(&fb, &fk, &tk)?;
            return self.call("DELETE", Some(&fb), &fk, &[], &[], None).map(|_| ());
        }
        let from_p = format!("{}/", fk.trim_end_matches('/'));
        let to_p = format!("{}/", tk.trim_end_matches('/'));
        for k in self.all_keys(&fb, &from_p)? {
            self.copy_key(&fb, &k, &format!("{to_p}{}", &k[from_p.len()..]))?;
            self.call("DELETE", Some(&fb), &k, &[], &[], None)?;
        }
        Ok(())
    }

    fn open(&self, path: &str) -> Result<Box<dyn Read + Send>, String> {
        let (bucket, key) = self.locate(path);
        let bucket = bucket.ok_or("Not a file")?;
        let (r, body) = self.request("GET", Some(&bucket), &key, &[], &[], None, true)?;
        match body {
            Some(b) => Ok(Box::new(b)),
            None => Err(error_of(&r)),
        }
    }

    fn upload(&self, path: &str, size: u64, src: &mut dyn Read) -> Result<(), String> {
        let (bucket, key) = self.locate(path);
        let bucket = bucket.ok_or("Choose a bucket first")?;
        if key.is_empty() {
            return Err("Choose a bucket first".into());
        }
        let first = read_up_to(src, PART)?;
        if first.len() < PART {
            return self.call("PUT", Some(&bucket), &key, &[], &[], Some(&first)).map(|_| ());
        }
        self.put_parts(&bucket, &key, size, first, src)
    }

    fn copy(&self, from: &str, to: &str) -> Option<Result<(), String>> {
        let (fb, fk) = self.locate(from);
        let (tb, tk) = self.locate(to);
        match (fb, tb) {
            (Some(fb), Some(tb)) if fb == tb && !fk.is_empty() && !tk.is_empty() => Some(self.copy_key(&fb, &fk, &tk)),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signs_like_the_aws_example() {
        // AWS's documented GET Object example (examples bucket, us-east-1).
        let auth = authorization(
            "GET",
            "examplebucket.s3.amazonaws.com",
            "/test.txt",
            &[],
            &[("range".into(), "bytes=0-9".into())],
            EMPTY_SHA256,
            "20130524T000000Z",
            "20130524",
            "us-east-1",
            "AKIAIOSFODNN7EXAMPLE",
            "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        );
        assert!(auth.ends_with("Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"), "{auth}");
        assert!(auth.contains("SignedHeaders=host;range;x-amz-content-sha256;x-amz-date"));
    }

    #[test]
    fn endpoints_lose_default_ports() {
        assert_eq!(split_endpoint("https://s3.example.com:443/").unwrap(), ("https".into(), "s3.example.com".into()));
        assert_eq!(split_endpoint("http://127.0.0.1:9000").unwrap(), ("http".into(), "127.0.0.1:9000".into()));
        assert_eq!(split_endpoint("minio.local").unwrap(), ("https".into(), "minio.local".into()));
        assert!(split_endpoint("ftp://x").is_err());
    }

    #[test]
    fn encodes_keys_but_keeps_slashes() {
        assert_eq!(enc("a b/c+d.txt", true), "a%20b/c%2Bd.txt");
        assert_eq!(enc("a/b", false), "a%2Fb");
    }

    #[test]
    fn reads_s3_times() {
        assert_eq!(parse_time("2013-05-24T00:00:00.000Z"), 1369353600);
        assert_eq!(parse_http_date("Fri, 24 May 2013 00:00:00 GMT"), 1369353600);
    }
}
