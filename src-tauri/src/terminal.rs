//! Launching terminal emulators — and the agent CLIs that run inside them —
//! at a directory. Agents like `claude`/`codex`/`gemini` are interactive
//! TUIs, so "open agent here" means: open a terminal window whose working
//! directory is the target folder and have it run the command.
//!
//! Each terminal takes its cwd/command differently, so launching goes through
//! a per-terminal recipe rather than a single `open -a`.

use serde::Serialize;
use std::path::Path;
use std::process::Command;

#[derive(Debug, Serialize, Clone)]
pub struct TerminalInfo {
    /// Stable id used by `launch_in_terminal` and persisted preferences.
    pub id: String,
    pub name: String,
    /// False for terminals that accept a directory but not a command to run
    /// (Warp's URL scheme only takes a path), so agent profiles can exclude it.
    pub supports_command: bool,
}

struct KnownTerminal {
    id: &'static str,
    name: &'static str,
    bundle: &'static str,
    supports_command: bool,
}

/// Order is the fallback chain used when the frontend passes "auto": the
/// first installed terminal that can run a command wins. Warp is listed but
/// skipped for command launches since its URL scheme can't carry one.
const KNOWN: &[KnownTerminal] = &[
    // Terminal.app ships with macOS — no bundle check needed, always offered.
    KnownTerminal { id: "terminal", name: "Terminal", bundle: "", supports_command: true },
    KnownTerminal { id: "iterm", name: "iTerm2", bundle: "iTerm.app", supports_command: true },
    KnownTerminal { id: "ghostty", name: "Ghostty", bundle: "Ghostty.app", supports_command: true },
    KnownTerminal { id: "wezterm", name: "WezTerm", bundle: "WezTerm.app", supports_command: true },
    KnownTerminal { id: "kitty", name: "kitty", bundle: "kitty.app", supports_command: true },
    KnownTerminal { id: "alacritty", name: "Alacritty", bundle: "Alacritty.app", supports_command: true },
    KnownTerminal { id: "warp", name: "Warp", bundle: "Warp.app", supports_command: false },
];

#[cfg(target_os = "macos")]
fn bundle_installed(bundle: &str) -> bool {
    if bundle.is_empty() {
        return true; // Terminal.app — always present.
    }
    let home = std::env::var("HOME").unwrap_or_default();
    Path::new(&format!("/Applications/{bundle}")).exists()
        || Path::new(&format!("{home}/Applications/{bundle}")).exists()
}

/// Single-quote a string for POSIX shells: `'` becomes `'\''`.
fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Escape for embedding inside a double-quoted AppleScript string.
fn as_escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

fn run_osascript(script: &str) -> Result<(), String> {
    let out = Command::new("osascript")
        .arg("-e")
        .arg(script)
        .output()
        .map_err(|e| format!("failed to run osascript: {e}"))?;
    if !out.status.success() {
        let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if msg.is_empty() {
            "osascript failed".into()
        } else {
            msg
        });
    }
    Ok(())
}

fn open_args(app: &str, args: &[String]) -> Result<(), String> {
    let mut cmd = Command::new("open");
    cmd.arg("-na").arg(app);
    if !args.is_empty() {
        cmd.arg("--args").args(args);
    }
    let out = cmd.output().map_err(|e| format!("failed to run open: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(())
}

/// Percent-encode a path for Warp's `warp://action/new_tab?path=` URL.
fn url_encode_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for b in path.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[cfg(target_os = "macos")]
fn launch_macos(dir: &str, command: Option<&str>, terminal: &str) -> Result<(), String> {
    // The shell line the terminal runs when a command is requested.
    let script = command.map(|c| format!("cd {} && {c}", sh_quote(dir)));

    match terminal {
        "terminal" => {
            if let Some(script) = script {
                run_osascript(&format!(
                    "tell application \"Terminal\"\nactivate\ndo script \"{}\"\nend tell",
                    as_escape(&script)
                ))
            } else {
                open_args("Terminal", &[dir.to_string()])
            }
        }
        "iterm" => {
            if let Some(script) = script {
                run_osascript(&format!(
                    "tell application \"iTerm\"\nactivate\ncreate window with default profile command \"{}\"\nend tell",
                    as_escape(&script)
                ))
            } else {
                open_args("iTerm", &[dir.to_string()])
            }
        }
        "ghostty" => {
            let mut args = vec![format!("--working-directory={dir}")];
            if let Some(script) = script {
                // `-e` takes the remaining argv as the program to run.
                args.extend(["-e".into(), "sh".into(), "-lc".into(), script]);
            }
            open_args("Ghostty", &args)
        }
        "alacritty" => {
            let mut args = vec!["--working-directory".into(), dir.to_string()];
            if let Some(script) = script {
                args.extend(["-e".into(), "sh".into(), "-lc".into(), script]);
            }
            open_args("Alacritty", &args)
        }
        "wezterm" => {
            let mut args = vec!["start".into(), "--cwd".into(), dir.to_string()];
            if let Some(script) = script {
                args.extend(["--".into(), "sh".into(), "-lc".into(), script]);
            }
            open_args("WezTerm", &args)
        }
        "kitty" => {
            let mut args = vec![format!("--directory={dir}")];
            if let Some(script) = script {
                // kitty takes the program as positional argv, no -e flag.
                args.extend(["sh".into(), "-lc".into(), script]);
            }
            open_args("kitty", &args)
        }
        "warp" => {
            if script.is_some() {
                return Err("Warp cannot run a startup command".into());
            }
            open_args(
                "Warp",
                &[format!("warp://action/new_tab?path={}", url_encode_path(dir))],
            )
            .or_else(|_| {
                Command::new("open")
                    .arg(format!("warp://action/new_tab?path={}", url_encode_path(dir)))
                    .spawn()
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            })
        }
        other => Err(format!("unknown terminal: {other}")),
    }
}

/// Picks the first installed terminal that can run `command`. Plain opens
/// can use any installed terminal, including Warp.
fn resolve_terminal(command: Option<&str>, requested: &str) -> String {
    #[cfg(target_os = "macos")]
    {
        if requested != "auto" {
            // A command request against a terminal that can't run one falls
            // back to auto rather than silently dropping the command.
            let known = KNOWN.iter().find(|t| t.id == requested);
            if let Some(t) = known {
                if command.is_none() || t.supports_command {
                    return requested.to_string();
                }
            } else {
                return requested.to_string(); // pass through for the error message
            }
        }
        for t in KNOWN {
            if bundle_installed(t.bundle) && (command.is_none() || t.supports_command) {
                return t.id.to_string();
            }
        }
        return "terminal".to_string();
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = command;
        requested.to_string()
    }
}

/// Terminals installed on this machine, in preference order.
#[tauri::command]
pub async fn list_terminals() -> Result<Vec<TerminalInfo>, String> {
    crate::util::blocking(|| {
        let mut out = Vec::new();
        #[cfg(target_os = "macos")]
        for t in KNOWN {
            if bundle_installed(t.bundle) {
                out.push(TerminalInfo {
                    id: t.id.to_string(),
                    name: t.name.to_string(),
                    supports_command: t.supports_command,
                });
            }
        }
        #[cfg(not(target_os = "macos"))]
        out.push(TerminalInfo {
            id: "xterm".into(),
            name: "System Terminal".into(),
            supports_command: true,
        });
        Ok(out)
    })
    .await
}

/// Opens a terminal window at `dir`, optionally running `command` (a shell
/// line such as `claude` or `codex --model o3`). `terminal` is one of the
/// ids from `list_terminals`, or "auto" to pick the first capable install.
#[tauri::command]
pub async fn launch_in_terminal(
    dir: String,
    command: Option<String>,
    terminal: String,
) -> Result<(), String> {
    crate::util::blocking(move || {
        let resolved = resolve_terminal(command.as_deref(), &terminal);
        #[cfg(target_os = "macos")]
        return launch_macos(&dir, command.as_deref(), &resolved);
        #[cfg(not(target_os = "macos"))]
        {
            let mut cmd = Command::new("x-terminal-emulator");
            cmd.arg(format!("--working-directory={dir}"));
            if let Some(c) = command {
                cmd.args(["-e", "sh", "-lc"]).arg(format!("cd {} && {c}", sh_quote(&dir)));
            }
            cmd.spawn().map(|_| ()).map_err(|e| e.to_string())
        }
    })
    .await
}

/// Which of `names` resolve to executables on PATH. Used to grey out agent
/// profiles whose CLI isn't installed.
#[tauri::command]
pub async fn check_commands(names: Vec<String>) -> Result<Vec<String>, String> {
    crate::util::blocking(move || {
        if names.is_empty() {
            return Ok(Vec::new());
        }
        let out = Command::new("sh")
            .arg("-c")
            .arg("for c do command -v \"$c\" >/dev/null 2>&1 && printf '%s\\n' \"$c\"; done")
            .arg("sh")
            .args(&names)
            .output()
            .map_err(|e| e.to_string())?;
        Ok(String::from_utf8_lossy(&out.stdout)
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect())
    })
    .await
}

// ── Tests ──────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sh_quote_wraps_and_escapes() {
        assert_eq!(sh_quote("/tmp/a b"), "'/tmp/a b'");
        assert_eq!(sh_quote("it's"), "'it'\\''s'");
        assert_eq!(sh_quote("/"), "'/'");
    }

    #[test]
    fn as_escape_quotes_and_backslashes() {
        assert_eq!(as_escape("say \"hi\""), "say \\\"hi\\\"");
        assert_eq!(as_escape("a\\b"), "a\\\\b");
    }

    #[test]
    fn url_encode_path_keeps_slashes_and_escapes_spaces() {
        assert_eq!(url_encode_path("/Users/me/my dir"), "/Users/me/my%20dir");
        assert_eq!(url_encode_path("/a/b-c_d.txt"), "/a/b-c_d.txt");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn resolve_terminal_auto_never_picks_warp_for_commands() {
        // Whatever is installed, a command launch must land on a terminal
        // that can actually run it.
        let r = resolve_terminal(Some("claude"), "auto");
        let t = KNOWN.iter().find(|t| t.id == r).expect("known id");
        assert!(t.supports_command);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn resolve_terminal_falls_back_when_terminal_cant_run_commands() {
        let r = resolve_terminal(Some("claude"), "warp");
        assert_ne!(r, "warp");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn terminal_app_is_always_listed() {
        // bundle_installed("") is the unconditional-Terminal.app sentinel.
        assert!(bundle_installed(""));
    }
}
