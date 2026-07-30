//! Handing paths off to other applications.

/// Opens a web URL in the user's browser.
///
/// The scheme is validated here rather than only in the frontend: the markdown
/// preview renders untrusted file content, so the trusted side must not accept
/// whatever string reaches it. Rejecting anything but http/https also stops an
/// argument like `-a` from being read as a flag by `open`.
#[tauri::command]
pub fn open_external(url: String) -> Result<(), String> {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err("Only http and https links can be opened".into());
    }

    #[cfg(target_os = "macos")]
    std::process::Command::new("open").arg(&url).spawn().map_err(|e| e.to_string())?;
    #[cfg(target_os = "linux")]
    std::process::Command::new("xdg-open").arg(&url).spawn().map_err(|e| e.to_string())?;
    #[cfg(target_os = "windows")]
    std::process::Command::new("cmd")
        .args(["/C", "start", "", &url])
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn open_file(path: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    std::process::Command::new("open").arg(&path).spawn().map_err(|e| e.to_string())?;
    #[cfg(target_os = "linux")]
    std::process::Command::new("xdg-open").arg(&path).spawn().map_err(|e| e.to_string())?;
    #[cfg(target_os = "windows")]
    std::process::Command::new("explorer").arg(&path).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn open_in_terminal(path: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    std::process::Command::new("open")
        .args(["-a", "Terminal", &path])
        .spawn()
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "linux")]
    std::process::Command::new("x-terminal-emulator")
        .args(["--working-directory", &path])
        .spawn()
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "windows")]
    std::process::Command::new("cmd")
        .args(["/C", "start", "cmd", "/K", "cd", "/D", &path])
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}


// ── Tests ──────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    /// Only the rejection path is asserted: accepting a URL spawns a browser,
    /// which a test suite must not do.
    #[test]
    fn open_external_rejects_non_web_schemes() {
        for url in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "ftp://example.com",
            "",
            // Would otherwise reach `open` as a flag rather than a URL.
            "-a/Applications/Calculator.app",
            "--args",
        ] {
            let err = open_external(url.into()).unwrap_err();
            assert!(
                err.contains("http"),
                "expected {url:?} to be refused, got: {err}"
            );
        }
    }

    #[test]
    fn open_external_rejects_a_scheme_that_merely_contains_http() {
        // Guards against a `contains`-style check replacing the prefix check.
        for url in ["ftp://http.example.com", "nothttp://example.com"] {
            assert!(open_external(url.into()).is_err(), "{url} should be refused");
        }
    }
}
