//! AI assistant backed by whatever terminal coding agent the user already
//! has installed — `claude`, `codex`, or `gemini` in non-interactive mode.
//! No API keys, no cloud SDK: we shell out to the user's authenticated CLI
//! in the file's directory so the agent can read the file itself.
//!
//! `ai_ask` returns the agent's stdout. `ai_agents` reports which CLIs are
//! present so the UI can grey out missing ones.

use crate::util::blocking;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tauri::command;

const AI_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Serialize, Clone, Debug)]
pub struct AgentInfo {
    pub id: String,
    pub name: String,
    pub installed: bool,
}

/// (binary, display name, args builder) for each supported agent.
/// `full_prompt` already embeds the file names; the agent reads the files
/// from its working directory.
fn agent_spec(id: &str) -> Option<(&'static str, &'static str, fn(&str) -> Vec<String>)> {
    Some(match id {
        "claude" => ("claude", "Claude Code", |p| {
            vec!["-p".into(), p.into(), "--output-format".into(), "text".into()]
        }),
        "codex" => ("codex", "Codex", |p| vec!["exec".into(), p.into()]),
        "gemini" => ("gemini", "Gemini CLI", |p| vec!["-p".into(), p.into()]),
        _ => return None,
    })
}

fn find_bin(name: &str) -> Option<PathBuf> {
    for dir in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
        let p = Path::new(dir).join(name);
        if p.exists() {
            return Some(p);
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let p = dir.join(name);
            if p.exists() {
                return Some(p);
            }
        }
    }
    // npm/bun global bins
    if let Some(home) = std::env::var_os("HOME") {
        for sub in [".npm-global/bin", ".bun/bin", ".local/bin"] {
            let p = Path::new(&home).join(sub).join(name);
            if p.exists() {
                return Some(p);
            }
        }
    }
    None
}

#[command]
pub async fn ai_agents() -> Result<Vec<AgentInfo>, String> {
    Ok(["claude", "codex", "gemini"]
        .iter()
        .filter_map(|id| {
            agent_spec(id).map(|(bin, name, _)| AgentInfo {
                id: id.to_string(),
                name: name.to_string(),
                installed: find_bin(bin).is_some(),
            })
        })
        .collect())
}

fn build_prompt(paths: &[String], prompt: &str, cwd: &Path) -> String {
    let names: Vec<String> = paths
        .iter()
        .map(|p| {
            Path::new(p)
                .strip_prefix(cwd)
                .map(|r| r.display().to_string())
                .unwrap_or_else(|_| p.clone())
        })
        .collect();
    format!(
        "Working directory contains these selected files: {}.\n\n{prompt}",
        names.join(", ")
    )
}

fn ask(paths: Vec<String>, prompt: String, agent: String) -> Result<String, String> {
    let Some((bin, name, args_fn)) = agent_spec(&agent) else {
        return Err(format!("unknown agent \"{agent}\""));
    };
    let bin = find_bin(bin).ok_or_else(|| format!("{name} is not installed"))?;
    let cwd = paths
        .first()
        .and_then(|p| Path::new(p).parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("/"));
    let full = build_prompt(&paths, &prompt, &cwd);

    let mut child = Command::new(&bin)
        .args(args_fn(&full))
        .current_dir(&cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("TERM", "dumb")
        .spawn()
        .map_err(|e| format!("could not launch {name}: {e}"))?;

    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                let out = child.wait_with_output().map_err(|e| e.to_string())?;
                if out.status.success() {
                    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    return if text.is_empty() {
                        Err(format!("{name} returned no output"))
                    } else {
                        Ok(text)
                    };
                }
                let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                return Err(if err.is_empty() {
                    format!("{name} exited with {}", out.status)
                } else {
                    err
                });
            }
            Ok(None) if start.elapsed() < AI_TIMEOUT => {
                std::thread::sleep(Duration::from_millis(200));
            }
            Ok(None) => {
                let _ = child.kill();
                return Err(format!("{name} timed out after {}s", AI_TIMEOUT.as_secs()));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
}

/// Ask an agent about the selected file(s). The agent runs in the file's
/// directory with the file names embedded in the prompt.
#[command]
pub async fn ai_ask(paths: Vec<String>, prompt: String, agent: String) -> Result<String, String> {
    if paths.is_empty() || prompt.trim().is_empty() {
        return Err("select files and enter a prompt".into());
    }
    blocking(move || ask(paths, prompt, agent)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_specs_known() {
        assert!(agent_spec("claude").is_some());
        assert!(agent_spec("codex").is_some());
        assert!(agent_spec("gemini").is_some());
        assert!(agent_spec("zsh").is_none());
    }

    #[test]
    fn prompt_includes_file_names() {
        let p = build_prompt(
            &["/tmp/a.pdf".to_string(), "/tmp/b.png".to_string()],
            "summarize",
            Path::new("/tmp"),
        );
        assert!(p.contains("a.pdf") && p.contains("b.png") && p.contains("summarize"));
    }
}
