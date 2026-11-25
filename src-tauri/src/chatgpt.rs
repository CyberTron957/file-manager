//! Sign in with ChatGPT: runs the app's AI features on the user's own
//! ChatGPT plan, with no API key. This is OpenAI's flow for locally run apps
//! (developers.openai.com/siwc/token-sharing-open-source):
//!
//! 1. Listen on 127.0.0.1 for the OAuth callback, then open the browser at
//!    auth.openai.com with PKCE. The first sign-in registers this install
//!    (`client_id=dynamic_agent_client`). OpenAI returns the issued
//!    `oaiapp_…` client ID in the callback, and later sign-ins reuse it.
//! 2. Swap the code for access, refresh and ID tokens. They stay on the Rust
//!    side, in a 0600 file next to the window state. The webview only sees
//!    the account's name and email and whether plan usage is on.
//! 3. Model calls go to `POST /v1/responses`, streamed, with `store: false`.
//!    Access tokens last an hour and are refreshed when needed. Each refresh
//!    rotates the refresh token, so refreshes run one at a time.

use crate::util::blocking;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{command, AppHandle, Emitter, Manager};

const AUTHORIZE_URL: &str = "https://auth.openai.com/api/accounts/authorize";
const TOKEN_URL: &str = "https://auth.openai.com/api/accounts/oauth/token";
const REVOKE_URL: &str = "https://auth.openai.com/api/accounts/oauth/revoke";
const ISSUER: &str = "https://auth.openai.com";
const RESOURCE: &str = "https://api.openai.com/v1";
const API: &str = "https://api.openai.com/v1";
const SCOPES: &str = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
/// The scope that lets requests run on the user's plan. Signing in without
/// it gives an identity only.
const PLAN_SCOPE: &str = "chatgpt.tokens.use.direct";
const DYNAMIC_CLIENT: &str = "dynamic_agent_client";
const CALLBACK_PATH: &str = "/auth/callback";
/// The docs' example port. Any free port works: only the port may change
/// between sign-ins, never the host or path.
const PREFERRED_PORT: u16 = 1455;
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(300);
pub const USAGE_URL: &str = "https://chatgpt.com/settings/usage";

/// Errors from a refresh that mean the refresh token is gone for good.
const DEAD_REFRESH: &[&str] = &[
    "invalid_grant",
    "invalid_refresh_token",
    "token_expired",
    "refresh_token_expired",
    "refresh_token_invalidated",
    "refresh_token_reused",
];

// ── Stored state ────────────────────────────────────────────

#[derive(Serialize, Deserialize, Default, Clone)]
struct Vault {
    /// `ext_agent_host_id`: one per installation, made on first use and kept
    /// across sign-outs. A random UUID: opaque, and not a credential.
    #[serde(default)]
    host_id: String,
    /// The registration OpenAI issued to this install. Kept after sign-out
    /// so signing back in doesn't register the app a second time.
    #[serde(default)]
    registration: Option<Registration>,
    #[serde(default)]
    session: Option<Session>,
    /// Model slug picked in the UI. `None` means the first one OpenAI lists.
    #[serde(default)]
    model: Option<String>,
    /// The one-time "You're using your ChatGPT plan" notice was dismissed.
    #[serde(default)]
    welcomed: bool,
}

#[derive(Serialize, Deserialize, Clone)]
struct Registration {
    client_id: String,
    /// The account this registration belongs to. One registration per
    /// account; another account's tokens never go with this client ID.
    sub: String,
    email: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
struct Session {
    id_token: String,
    access_token: String,
    refresh_token: String,
    scope: String,
    /// Unix seconds when the access token stops working.
    expires_at: u64,
    name: Option<String>,
    email: Option<String>,
    saved_at: u64,
}

impl Session {
    fn plan_usage(&self) -> bool {
        self.scope.split_whitespace().any(|s| s == PLAN_SCOPE)
    }
}

static VAULT_PATH: OnceLock<PathBuf> = OnceLock::new();
static VAULT: Mutex<Option<Vault>> = Mutex::new(None);
/// Held for the whole of a token refresh, so two requests never spend the
/// same single-use refresh token.
static REFRESH: Mutex<()> = Mutex::new(());
/// The cancel flag of the sign-in in progress, if any.
static SIGN_IN: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);
static MODELS: Mutex<Option<Vec<Model>>> = Mutex::new(None);

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn vault_path(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(p) = VAULT_PATH.get() {
        return Ok(p.clone());
    }
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    Ok(VAULT_PATH.get_or_init(|| dir.join("chatgpt-session.json")).clone())
}

fn load_vault(path: &Path) -> Vault {
    let mut v: Vault = std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    if v.host_id.is_empty() {
        v.host_id = new_host_id();
    }
    v
}

/// Atomic write, owner-only: the file holds live tokens.
fn save_vault(path: &Path, v: &Vault) -> Result<(), String> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let dir = path.parent().ok_or("no folder for the ChatGPT session")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_vec_pretty(v).map_err(|e| e.to_string())?;
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| format!("couldn't save the ChatGPT session: {e}"))?;
    f.set_permissions(std::fs::Permissions::from_mode(0o600))
        .and_then(|_| f.write_all(&body))
        .and_then(|_| f.sync_all())
        .map_err(|e| format!("couldn't save the ChatGPT session: {e}"))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("couldn't save the ChatGPT session: {e}"))
}

/// Run `f` on the stored state, writing it back if `f` changed it.
fn with_vault<T>(app: &AppHandle, f: impl FnOnce(&mut Vault) -> T) -> Result<T, String> {
    let path = vault_path(app)?;
    let mut guard = lock(&VAULT);
    let v = guard.get_or_insert_with(|| load_vault(&path));
    let before = serde_json::to_vec(v).ok();
    let out = f(v);
    if serde_json::to_vec(v).ok() != before || !path.exists() {
        save_vault(&path, v)?;
    }
    Ok(out)
}

// ── Small helpers ───────────────────────────────────────────

fn random<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    // arc4random_buf never fails and needs no seeding.
    unsafe { libc::arc4random_buf(b.as_mut_ptr().cast(), N) };
    b
}

/// 32 random bytes, base64url: used for `state`, `nonce` and the PKCE verifier.
fn random_token() -> String {
    URL_SAFE_NO_PAD.encode(random::<32>())
}

fn new_host_id() -> String {
    let mut b = random::<16>();
    b[6] = (b[6] & 0x0f) | 0x40; // version 4
    b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!(
        "urn:uuid:{}-{}-{}-{}-{}",
        &h[0..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..32]
    )
}

fn pkce_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        let tls = ureq::tls::TlsConfig::builder()
            .provider(ureq::tls::TlsProvider::NativeTls)
            .root_certs(ureq::tls::RootCerts::PlatformVerifier)
            .build();
        ureq::Agent::config_builder()
            .tls_config(tls)
            // Error bodies carry the codes we need (usage limit, eligibility).
            .http_status_as_error(false)
            .timeout_connect(Some(Duration::from_secs(20)))
            .timeout_recv_response(Some(Duration::from_secs(120)))
            // A reasoning model can think for a while between stream events.
            .timeout_per_read(Some(Duration::from_secs(300)))
            .build()
            .new_agent()
    })
}

fn post_form(url: &str, form: &[(&str, &str)]) -> Result<(u16, Value), String> {
    let resp = agent()
        .post(url)
        .send_form(form.iter().copied())
        .map_err(|e| format!("couldn't reach OpenAI: {e}"))?;
    let status = resp.status().as_u16();
    let body = resp.into_body().read_to_string().unwrap_or_default();
    Ok((status, serde_json::from_str(&body).unwrap_or(Value::Null)))
}

/// The error code in an OAuth or API error body, whichever shape it has.
fn error_code(body: &Value) -> Option<String> {
    body["error"]["code"]
        .as_str()
        .or_else(|| body["error"].as_str())
        .or_else(|| body["code"].as_str())
        .map(str::to_string)
}

fn error_message(body: &Value) -> Option<String> {
    body["error"]["message"]
        .as_str()
        .or_else(|| body["error_description"].as_str())
        .or_else(|| body["message"].as_str())
        .or_else(|| body["detail"].as_str())
        .map(str::to_string)
}

fn open_in_browser(url: &str) -> Result<(), String> {
    let ok = std::process::Command::new("/usr/bin/open")
        .arg(url)
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if ok {
        Ok(())
    } else {
        Err("couldn't open your web browser".into())
    }
}

// ── Status ──────────────────────────────────────────────────

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub signed_in: bool,
    /// The account allowed this app to use its plan.
    pub plan_usage: bool,
    pub name: Option<String>,
    pub email: Option<String>,
    pub model: Option<String>,
    /// Show the one-time "You're using your ChatGPT plan" notice.
    pub show_welcome: bool,
    pub signing_in: bool,
}

pub fn status(app: &AppHandle) -> Status {
    let signing_in = lock(&SIGN_IN).is_some();
    with_vault(app, |v| {
        let s = v.session.as_ref();
        let plan = s.is_some_and(Session::plan_usage);
        Status {
            signed_in: s.is_some(),
            plan_usage: plan,
            name: s.and_then(|s| s.name.clone()),
            email: s.and_then(|s| s.email.clone()),
            model: v.model.clone(),
            show_welcome: plan && !v.welcomed,
            signing_in,
        }
    })
    .unwrap_or(Status {
        signed_in: false,
        plan_usage: false,
        name: None,
        email: None,
        model: None,
        show_welcome: false,
        signing_in,
    })
}

/// Signed in, with plan usage allowed: AI requests can run on the plan.
pub fn ready(app: &AppHandle) -> bool {
    let s = status(app);
    s.signed_in && s.plan_usage
}

/// Every window keeps its own copy of the status (tool windows have their
/// own store), so changes go out as an event to all of them.
fn emit_status(app: &AppHandle) {
    let _ = app.emit("chatgpt:status", status(app));
}

// ── Sign-in ─────────────────────────────────────────────────

const CANCELLED: &str = "CANCELLED";

struct Attempt {
    client_id: String,
    /// The app name OpenAI shows on the consent screen. First registration only.
    register_as: Option<String>,
    login_hint: Option<String>,
    host_id: String,
    redirect_uri: String,
    state: String,
    nonce: String,
    verifier: String,
    /// Ask again for plan usage after the user declined it once.
    consent: bool,
}

fn authorize_url(a: &Attempt) -> String {
    let mut q: Vec<(&str, String)> = vec![("client_id", a.client_id.clone())];
    if let Some(name) = &a.register_as {
        q.push(("agent_name_hint", name.clone()));
    }
    q.push(("ext_agent_host_id", a.host_id.clone()));
    if let Some(hint) = &a.login_hint {
        q.push(("login_hint", hint.clone()));
    }
    q.extend([
        ("response_type", "code".to_string()),
        ("redirect_uri", a.redirect_uri.clone()),
        ("scope", SCOPES.to_string()),
        ("resource", RESOURCE.to_string()),
        ("state", a.state.clone()),
        ("nonce", a.nonce.clone()),
        ("code_challenge_method", "S256".to_string()),
        ("code_challenge", pkce_challenge(&a.verifier)),
    ]);
    if a.consent {
        q.push(("prompt", "consent".to_string()));
    }
    let qs: Vec<String> = q
        .iter()
        .map(|(k, v)| format!("{k}={}", urlencoding::encode(v)))
        .collect();
    format!("{AUTHORIZE_URL}?{}", qs.join("&"))
}

fn decode_component(s: &str) -> String {
    let s = s.replace('+', " ");
    urlencoding::decode(&s)
        .map(|c| c.into_owned())
        .unwrap_or(s)
}

/// `Some(params)` when `url` (a request target like `/auth/callback?code=…`)
/// is the OAuth callback.
fn callback_params(url: &str) -> Option<Vec<(String, String)>> {
    let (path, query) = url.split_once('?').unwrap_or((url, ""));
    if path != CALLBACK_PATH {
        return None;
    }
    Some(
        query
            .split('&')
            .filter(|kv| !kv.is_empty())
            .map(|kv| {
                let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
                (decode_component(k), decode_component(v))
            })
            .collect(),
    )
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Audience {
    One(String),
    Many(Vec<String>),
}

#[derive(Deserialize)]
struct Claims {
    iss: String,
    aud: Audience,
    exp: u64,
    #[serde(default)]
    nonce: Option<String>,
    sub: String,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    name: Option<String>,
}

/// Checks the ID token's claims. The signature isn't checked: the token comes
/// straight from the token endpoint over TLS, which OpenID Connect Core
/// (3.1.3.7) accepts in place of a signature check.
fn check_id_token(token: &str, client_id: &str, nonce: Option<&str>, at: u64) -> Result<Claims, String> {
    let bad = || "ChatGPT sent back an ID token this app can't read".to_string();
    let payload = token.split('.').nth(1).ok_or_else(bad)?;
    let bytes = URL_SAFE_NO_PAD
        .decode(payload.trim_end_matches('='))
        .map_err(|_| bad())?;
    let c: Claims = serde_json::from_slice(&bytes).map_err(|_| bad())?;
    if c.iss != ISSUER {
        return Err(format!("unexpected ID token issuer {}", c.iss));
    }
    let aud_ok = match &c.aud {
        Audience::One(a) => a == client_id,
        Audience::Many(v) => v.iter().any(|a| a == client_id),
    };
    if !aud_ok {
        return Err("the ID token was issued to another app".into());
    }
    if c.exp <= at {
        return Err("the ID token has already expired. Check that your Mac's clock is right".into());
    }
    if let Some(n) = nonce {
        if c.nonce.as_deref() != Some(n) {
            return Err("the ID token doesn't match this sign-in".into());
        }
    }
    Ok(c)
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    id_token: Option<String>,
    #[serde(default)]
    expires_in: Option<u64>,
    #[serde(default)]
    scope: Option<String>,
}

fn page(code: u16, title: &str, text: &str) -> tiny_http::Response<std::io::Cursor<Vec<u8>>> {
    let esc = |s: &str| s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    let html = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\">\
         <meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>{t}</title>\
         <style>:root{{color-scheme:light dark}}body{{margin:0;padding:0 16px;min-height:100vh;display:grid;\
         place-items:center;font:15px/1.5 -apple-system,system-ui,sans-serif;background:Canvas;color:CanvasText}}\
         main{{max-width:420px;text-align:center}}h1{{font-size:20px;margin:0 0 6px}}p{{margin:0;opacity:.7}}</style>\
         </head><body><main><h1>{t}</h1><p>{x}</p></main></body></html>",
        t = esc(title),
        x = esc(text)
    );
    let header = tiny_http::Header::from_bytes("Content-Type", "text/html; charset=utf-8")
        .expect("static header");
    tiny_http::Response::from_string(html)
        .with_status_code(code)
        .with_header(header)
}

fn sign_in_blocking(app: &AppHandle, consent: bool, cancel: &AtomicBool) -> Result<(), String> {
    let (host_id, reg) = with_vault(app, |v| (v.host_id.clone(), v.registration.clone()))?;
    let server = tiny_http::Server::http(("127.0.0.1", PREFERRED_PORT))
        .or_else(|_| tiny_http::Server::http(("127.0.0.1", 0)))
        .map_err(|e| format!("couldn't start sign-in: {e}"))?;
    let port = server
        .server_addr()
        .to_ip()
        .map(|a| a.port())
        .ok_or("couldn't start sign-in")?;
    let app_name = app.package_info().name.clone();
    let attempt = Attempt {
        client_id: reg
            .as_ref()
            .map(|r| r.client_id.clone())
            .unwrap_or_else(|| DYNAMIC_CLIENT.into()),
        register_as: reg.is_none().then_some(app_name.clone()),
        login_hint: reg.as_ref().and_then(|r| r.email.clone()),
        host_id,
        redirect_uri: format!("http://127.0.0.1:{port}{CALLBACK_PATH}"),
        state: random_token(),
        nonce: random_token(),
        verifier: random_token(),
        consent,
    };
    open_in_browser(&authorize_url(&attempt))?;

    let deadline = Instant::now() + SIGN_IN_TIMEOUT;
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err(CANCELLED.into());
        }
        if Instant::now() > deadline {
            return Err("Sign-in timed out. Try again.".into());
        }
        let Some(req) = server
            .recv_timeout(Duration::from_millis(250))
            .map_err(|e| e.to_string())?
        else {
            continue;
        };
        let Some(params) = callback_params(req.url()) else {
            let _ = req.respond(tiny_http::Response::from_string("Not found").with_status_code(404));
            continue;
        };
        let get = |k: &str| params.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone());
        // A callback without our state isn't from this sign-in. Ignore it.
        if get("state").as_deref() != Some(attempt.state.as_str()) {
            let _ = req.respond(page(400, "This sign-in link has expired", &format!("Go back to {app_name} and start again.")));
            continue;
        }
        if let Some(err) = get("error") {
            let _ = req.respond(page(200, "Sign-in cancelled", "You can close this tab."));
            return Err(if err == "access_denied" {
                CANCELLED.into()
            } else {
                format!("ChatGPT sign-in failed: {}", get("error_description").unwrap_or(err))
            });
        }
        let result = finish_sign_in(app, &attempt, reg.as_ref(), get("code"), get("client_id"));
        let _ = match &result {
            Ok(true) => req.respond(page(200, "You're signed in", &format!("You can close this tab and go back to {app_name}."))),
            Ok(false) => req.respond(page(200, "Signed in, but plan usage is off", &format!("Go back to {app_name} to allow it."))),
            Err(e) => req.respond(page(400, "Sign-in didn't finish", e)),
        };
        return result.map(|_| ());
    }
}

/// Exchange the code, check the ID token and save the session.
/// Returns whether plan usage was granted.
fn finish_sign_in(
    app: &AppHandle,
    a: &Attempt,
    reg: Option<&Registration>,
    code: Option<String>,
    returned_client: Option<String>,
) -> Result<bool, String> {
    let code = code.ok_or("ChatGPT didn't send a sign-in code. Try again.")?;
    // A new registration comes back with its issued client ID. A returning
    // one may leave it out, but must never switch to another.
    let client_id = match (reg, returned_client) {
        (Some(r), Some(c)) if c != r.client_id => {
            return Err("ChatGPT answered for a different app registration. Try again.".into())
        }
        (Some(r), _) => r.client_id.clone(),
        (None, Some(c)) => c,
        (None, None) => return Err("ChatGPT didn't register this app. Try again.".into()),
    };
    let (status, body) = post_form(
        TOKEN_URL,
        &[
            ("grant_type", "authorization_code"),
            ("client_id", &client_id),
            ("code", &code),
            ("code_verifier", &a.verifier),
            ("redirect_uri", &a.redirect_uri),
            ("resource", RESOURCE),
        ],
    )?;
    if status != 200 {
        let why = error_message(&body)
            .or_else(|| error_code(&body))
            .unwrap_or_else(|| format!("HTTP {status}"));
        return Err(format!("ChatGPT didn't accept the sign-in ({why}). Try again."));
    }
    let tok: TokenResponse = serde_json::from_value(body)
        .map_err(|_| "ChatGPT sent back tokens this app can't read".to_string())?;
    let id_token = tok.id_token.ok_or("ChatGPT didn't send an ID token")?;
    let refresh_token = tok.refresh_token.ok_or("ChatGPT didn't send a refresh token")?;
    let at = now();
    let claims = check_id_token(&id_token, &client_id, Some(&a.nonce), at)?;

    if let Some(r) = reg {
        if r.sub != claims.sub {
            // A registration belongs to one account. Forget it, so the next
            // sign-in registers the account that was just picked.
            with_vault(app, |v| {
                v.registration = None;
                v.session = None;
            })?;
            return Err("That's a different ChatGPT account from last time. Click Continue with ChatGPT again to connect it.".into());
        }
    }
    let session = Session {
        id_token,
        access_token: tok.access_token,
        refresh_token,
        scope: tok.scope.unwrap_or_default(),
        expires_at: at + tok.expires_in.unwrap_or(3600),
        name: claims.name.clone(),
        email: claims.email.clone(),
        saved_at: at,
    };
    let plan = session.plan_usage();
    with_vault(app, |v| {
        v.registration = Some(Registration {
            client_id,
            sub: claims.sub,
            email: claims.email,
        });
        v.session = Some(session);
    })?;
    *lock(&MODELS) = None;
    Ok(plan)
}

// ── Tokens ──────────────────────────────────────────────────

/// Why an AI request on the ChatGPT plan failed. `message()` gives the text
/// for the UI; the prefixes let it offer the right button.
#[derive(Debug, PartialEq)]
pub enum AiError {
    SignedOut,
    UsageLimit,
    NotEligible,
    Unavailable(String),
    Cancelled,
    Other(String),
}

impl AiError {
    pub fn message(&self) -> String {
        match self {
            AiError::SignedOut => "CHATGPT_SIGNED_OUT: Your ChatGPT sign-in has ended. Sign in again to keep using your plan.".into(),
            AiError::UsageLimit => "CHATGPT_USAGE_LIMIT: You've used up your ChatGPT plan's limit for now.".into(),
            AiError::NotEligible => "CHATGPT_NOT_ELIGIBLE: This ChatGPT account can't use its plan in other apps. ChatGPT Plus and Pro plans can.".into(),
            AiError::Unavailable(m) => format!("ChatGPT isn't available right now ({m}). Try again in a minute."),
            AiError::Cancelled => CANCELLED.into(),
            AiError::Other(m) => m.clone(),
        }
    }
}

/// A usable access token, refreshed first when it has (nearly) expired.
/// `force` refreshes even a token that looks valid (after a 401).
fn access_token(app: &AppHandle, force: bool) -> Result<String, AiError> {
    let _turn = lock(&REFRESH);
    let (session, reg) = with_vault(app, |v| (v.session.clone(), v.registration.clone()))
        .map_err(AiError::Other)?;
    let (Some(s), Some(r)) = (session, reg) else {
        return Err(AiError::SignedOut);
    };
    if !force && s.expires_at > now() + 60 {
        return Ok(s.access_token);
    }
    let (status, body) = post_form(
        TOKEN_URL,
        &[
            ("grant_type", "refresh_token"),
            ("client_id", &r.client_id),
            ("refresh_token", &s.refresh_token),
            ("resource", RESOURCE),
        ],
    )
    .map_err(AiError::Unavailable)?;

    if status == 200 {
        let tok: TokenResponse = serde_json::from_value(body)
            .map_err(|_| AiError::Other("ChatGPT sent back tokens this app can't read".into()))?;
        let access = tok.access_token.clone();
        with_vault(app, |v| {
            if let Some(cur) = v.session.as_mut() {
                cur.access_token = tok.access_token;
                if let Some(rt) = tok.refresh_token {
                    cur.refresh_token = rt;
                }
                if let Some(id) = tok.id_token {
                    cur.id_token = id;
                }
                if let Some(sc) = tok.scope {
                    cur.scope = sc;
                }
                cur.expires_at = now() + tok.expires_in.unwrap_or(3600);
                cur.saved_at = now();
            }
        })
        .map_err(AiError::Other)?;
        return Ok(access);
    }
    if status >= 500 || status == 0 {
        return Err(AiError::Unavailable(format!("HTTP {status}")));
    }
    let code = error_code(&body).unwrap_or_default();
    if code == "invalid_client" {
        // The registration itself is gone (e.g. disconnected in ChatGPT settings).
        let _ = with_vault(app, |v| {
            v.registration = None;
            v.session = None;
        });
    } else if DEAD_REFRESH.contains(&code.as_str()) || status == 400 || status == 401 {
        let _ = with_vault(app, |v| v.session = None);
    } else {
        return Err(AiError::Other(format!(
            "ChatGPT couldn't renew the sign-in ({})",
            error_message(&body).unwrap_or(code)
        )));
    }
    *lock(&MODELS) = None;
    emit_status(app);
    Err(AiError::SignedOut)
}

// ── Models ──────────────────────────────────────────────────

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Model {
    pub slug: String,
    pub name: String,
}

/// Models the plan offers, in OpenAI's order. Entries without
/// `visibility: "list"` are internal and left out.
fn parse_models(body: &Value) -> Vec<Model> {
    let items = body["data"]
        .as_array()
        .or_else(|| body["models"].as_array())
        .cloned()
        .unwrap_or_default();
    items
        .iter()
        .filter(|m| m["visibility"].as_str().map_or(true, |v| v == "list"))
        .filter_map(|m| {
            let slug = m["slug"].as_str().or_else(|| m["id"].as_str())?.to_string();
            let name = m["display_name"]
                .as_str()
                .or_else(|| m["title"].as_str())
                .unwrap_or(&slug)
                .to_string();
            Some(Model { slug, name })
        })
        .collect()
}

fn models(app: &AppHandle) -> Result<Vec<Model>, AiError> {
    if let Some(m) = lock(&MODELS).clone() {
        return Ok(m);
    }
    let mut force = false;
    for _ in 0..2 {
        let token = access_token(app, force)?;
        let resp = agent()
            .get(format!("{API}/models"))
            .header("Authorization", format!("Bearer {token}"))
            .call()
            .map_err(|e| AiError::Unavailable(e.to_string()))?;
        let status = resp.status().as_u16();
        let text = resp.into_body().read_to_string().unwrap_or_default();
        if status == 401 && !force {
            force = true;
            continue;
        }
        if status != 200 {
            return Err(api_error(status, &text));
        }
        let list = parse_models(&serde_json::from_str(&text).unwrap_or(Value::Null));
        if list.is_empty() {
            return Err(AiError::Other("ChatGPT didn't offer any models for this plan".into()));
        }
        *lock(&MODELS) = Some(list.clone());
        return Ok(list);
    }
    Err(AiError::SignedOut)
}

fn pick_model(app: &AppHandle) -> Result<String, AiError> {
    let list = models(app)?;
    let chosen = with_vault(app, |v| v.model.clone()).map_err(AiError::Other)?;
    Ok(chosen
        .filter(|c| list.iter().any(|m| &m.slug == c))
        .unwrap_or_else(|| list[0].slug.clone()))
}

// ── Responses ───────────────────────────────────────────────

/// One request: system instructions plus the user's message parts
/// (`input_text` / `input_image` items).
pub struct Prompt {
    pub instructions: String,
    pub content: Vec<Value>,
    /// A JSON schema the answer must match (Structured Outputs), or `None`
    /// for free text.
    pub schema: Option<Value>,
}

fn api_error_from(err: &Value, status: u16) -> AiError {
    let code = error_code(&json!({ "error": err })).unwrap_or_default();
    let message = error_message(&json!({ "error": err }));
    match code.as_str() {
        "subscription_sharing_usage_limit_exceeded" => AiError::UsageLimit,
        "subscription_sharing_user_not_eligible" => AiError::NotEligible,
        "subscription_sharing_usage_unavailable" | "subscription_sharing_user_unavailable" => {
            AiError::Unavailable("plan usage is busy".into())
        }
        "subscription_sharing_invalid_user" => AiError::SignedOut,
        "subscription_sharing_unsupported_capability" => {
            let what = err["param"].as_str().unwrap_or("part of the request");
            AiError::Other(format!("ChatGPT can't handle {what} with this model. Try other files or another model."))
        }
        _ => match status {
            401 => AiError::SignedOut,
            429 => AiError::Unavailable("too many requests".into()),
            s if s >= 500 => AiError::Unavailable(format!("HTTP {s}")),
            _ => AiError::Other(match message {
                Some(m) => format!("ChatGPT refused the request: {m}"),
                None if !code.is_empty() => format!("ChatGPT refused the request ({code})"),
                None => format!("ChatGPT refused the request (HTTP {status})"),
            }),
        },
    }
}

/// Whether an error body says the `text.format` (Structured Outputs) part
/// of the request isn't supported.
fn unsupported_format(body: &str) -> bool {
    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let err = &v["error"];
    err["code"].as_str().is_some_and(|c| c.contains("unsupported"))
        && err["param"].as_str().is_some_and(|p| p.starts_with("text"))
}

/// Map an error response (before any stream opened) to an `AiError`.
fn api_error(status: u16, body: &str) -> AiError {
    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    if v["error"].is_object() {
        return api_error_from(&v["error"], status);
    }
    let code = error_code(&v);
    let detail = error_message(&v);
    api_error_from(&json!({ "code": code, "message": detail }), status)
}

/// The answer text of a finished response object.
fn output_text(resp: &Value) -> String {
    let mut out = String::new();
    for item in resp["output"].as_array().into_iter().flatten() {
        for part in item["content"].as_array().into_iter().flatten() {
            if part["type"] == "output_text" {
                out.push_str(part["text"].as_str().unwrap_or(""));
            }
        }
    }
    out
}

/// One server-sent event's data. `Some(answer)` once the response is done.
fn handle_event(data: &str, text: &mut String, on_delta: &mut dyn FnMut(&str)) -> Result<Option<String>, AiError> {
    let Ok(ev) = serde_json::from_str::<Value>(data) else {
        return Ok(None);
    };
    match ev["type"].as_str().unwrap_or("") {
        "response.output_text.delta" => {
            if let Some(d) = ev["delta"].as_str() {
                text.push_str(d);
                on_delta(d);
            }
            Ok(None)
        }
        "response.completed" => {
            if text.is_empty() {
                *text = output_text(&ev["response"]);
            }
            Ok(Some(text.clone()))
        }
        "response.incomplete" => {
            let why = ev["response"]["incomplete_details"]["reason"]
                .as_str()
                .unwrap_or("unknown reason");
            if text.is_empty() {
                Err(AiError::Other(format!("ChatGPT stopped before answering ({why}).")))
            } else {
                Ok(Some(format!("{text}\n\n[The answer stopped early: {why}]")))
            }
        }
        "response.failed" => Err(api_error_from(&ev["response"]["error"], 200)),
        "error" => Err(api_error_from(if ev["error"].is_object() { &ev["error"] } else { &ev }, 200)),
        _ => Ok(None),
    }
}

/// Read a `text/event-stream` body to the end of the response.
fn read_stream<R: BufRead>(reader: R, cancel: &AtomicBool, on_delta: &mut dyn FnMut(&str)) -> Result<String, AiError> {
    let mut text = String::new();
    let mut data = String::new();
    for line in reader.lines() {
        if cancel.load(Ordering::SeqCst) {
            return Err(AiError::Cancelled);
        }
        let line = line.map_err(|e| AiError::Unavailable(format!("the connection dropped: {e}")))?;
        if line.is_empty() {
            if !data.is_empty() {
                if let Some(done) = handle_event(&data, &mut text, on_delta)? {
                    return Ok(done);
                }
                data.clear();
            }
            continue;
        }
        if let Some(d) = line.strip_prefix("data:") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(d.strip_prefix(' ').unwrap_or(d));
        }
    }
    if !data.is_empty() {
        if let Some(done) = handle_event(&data, &mut text, on_delta)? {
            return Ok(done);
        }
    }
    Err(AiError::Unavailable("the connection closed before the answer finished".into()))
}

/// Run one request on the user's plan, streaming text pieces to `on_delta`.
/// Returns the whole answer.
pub fn respond(
    app: &AppHandle,
    prompt: &Prompt,
    cancel: &AtomicBool,
    mut on_delta: impl FnMut(&str),
) -> Result<String, AiError> {
    let model = pick_model(app)?;
    let mut request = json!({
        "model": model,
        "instructions": prompt.instructions,
        "input": [{ "role": "user", "content": prompt.content }],
        "stream": true,
        "store": false,
    });
    if let Some(schema) = &prompt.schema {
        request["text"] = json!({
            "format": { "type": "json_schema", "name": "answer", "schema": schema, "strict": true }
        });
    }
    let mut body = request.to_string();
    let mut force = false;
    let mut busy_retries = 0;
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err(AiError::Cancelled);
        }
        let token = access_token(app, force)?;
        let resp = agent()
            .post(format!("{API}/responses"))
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/json")
            .header("Accept", "text/event-stream")
            .send(body.as_str())
            .map_err(|e| AiError::Unavailable(e.to_string()))?;
        let status = resp.status().as_u16();
        if status == 200 {
            let reader = BufReader::new(resp.into_body().into_reader());
            return read_stream(reader, cancel, &mut on_delta);
        }
        let text = resp.into_body().read_to_string().unwrap_or_default();
        // A model that can't do Structured Outputs: ask again without the
        // schema. The instructions still ask for JSON.
        if status == 400 && request.get("text").is_some() && unsupported_format(&text) {
            request.as_object_mut().map(|o| o.remove("text"));
            body = request.to_string();
            continue;
        }
        let err = api_error(status, &text);
        match err {
            // An access token can die before its expiry time. Renew once.
            AiError::SignedOut if !force => force = true,
            AiError::Unavailable(_) if status == 503 && busy_retries < 2 => {
                busy_retries += 1;
                std::thread::sleep(Duration::from_secs(2 * busy_retries));
            }
            e => return Err(e),
        }
    }
}

// ── Commands ────────────────────────────────────────────────

#[command]
pub async fn chatgpt_status(app: AppHandle) -> Result<Status, String> {
    blocking(move || Ok(status(&app))).await
}

/// Open the browser and wait for the user to finish signing in. Starting a
/// new sign-in cancels one that's still waiting.
#[command]
pub async fn chatgpt_sign_in(app: AppHandle, consent: Option<bool>) -> Result<Status, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    if let Some(old) = lock(&SIGN_IN).replace(cancel.clone()) {
        old.store(true, Ordering::SeqCst);
    }
    emit_status(&app);
    let (a, c) = (app.clone(), cancel.clone());
    let result = blocking(move || sign_in_blocking(&a, consent.unwrap_or(false), &c)).await;
    {
        let mut cur = lock(&SIGN_IN);
        if cur.as_ref().is_some_and(|x| Arc::ptr_eq(x, &cancel)) {
            *cur = None;
        }
    }
    emit_status(&app);
    result.map(|_| status(&app))
}

#[command]
pub fn chatgpt_cancel_sign_in() {
    if let Some(c) = lock(&SIGN_IN).as_ref() {
        c.store(true, Ordering::SeqCst);
    }
}

/// Revoke the session and forget its tokens. Returns whether OpenAI
/// confirmed the revocation (the local tokens are cleared either way).
#[command]
pub async fn chatgpt_sign_out(app: AppHandle) -> Result<bool, String> {
    let a = app.clone();
    let confirmed = blocking(move || {
        let _turn = lock(&REFRESH);
        let (session, reg) = with_vault(&a, |v| (v.session.clone(), v.registration.clone()))?;
        let confirmed = match (session, reg) {
            (Some(s), Some(r)) => matches!(
                post_form(
                    REVOKE_URL,
                    &[
                        ("token", &s.refresh_token),
                        ("token_type_hint", "refresh_token"),
                        ("client_id", &r.client_id),
                    ],
                ),
                Ok((200, _))
            ),
            _ => true,
        };
        with_vault(&a, |v| v.session = None)?;
        Ok(confirmed)
    })
    .await?;
    *lock(&MODELS) = None;
    emit_status(&app);
    Ok(confirmed)
}

#[command]
pub async fn chatgpt_models(app: AppHandle) -> Result<Vec<Model>, String> {
    blocking(move || models(&app).map_err(|e| e.message())).await
}

#[command]
pub async fn chatgpt_set_model(app: AppHandle, slug: String) -> Result<(), String> {
    let a = app.clone();
    blocking(move || with_vault(&a, |v| v.model = Some(slug))).await?;
    emit_status(&app);
    Ok(())
}

#[command]
pub async fn chatgpt_ack_welcome(app: AppHandle) -> Result<(), String> {
    let a = app.clone();
    blocking(move || with_vault(&a, |v| v.welcomed = true)).await?;
    emit_status(&app);
    Ok(())
}

/// ChatGPT's usage settings, where people see their limits and can cap
/// this app.
#[command]
pub fn chatgpt_open_usage() -> Result<(), String> {
    open_in_browser(USAGE_URL)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn attempt(client: &str, register: bool) -> Attempt {
        Attempt {
            client_id: client.into(),
            register_as: register.then(|| "Files".into()),
            login_hint: None,
            host_id: "urn:uuid:00000000-0000-4000-8000-000000000000".into(),
            redirect_uri: "http://127.0.0.1:1455/auth/callback".into(),
            state: "st".into(),
            nonce: "no".into(),
            verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk".into(),
            consent: false,
        }
    }

    fn jwt(claims: Value) -> String {
        format!(
            "e30.{}.sig",
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap())
        )
    }

    #[test]
    fn pkce_matches_rfc7636_example() {
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn host_ids_are_v4_uuid_urns() {
        let id = new_host_id();
        assert!(id.starts_with("urn:uuid:"));
        let u = &id[9..];
        assert_eq!(u.len(), 36);
        assert_eq!(&u[14..15], "4");
        assert!(matches!(&u[19..20], "8" | "9" | "a" | "b"));
        assert_ne!(new_host_id(), id);
    }

    #[test]
    fn first_sign_in_registers_with_the_app_name() {
        let url = authorize_url(&attempt(DYNAMIC_CLIENT, true));
        assert!(url.starts_with("https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client&agent_name_hint=Files&"));
        for part in [
            "response_type=code",
            "redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback",
            "scope=openid%20profile%20email%20offline_access%20resource.invoke%20chatgpt.tokens.use.direct",
            "resource=https%3A%2F%2Fapi.openai.com%2Fv1",
            "code_challenge_method=S256",
            "code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
            "ext_agent_host_id=urn%3Auuid%3A",
        ] {
            assert!(url.contains(part), "missing {part} in {url}");
        }
        assert!(!url.contains("prompt=consent"));
    }

    #[test]
    fn returning_sign_in_reuses_the_client_and_omits_the_name() {
        let mut a = attempt("oaiapp_123", false);
        a.login_hint = Some("me@example.com".into());
        a.consent = true;
        let url = authorize_url(&a);
        assert!(url.contains("client_id=oaiapp_123"));
        assert!(!url.contains("agent_name_hint"));
        assert!(url.contains("login_hint=me%40example.com"));
        assert!(url.contains("prompt=consent"));
    }

    #[test]
    fn callback_is_recognised_and_decoded() {
        let p = callback_params("/auth/callback?code=a%2Fb&state=s&scope=openid+email&client_id=oaiapp_1").unwrap();
        let get = |k: &str| p.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        assert_eq!(get("code"), Some("a/b"));
        assert_eq!(get("scope"), Some("openid email"));
        assert_eq!(get("client_id"), Some("oaiapp_1"));
        assert!(callback_params("/favicon.ico").is_none());
        assert!(callback_params("/callback?code=x").is_none());
    }

    #[test]
    fn id_token_claims_are_checked() {
        let good = json!({ "iss": ISSUER, "aud": "oaiapp_1", "exp": 2000, "nonce": "n", "sub": "user-1", "email": "a@b.c", "name": "Ann" });
        let c = check_id_token(&jwt(good.clone()), "oaiapp_1", Some("n"), 1000).unwrap();
        assert_eq!((c.sub.as_str(), c.email.as_deref()), ("user-1", Some("a@b.c")));
        // Audience as a list.
        let mut many = good.clone();
        many["aud"] = json!(["x", "oaiapp_1"]);
        assert!(check_id_token(&jwt(many), "oaiapp_1", Some("n"), 1000).is_ok());
        // Refreshed tokens are checked without a nonce.
        assert!(check_id_token(&jwt(good.clone()), "oaiapp_1", None, 1000).is_ok());
        assert!(check_id_token(&jwt(good.clone()), "oaiapp_2", Some("n"), 1000).is_err());
        assert!(check_id_token(&jwt(good.clone()), "oaiapp_1", Some("other"), 1000).is_err());
        assert!(check_id_token(&jwt(good.clone()), "oaiapp_1", Some("n"), 3000).is_err());
        let mut iss = good;
        iss["iss"] = json!("https://evil.example");
        assert!(check_id_token(&jwt(iss), "oaiapp_1", Some("n"), 1000).is_err());
        assert!(check_id_token("not-a-jwt", "oaiapp_1", None, 1000).is_err());
    }

    #[test]
    fn plan_usage_needs_the_plan_scope() {
        let mut s = Session {
            id_token: String::new(),
            access_token: String::new(),
            refresh_token: String::new(),
            scope: "openid profile email offline_access".into(),
            expires_at: 0,
            name: None,
            email: None,
            saved_at: 0,
        };
        assert!(!s.plan_usage());
        s.scope.push_str(" resource.invoke chatgpt.tokens.use.direct");
        assert!(s.plan_usage());
    }

    #[test]
    fn stream_collects_deltas_until_completed() {
        let body = "event: response.created\ndata: {\"type\":\"response.created\"}\n\n\
                    data: {\"type\":\"response.output_text.delta\",\"delta\":\"Hel\"}\n\n\
                    data: {\"type\":\"response.output_text.delta\",\"delta\":\"lo\"}\n\n\
                    data: {\"type\":\"response.completed\",\"response\":{}}\n\n\
                    data: {\"type\":\"response.output_text.delta\",\"delta\":\"ignored\"}\n\n";
        let mut seen = Vec::new();
        let out = read_stream(Cursor::new(body), &AtomicBool::new(false), &mut |d| seen.push(d.to_string())).unwrap();
        assert_eq!(out, "Hello");
        assert_eq!(seen, ["Hel", "lo"]);
    }

    #[test]
    fn stream_falls_back_to_the_final_response_text() {
        let body = "data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"message\",\"content\":[{\"type\":\"output_text\",\"text\":\"Done.\"}]}]}}\n\n";
        let out = read_stream(Cursor::new(body), &AtomicBool::new(false), &mut |_| {}).unwrap();
        assert_eq!(out, "Done.");
    }

    #[test]
    fn stream_errors_are_mapped() {
        let limit = "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"subscription_sharing_usage_limit_exceeded\"}}}\n\n";
        assert_eq!(read_stream(Cursor::new(limit), &AtomicBool::new(false), &mut |_| {}), Err(AiError::UsageLimit));
        let cut = "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Hi\"}\n\n";
        assert!(matches!(read_stream(Cursor::new(cut), &AtomicBool::new(false), &mut |_| {}), Err(AiError::Unavailable(_))));
        let cancelled = AtomicBool::new(true);
        assert_eq!(read_stream(Cursor::new(cut), &cancelled, &mut |_| {}), Err(AiError::Cancelled));
        let short = "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Part\"}\n\n\
                     data: {\"type\":\"response.incomplete\",\"response\":{\"incomplete_details\":{\"reason\":\"max_output_tokens\"}}}\n\n";
        let out = read_stream(Cursor::new(short), &AtomicBool::new(false), &mut |_| {}).unwrap();
        assert!(out.starts_with("Part") && out.contains("max_output_tokens"));
    }

    #[test]
    fn http_errors_are_mapped() {
        assert_eq!(api_error(429, r#"{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}"#), AiError::UsageLimit);
        assert_eq!(api_error(403, r#"{"error":{"code":"subscription_sharing_user_not_eligible"}}"#), AiError::NotEligible);
        assert_eq!(api_error(401, r#"{"detail":"bad token"}"#), AiError::SignedOut);
        assert!(matches!(api_error(503, ""), AiError::Unavailable(_)));
        assert!(matches!(api_error(429, "{}"), AiError::Unavailable(_)));
        match api_error(400, r#"{"error":{"code":"subscription_sharing_unsupported_capability","param":"input_image"}}"#) {
            AiError::Other(m) => assert!(m.contains("input_image")),
            e => panic!("unexpected {e:?}"),
        }
        match api_error(403, r#"{"detail":"region not allowed"}"#) {
            AiError::Other(m) => assert!(m.contains("region not allowed")),
            e => panic!("unexpected {e:?}"),
        }
    }

    #[test]
    fn models_keep_listed_entries_in_order() {
        let body = json!({ "data": [
            { "slug": "gpt-a", "display_name": "GPT A", "visibility": "list" },
            { "slug": "gpt-hidden", "visibility": "hide" },
            { "id": "gpt-b" },
        ]});
        assert_eq!(
            parse_models(&body),
            vec![
                Model { slug: "gpt-a".into(), name: "GPT A".into() },
                Model { slug: "gpt-b".into(), name: "gpt-b".into() },
            ]
        );
    }

    #[test]
    fn vault_is_saved_owner_only_and_reloads() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("chatgpt-vault-{}", random_token()));
        let path = dir.join("chatgpt-session.json");
        let mut v = load_vault(&path);
        assert!(v.host_id.starts_with("urn:uuid:"));
        v.model = Some("gpt-a".into());
        save_vault(&path, &v).unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let again = load_vault(&path);
        assert_eq!((again.host_id, again.model), (v.host_id, v.model));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
