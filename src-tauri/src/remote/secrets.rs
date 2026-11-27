//! Server passwords, key passphrases and secret keys, by connection id.
//!
//! Release builds keep them in the login Keychain. Debug builds keep them in
//! an owner-only file instead: every rebuild is a new unsigned binary, and
//! the Keychain would ask to "allow access" each time one reads them.

const SERVICE: &str = "com.pradhyun.files.remote";

#[cfg(not(debug_assertions))]
mod store {
    use super::SERVICE;
    use security_framework::passwords::{delete_generic_password, get_generic_password, set_generic_password};

    pub fn get(id: &str) -> Option<String> {
        get_generic_password(SERVICE, id).ok().and_then(|b| String::from_utf8(b).ok())
    }
    pub fn set(id: &str, secret: &str) -> Result<(), String> {
        set_generic_password(SERVICE, id, secret.as_bytes()).map_err(|e| format!("Keychain: {e}"))
    }
    pub fn delete(id: &str) {
        let _ = delete_generic_password(SERVICE, id);
    }
}

#[cfg(debug_assertions)]
mod store {
    use std::collections::HashMap;
    use std::os::unix::fs::OpenOptionsExt;
    use std::path::PathBuf;

    fn file() -> PathBuf {
        super::super::dirs().config.join("remote-secrets.dev.json")
    }
    fn load() -> HashMap<String, String> {
        std::fs::read(file()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }
    fn save(m: &HashMap<String, String>) -> Result<(), String> {
        use std::io::Write;
        let path = file();
        if let Some(d) = path.parent() {
            std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
        }
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&path)
            .map_err(|e| e.to_string())?;
        f.write_all(&serde_json::to_vec(m).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
    }
    pub fn get(id: &str) -> Option<String> {
        let _ = super::SERVICE;
        load().remove(id)
    }
    pub fn set(id: &str, secret: &str) -> Result<(), String> {
        let mut m = load();
        m.insert(id.to_string(), secret.to_string());
        save(&m)
    }
    pub fn delete(id: &str) {
        let mut m = load();
        if m.remove(id).is_some() {
            let _ = save(&m);
        }
    }
}

pub fn get(id: &str) -> Option<String> {
    store::get(id).filter(|s| !s.is_empty())
}

pub fn set(id: &str, secret: &str) -> Result<(), String> {
    store::set(id, secret)
}

pub fn delete(id: &str) {
    store::delete(id)
}
