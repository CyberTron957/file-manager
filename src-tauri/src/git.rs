//! Git integration for the file manager: repository detection, porcelain
//! status used to colour-code rows, commit history and branches for the git
//! side panel.
//!
//! All commands shell out to the `git` CLI rather than linking libgit2 —
//! the CLI is guaranteed present on any machine this app targets (terminal
//! coding agents imply a dev toolchain) and it automatically respects the
//! user's config, signing setup and worktree layouts.
//!
//! Output is parsed from NUL-separated formats (`-z` / `%x1f`) so filenames
//! containing spaces, tabs or quotes survive untouched.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;

/// Cap on the patch text returned with a commit detail — large diffs stay
/// viewable in the terminal instead of stalling the IPC channel.
const PATCH_CAP: usize = 256 * 1024;

fn run_git(dir: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .map_err(|e| format!("failed to run git: {e}"))?;
    if !out.status.success() {
        let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if msg.is_empty() {
            format!("git exited with {}", out.status)
        } else {
            msg
        });
    }
    Ok(out.stdout)
}

/// `git rev-parse --show-toplevel` for the directory containing `path`.
/// Returns `None` for paths outside any work tree (or inside `.git`).
fn repo_root(path: &Path) -> Result<Option<PathBuf>, String> {
    // A file path still resolves its repo — status works on the dir.
    let dir = if path.is_dir() {
        path.to_path_buf()
    } else {
        path.parent().unwrap_or(Path::new("/")).to_path_buf()
    };
    let out = Command::new("git")
        .arg("-C")
        .arg(&dir)
        .args(["rev-parse", "--show-toplevel"])
        .output()
        .map_err(|e| format!("failed to run git: {e}"))?;
    if !out.status.success() {
        return Ok(None);
    }
    let root = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if root.is_empty() {
        return Ok(None);
    }
    Ok(Some(PathBuf::from(root)))
}

// ── Status ─────────────────────────────────────────────────

#[derive(Debug, Serialize, Clone)]
pub struct GitStatusFile {
    /// Absolute path of the changed item.
    pub path: String,
    /// Two-letter porcelain code, e.g. " M", "M ", "??", "R ", "UU".
    pub xy: String,
    /// Source path for renames/copies (absolute), when XY contains R or C.
    pub old_path: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct GitStatusInfo {
    pub root: String,
    /// Checked-out branch, or empty when HEAD is detached.
    pub branch: String,
    pub detached: bool,
    pub ahead: u32,
    pub behind: u32,
    pub files: Vec<GitStatusFile>,
}

/// Parses the `## branch...upstream [ahead N, behind M]` header emitted by
/// `status --porcelain -b`. Also handles `## No commits yet on X` and
/// `## HEAD (no branch)`.
fn parse_branch_line(rec: &[u8], info: &mut GitStatusInfo) {
    let line = String::from_utf8_lossy(&rec[3..]);
    if line.starts_with("HEAD (no branch)") {
        info.detached = true;
        return;
    }
    let line = line.strip_prefix("No commits yet on ").unwrap_or(&line);
    // Split off the upstream part: "name...upstream [ahead 1, behind 2]".
    let name_end = line.find("...").unwrap_or_else(|| {
        line.find(' ').unwrap_or(line.len())
    });
    info.branch = line[..name_end].to_string();
    if let Some(open) = line.find('[') {
        let track = &line[open..];
        for part in track.trim_matches(|c| c == '[' || c == ']').split(',') {
            let part = part.trim();
            if let Some(n) = part.strip_prefix("ahead ") {
                info.ahead = n.parse().unwrap_or(0);
            } else if let Some(n) = part.strip_prefix("behind ") {
                info.behind = n.parse().unwrap_or(0);
            }
        }
    }
}

/// Parses `git status --porcelain=v1 -z` records. With -z a rename/copy is
/// emitted as `XY <new>\0<old>\0` — the source arrives as the next record.
fn parse_status(root: &Path, out: &[u8]) -> GitStatusInfo {
    let mut info = GitStatusInfo {
        root: root.to_string_lossy().to_string(),
        branch: String::new(),
        detached: false,
        ahead: 0,
        behind: 0,
        files: Vec::new(),
    };

    let mut it = out.split(|b| *b == 0).peekable();
    while let Some(rec) = it.next() {
        if rec.is_empty() {
            continue;
        }
        if rec.starts_with(b"## ") {
            parse_branch_line(rec, &mut info);
            continue;
        }
        if rec.len() < 4 || rec[2] != b' ' {
            continue;
        }
        let x = rec[0];
        let y = rec[1];
        let path = String::from_utf8_lossy(&rec[3..]);
        let path = path.trim_end_matches('/');
        if path.is_empty() {
            continue;
        }

        let mut old_path = None;
        if x == b'R' || x == b'C' || y == b'R' || y == b'C' {
            if let Some(src) = it.next() {
                let src = String::from_utf8_lossy(src).trim_end_matches('/').to_string();
                if !src.is_empty() {
                    old_path = Some(root.join(&src).to_string_lossy().to_string());
                }
            }
        }

        info.files.push(GitStatusFile {
            path: root.join(path).to_string_lossy().to_string(),
            xy: String::from_utf8_lossy(&[x, y]).to_string(),
            old_path,
        });
    }
    info
}

/// Full working-tree status for the repository containing `path`, or `None`
/// when the path isn't inside a git work tree. One command performs the
/// root lookup so the frontend needs a single round-trip per navigation.
#[tauri::command]
pub async fn git_status(path: String) -> Result<Option<GitStatusInfo>, String> {
    crate::util::blocking(move || {
        let Some(root) = repo_root(Path::new(&path))? else {
            return Ok(None);
        };
        let out = run_git(
            &root,
            &["status", "--porcelain=v1", "-z", "-b", "--untracked-files=normal"],
        )?;
        Ok(Some(parse_status(&root, &out)))
    })
    .await
}

// ── Log ────────────────────────────────────────────────────

#[derive(Debug, Serialize)]
pub struct GitCommit {
    pub hash: String,
    pub short: String,
    pub author: String,
    pub email: String,
    /// Unix seconds — the frontend formats relative/absolute dates.
    pub time: u64,
    pub subject: String,
    /// Ref decorations, e.g. "HEAD -> main, tag: v1.0, origin/main".
    pub refs: String,
}

const LOG_FORMAT: &str = "%H%x1f%h%x1f%an%x1f%ae%x1f%at%x1f%s%x1f%D%x1e";

#[tauri::command]
pub async fn git_log(
    path: String,
    limit: u32,
    skip: u32,
) -> Result<Vec<GitCommit>, String> {
    crate::util::blocking(move || {
        let Some(root) = repo_root(Path::new(&path))? else {
            return Err("not a git repository".into());
        };
        let out = run_git(
            &root,
            &[
                "log",
                &format!("--format={LOG_FORMAT}"),
                "-n",
                &limit.min(500).to_string(),
                "--skip",
                &skip.to_string(),
            ],
        )?;
        let mut commits = Vec::new();
        for rec in out.split(|b| *b == 0x1e) {
            let rec: Vec<&[u8]> = rec.split(|b| *b == 0x1f).collect();
            if rec.len() < 7 {
                continue;
            }
            let s = |i: usize| String::from_utf8_lossy(rec[i]).trim().to_string();
            commits.push(GitCommit {
                hash: s(0),
                short: s(1),
                author: s(2),
                email: s(3),
                time: s(4).parse().unwrap_or(0),
                subject: s(5),
                refs: s(6),
            });
        }
        Ok(commits)
    })
    .await
}

// ── Commit detail ──────────────────────────────────────────

#[derive(Debug, Serialize)]
pub struct GitCommitFile {
    /// "M", "A", "D", "R100", "C75", "T"…
    pub status: String,
    /// Absolute path (new path for renames).
    pub path: String,
    pub old_path: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct GitCommitDetail {
    pub hash: String,
    pub short: String,
    pub author: String,
    pub email: String,
    pub time: u64,
    /// Full message including the subject line.
    pub body: String,
    pub files: Vec<GitCommitFile>,
    /// Unified diff, empty for merge commits without content changes.
    pub patch: String,
    pub patch_truncated: bool,
}

/// Hashes reach git as plain argv (never a shell), but validating keeps a
/// crafted call from injecting flags like `--output=/tmp/x`.
fn valid_hash(hash: &str) -> bool {
    !hash.is_empty()
        && hash.len() <= 64
        && hash.chars().all(|c| c.is_ascii_hexdigit())
}

#[tauri::command]
pub async fn git_commit_detail(
    path: String,
    hash: String,
) -> Result<GitCommitDetail, String> {
    if !valid_hash(&hash) {
        return Err("invalid commit hash".into());
    }
    crate::util::blocking(move || {
        let Some(root) = repo_root(Path::new(&path))? else {
            return Err("not a git repository".into());
        };

        // Metadata + full message. %B is last so embedded newlines are safe.
        let meta = run_git(
            &root,
            &[
                "show",
                "-s",
                "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%at%x1f%B",
                &hash,
            ],
        )?;
        let fields: Vec<&[u8]> = meta.split(|b| *b == 0x1f).collect();
        if fields.len() < 6 {
            return Err(format!("commit {hash} not found"));
        }
        let sf = |i: usize| String::from_utf8_lossy(fields[i]).trim().to_string();

        // Changed files: with -z each record is `STATUS\0path\0` and a
        // rename is `R<score>\0old\0new\0`. --root lets the initial commit
        // report every file as added instead of showing nothing.
        let files_out = run_git(
            &root,
            &[
                "diff-tree",
                "--no-commit-id",
                "--name-status",
                "-r",
                "-z",
                "-M",
                "--root",
                &hash,
            ],
        )?;
        let mut files = Vec::new();
        let mut it = files_out.split(|b| *b == 0).peekable();
        while let Some(status) = it.next() {
            if status.is_empty() {
                continue;
            }
            let status = String::from_utf8_lossy(status).to_string();
            let Some(p) = it.next() else { break };
            let first = String::from_utf8_lossy(p).to_string();
            let (path, old_path) = if status.starts_with('R') || status.starts_with('C') {
                let Some(n) = it.next() else { break };
                (
                    root.join(String::from_utf8_lossy(n).as_ref())
                        .to_string_lossy()
                        .to_string(),
                    Some(root.join(&first).to_string_lossy().to_string()),
                )
            } else {
                (root.join(&first).to_string_lossy().to_string(), None)
            };
            files.push(GitCommitFile { status, path, old_path });
        }

        // The patch: bounded so a huge diff can't stall the panel.
        let patch_out = run_git(
            &root,
            &["show", "--format=", "--patch", "--unified=3", &hash],
        )?;
        let patch_truncated = patch_out.len() > PATCH_CAP;
        let slice = if patch_truncated {
            &patch_out[..PATCH_CAP]
        } else {
            &patch_out[..]
        };
        let patch = String::from_utf8_lossy(slice).to_string();

        Ok(GitCommitDetail {
            hash: sf(0),
            short: sf(1),
            author: sf(2),
            email: sf(3),
            time: sf(4).parse().unwrap_or(0),
            body: sf(5),
            files,
            patch,
            patch_truncated,
        })
    })
    .await
}

// ── Branches ───────────────────────────────────────────────

#[derive(Debug, Serialize)]
pub struct GitBranch {
    /// Short name: "main", "origin/feature".
    pub name: String,
    pub short_hash: String,
    pub is_head: bool,
    pub upstream: String,
    pub is_remote: bool,
}

#[tauri::command]
pub async fn git_branches(path: String) -> Result<Vec<GitBranch>, String> {
    crate::util::blocking(move || {
        let Some(root) = repo_root(Path::new(&path))? else {
            return Err("not a git repository".into());
        };
        // %x1f doesn't expand in for-each-ref; '|' is illegal in refnames.
        let out = run_git(
            &root,
            &[
                "for-each-ref",
                "--format=%(refname)|%(refname:short)|%(objectname:short)|%(upstream:short)|%(HEAD)",
                "refs/heads",
                "refs/remotes",
            ],
        )?;
        let text = String::from_utf8_lossy(&out);
        let mut branches = Vec::new();
        for line in text.lines() {
            let f: Vec<&str> = line.split('|').collect();
            if f.len() < 5 {
                continue;
            }
            let is_remote = f[0].starts_with("refs/remotes/");
            // Symref stubs like origin/HEAD duplicate the default branch.
            if is_remote && f[1].ends_with("/HEAD") {
                continue;
            }
            branches.push(GitBranch {
                name: f[1].to_string(),
                short_hash: f[2].to_string(),
                is_head: f[4].trim() == "*",
                upstream: f[3].to_string(),
                is_remote,
            });
        }
        Ok(branches)
    })
    .await
}

/// `git switch <branch>`. Only local names are offered by the UI; remote
/// names would detach HEAD, which is a legitimate outcome but not one this
/// button should produce silently.
#[tauri::command]
pub async fn git_checkout(path: String, branch: String) -> Result<(), String> {
    crate::util::blocking(move || {
        let Some(root) = repo_root(Path::new(&path))? else {
            return Err("not a git repository".into());
        };
        run_git(&root, &["switch", &branch])?;
        Ok(())
    })
    .await
}

// ── Tests ──────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn git(dir: &Path, args: &[&str]) {
        let st = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .expect("git")
            .status;
        assert!(st.success(), "git {:?} failed", args);
    }

    fn init_repo() -> tempfile::TempDir {
        let dir = tempdir().unwrap();
        git(dir.path(), &["init", "-q"]);
        git(dir.path(), &["config", "user.email", "t@t"]);
        git(dir.path(), &["config", "user.name", "tester"]);
        dir
    }

    #[test]
    fn repo_root_finds_root_from_subdirectory() {
        let dir = init_repo();
        let sub = dir.path().join("a/b");
        fs::create_dir_all(&sub).unwrap();
        let root = repo_root(&sub).unwrap().unwrap();
        // Canonicalize both sides: /tmp may be a symlink on macOS.
        assert_eq!(
            fs::canonicalize(&root).unwrap(),
            fs::canonicalize(dir.path()).unwrap()
        );
    }

    #[test]
    fn repo_root_is_none_outside_git() {
        let dir = tempdir().unwrap();
        assert!(repo_root(dir.path()).unwrap().is_none());
    }

    #[test]
    fn parse_status_reads_branch_and_files() {
        let out = b"## main...origin/main [ahead 2, behind 1]\0 M src/a.rs\0M  src/b.rs\0?? new/\0R  new-name.txt\0old-name.txt\0UU clash.rs\0";
        let info = parse_status(Path::new("/repo"), out);
        assert_eq!(info.branch, "main");
        assert_eq!(info.ahead, 2);
        assert_eq!(info.behind, 1);
        assert_eq!(info.files.len(), 5);

        assert_eq!(info.files[0].path, "/repo/src/a.rs");
        assert_eq!(info.files[0].xy, " M");
        assert_eq!(info.files[2].xy, "??");
        // Collapsed untracked dir keeps no trailing slash.
        assert_eq!(info.files[2].path, "/repo/new");
        // Rename: record order is new path then source path.
        assert_eq!(info.files[3].path, "/repo/new-name.txt");
        assert_eq!(info.files[3].old_path.as_deref(), Some("/repo/old-name.txt"));
        assert_eq!(info.files[4].xy, "UU");
    }

    #[test]
    fn parse_status_handles_unborn_and_detached_heads() {
        let mut info = parse_status(Path::new("/r"), b"## No commits yet on dev\0?? f.txt\0");
        assert_eq!(info.branch, "dev");
        assert!(!info.detached);

        info = parse_status(Path::new("/r"), b"## HEAD (no branch)\0");
        assert!(info.detached);
    }

    #[test]
    fn status_reports_real_repo_changes() {
        let dir = init_repo();
        fs::write(dir.path().join("tracked.txt"), b"v1").unwrap();
        git(dir.path(), &["add", "."]);
        git(dir.path(), &["commit", "-qm", "init"]);

        fs::write(dir.path().join("tracked.txt"), b"v2").unwrap();
        fs::write(dir.path().join("untracked.txt"), b"n").unwrap();

        let out = run_git(
            dir.path(),
            &["status", "--porcelain=v1", "-z", "-b", "--untracked-files=normal"],
        )
        .unwrap();
        let info = parse_status(dir.path(), &out);
        assert!(!info.branch.is_empty());
        let paths: Vec<&str> = info.files.iter().map(|f| f.path.as_str()).collect();
        assert!(paths.iter().any(|p| p.ends_with("tracked.txt")));
        assert!(paths.iter().any(|p| p.ends_with("untracked.txt")));
    }

    #[test]
    fn valid_hash_rejects_flag_injection() {
        assert!(valid_hash("447122bf037fb9fb20ea2ae23209d7bb655e301c"));
        assert!(valid_hash("447122b"));
        assert!(!valid_hash("--output=/tmp/x"));
        assert!(!valid_hash(""));
        assert!(!valid_hash("main"));
    }
}
