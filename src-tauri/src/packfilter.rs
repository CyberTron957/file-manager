//! What to leave out when packing folders into an archive — the clutter a
//! teacher or a classmate doesn't want in a submission: Mac junk files,
//! Git history, downloaded packages, build output, editor settings, files
//! with passwords in them, and anything the project's .gitignore lists.
//!
//! `walk` lists what goes in (and tallies what stays out) once, so the
//! dialog's preview and the archive writers can never disagree.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

/// Group ids, in the order the dialog shows them.
pub const GROUPS: &[&str] = &["clutter", "git", "deps", "build", "editor", "secrets", "ignored"];

// ── .gitignore ──────────────────────────────────────────────

struct Rule {
    re: regex::Regex,
    negate: bool,
    dir_only: bool,
}

/// One .gitignore file: its folder and its rules, in file order.
struct IgnoreFile {
    base: PathBuf,
    rules: Vec<Rule>,
}

/// A gitignore glob as an anchored regex body ("**", "*", "?", "[…]").
fn glob_body(pat: &str) -> String {
    let c: Vec<char> = pat.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < c.len() {
        match c[i] {
            '*' if c.get(i + 1) == Some(&'*') => {
                let at_start = i == 0;
                let after_slash = i > 0 && c[i - 1] == '/';
                let then_slash = c.get(i + 2) == Some(&'/');
                let at_end = i + 2 == c.len();
                if (at_start || after_slash) && then_slash {
                    out.push_str("(?:.*/)?");
                    i += 3;
                } else if after_slash && at_end {
                    out.push_str(".*");
                    i += 2;
                } else {
                    out.push_str("[^/]*");
                    i += 2;
                }
                continue;
            }
            '*' => out.push_str("[^/]*"),
            '?' => out.push_str("[^/]"),
            '[' => {
                if let Some(end) = (i + 1..c.len()).find(|&j| c[j] == ']' && j > i + 1) {
                    out.push('[');
                    let mut j = i + 1;
                    if c[j] == '!' || c[j] == '^' {
                        out.push('^');
                        j += 1;
                    }
                    for &ch in &c[j..end] {
                        if ch == '\\' || ch == '[' || ch == '&' || ch == '~' {
                            out.push('\\');
                        }
                        out.push(ch);
                    }
                    out.push(']');
                    i = end + 1;
                    continue;
                }
                out.push_str("\\[");
            }
            '\\' if i + 1 < c.len() => {
                out.push_str(&regex::escape(&c[i + 1].to_string()));
                i += 2;
                continue;
            }
            ch => out.push_str(&regex::escape(&ch.to_string())),
        }
        i += 1;
    }
    out
}

fn parse_rules(text: &str) -> Vec<Rule> {
    let mut rules = Vec::new();
    for raw in text.lines() {
        let mut line = raw.trim_end_matches('\r');
        // Trailing spaces don't count unless escaped.
        if !line.ends_with("\\ ") {
            line = line.trim_end_matches(' ');
        }
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let (negate, mut pat) = match line.strip_prefix('!') {
            Some(rest) => (true, rest),
            None => (false, line),
        };
        let dir_only = pat.ends_with('/');
        pat = pat.trim_end_matches('/');
        if pat.is_empty() {
            continue;
        }
        // A slash anywhere but the end pins the pattern to the .gitignore's folder.
        let anchored = pat.contains('/');
        let pat = pat.trim_start_matches('/');
        let body = glob_body(pat);
        let re = if anchored { format!("^{body}$") } else { format!("^(?:.*/)?{body}$") };
        if let Ok(re) = regex::Regex::new(&re) {
            rules.push(Rule { re, negate, dir_only });
        }
    }
    rules
}

fn load_ignore(dir: &Path) -> Option<IgnoreFile> {
    let text = fs::read_to_string(dir.join(".gitignore")).ok()?;
    let rules = parse_rules(&text);
    (!rules.is_empty()).then(|| IgnoreFile { base: dir.to_path_buf(), rules })
}

/// Git's answer: the deepest .gitignore with a matching rule decides, and
/// within a file the last matching rule wins.
fn ignored(path: &Path, is_dir: bool, stack: &[IgnoreFile]) -> bool {
    for f in stack.iter().rev() {
        let Ok(rel) = path.strip_prefix(&f.base) else { continue };
        let rel = rel.to_string_lossy().replace('\\', "/");
        for r in f.rules.iter().rev() {
            if r.dir_only && !is_dir {
                continue;
            }
            if r.re.is_match(&rel) {
                return !r.negate;
            }
        }
    }
    false
}

/// .gitignore files above `dir` that still apply to it: those between the
/// enclosing Git repository's top folder and `dir`. Outside a repository a
/// parent's .gitignore means nothing, so none are used.
fn ancestor_ignores(dir: &Path) -> Vec<IgnoreFile> {
    let mut chain: Vec<&Path> = Vec::new();
    let mut cur = Some(dir);
    while let Some(d) = cur {
        chain.push(d);
        if d.join(".git").exists() {
            return chain.into_iter().rev().filter_map(load_ignore).collect();
        }
        cur = d.parent();
    }
    Vec::new()
}

// ── Built-in groups ─────────────────────────────────────────

/// Files that say "this folder is a software project", which makes a
/// build/dist/out folder beside them build output rather than someone's
/// own folder that happens to be called that.
const PROJECT_MARKERS: &[&str] = &[
    "package.json", "pyproject.toml", "setup.py", "setup.cfg", "CMakeLists.txt", "build.gradle",
    "build.gradle.kts", "settings.gradle", "pom.xml", "Cargo.toml", "Makefile", "makefile", "go.mod", ".idea",
];

fn has_any(dir: &Path, names: &[&str]) -> bool {
    names.iter().any(|n| dir.join(n).exists())
}

fn has_dotnet_project(dir: &Path) -> bool {
    fs::read_dir(dir).map(|rd| rd.flatten().any(|e| {
        let n = e.file_name().to_string_lossy().to_lowercase();
        n.ends_with(".csproj") || n.ends_with(".sln") || n.ends_with(".fsproj") || n.ends_with(".vbproj")
    })).unwrap_or(false)
}

/// Which built-in group, if any, an item belongs to. `parent` is the
/// folder it sits in.
pub fn builtin_group(name: &str, is_dir: bool, parent: &Path) -> Option<&'static str> {
    match name {
        ".DS_Store" | ".AppleDouble" | ".LSOverride" | "__MACOSX" | ".Spotlight-V100" | ".Trashes" | ".fseventsd"
        | ".TemporaryItems" | ".DocumentRevisions-V100" | "Thumbs.db" | "ehthumbs.db" | "desktop.ini" | "Icon\r" => {
            return Some("clutter")
        }
        ".git" | ".svn" | ".hg" | ".bzr" => return Some("git"),
        _ => {}
    }
    // AppleDouble "._x" files, Office "~$x.docx" and LibreOffice ".~lock.x#" lock files.
    if name.starts_with("._") || name.starts_with("~$") || (name.starts_with(".~lock.") && name.ends_with('#')) {
        return Some("clutter");
    }
    let lower = name.to_lowercase();
    let ext = lower.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
    if is_dir {
        let here = parent.join(name);
        if matches!(name, "node_modules" | "bower_components" | "jspm_packages" | ".pnpm-store" | "Pods" | ".gradle" | ".venv")
            || here.join("pyvenv.cfg").exists()
        {
            return Some("deps");
        }
        if matches!(
            name,
            "__pycache__" | ".pytest_cache" | ".mypy_cache" | ".ruff_cache" | ".tox" | ".ipynb_checkpoints" | ".next"
                | ".nuxt" | ".svelte-kit" | ".parcel-cache" | ".turbo" | ".angular" | "DerivedData" | ".dart_tool" | ".eggs"
        ) || name.starts_with("cmake-build-")
            || lower.ends_with(".egg-info")
            || lower.ends_with(".dsym")
        {
            return Some("build");
        }
        if name == "target" && has_any(parent, &["Cargo.toml", "pom.xml", "build.sbt"]) {
            return Some("build");
        }
        if matches!(name, "build" | "dist" | "out" | ".cache") && has_any(parent, PROJECT_MARKERS) {
            return Some("build");
        }
        if matches!(name, "bin" | "obj") && has_dotnet_project(parent) {
            return Some("build");
        }
        if matches!(name, ".idea" | ".vscode" | ".history" | "xcuserdata" | ".settings") {
            return Some("editor");
        }
        return None;
    }
    if matches!(ext, "pyc" | "pyo" | "class" | "o") {
        return Some("build");
    }
    if matches!(ext, "swp" | "swo") || (name.ends_with('~') && name.len() > 1) || matches!(name, ".project" | ".classpath") {
        return Some("editor");
    }
    let env_file = name == ".env"
        || name.strip_prefix(".env.").is_some_and(|s| !matches!(s, "example" | "sample" | "template" | "dist" | "defaults"));
    if env_file
        || matches!(ext, "pem" | "p12" | "pfx")
        || matches!(name, "id_rsa" | "id_dsa" | "id_ecdsa" | "id_ed25519" | "credentials.json" | ".netrc")
    {
        return Some("secrets");
    }
    None
}

// ── Walk ────────────────────────────────────────────────────

pub enum Kind {
    File(u64),
    Dir,
    Link,
}

/// One item that goes into the archive. `rel` is its path inside it.
pub struct Entry {
    pub abs: PathBuf,
    pub rel: String,
    pub kind: Kind,
}

#[derive(serde::Serialize, Clone, Default)]
pub struct GroupStat {
    pub id: String,
    /// Files in this group (inside a left-out folder, every file counts).
    pub count: usize,
    pub bytes: u64,
    /// Up to three of the matched items, as paths inside the archive.
    pub examples: Vec<String>,
    /// True when these are being left out.
    pub skipped: bool,
}

pub struct Walk {
    pub entries: Vec<Entry>,
    pub groups: Vec<GroupStat>,
}

/// Files and bytes under `path` (a left-out folder), without following links.
fn tally(path: &Path, budget: &mut usize) -> (usize, u64) {
    let Ok(meta) = fs::symlink_metadata(path) else { return (0, 0) };
    if !meta.is_dir() {
        return (1, if meta.is_file() { meta.len() } else { 0 });
    }
    let (mut n, mut b) = (0, 0);
    if let Ok(rd) = fs::read_dir(path) {
        for e in rd.flatten() {
            if *budget == 0 {
                break;
            }
            *budget -= 1;
            let (cn, cb) = tally(&e.path(), budget);
            n += cn;
            b += cb;
        }
    }
    (n, b)
}

struct Walker<'a> {
    skip: &'a HashSet<String>,
    entries: Vec<Entry>,
    stats: HashMap<&'static str, GroupStat>,
    stack: Vec<IgnoreFile>,
    budget: usize,
}

impl Walker<'_> {
    fn stat(&mut self, id: &'static str) -> &mut GroupStat {
        self.stats.entry(id).or_insert_with(|| GroupStat { id: id.to_string(), ..Default::default() })
    }

    fn dir(&mut self, dir: &Path, rel: &str, inherited: Option<&'static str>) -> Result<(), String> {
        let pushed = match load_ignore(dir) {
            Some(f) => {
                self.stack.push(f);
                true
            }
            None => false,
        };
        let mut kids: Vec<_> = fs::read_dir(dir)
            .map_err(|e| format!("{}: {e}", dir.display()))?
            .flatten()
            .collect();
        kids.sort_by_key(|e| e.file_name());
        let mut res = Ok(());
        for kid in kids {
            let name = kid.file_name().to_string_lossy().to_string();
            let abs = kid.path();
            let Ok(meta) = fs::symlink_metadata(&abs) else { continue };
            let is_dir = meta.is_dir();
            let child_rel = format!("{rel}/{name}");
            let group = builtin_group(&name, is_dir, dir)
                .or_else(|| ignored(&abs, is_dir, &self.stack).then_some("ignored"));
            if let Some(g) = group {
                let skipped = self.skip.contains(g);
                let mut budget = self.budget;
                let (n, b) = if skipped { tally(&abs, &mut budget) } else { (0, 0) };
                self.budget = budget;
                let st = self.stat(g);
                // Inside a kept folder of the same group (a .pyc in a kept
                // __pycache__), the folder is already the example.
                if st.examples.len() < 3 && inherited != Some(g) {
                    st.examples.push(child_rel.clone());
                }
                if skipped {
                    st.count += n;
                    st.bytes += b;
                    continue;
                }
            }
            let owner = group.or(inherited);
            if meta.file_type().is_symlink() {
                self.entries.push(Entry { abs, rel: child_rel, kind: Kind::Link });
            } else if is_dir {
                self.entries.push(Entry { abs: abs.clone(), rel: child_rel.clone(), kind: Kind::Dir });
                if let Err(e) = self.dir(&abs, &child_rel, owner) {
                    res = Err(e);
                    break;
                }
            } else {
                let size = meta.len();
                if let Some(g) = owner {
                    let st = self.stat(g);
                    st.count += 1;
                    st.bytes += size;
                }
                self.entries.push(Entry { abs, rel: child_rel, kind: Kind::File(size) });
            }
        }
        if pushed {
            self.stack.pop();
        }
        res
    }
}

/// Everything under `paths` that goes into the archive, leaving out the
/// groups in `skip`. Each selected item keeps its own name at the archive
/// root, and is never itself left out — only things inside folders are.
pub fn walk(paths: &[String], skip: &HashSet<String>) -> Result<Walk, String> {
    let mut w = Walker { skip, entries: Vec::new(), stats: HashMap::new(), stack: Vec::new(), budget: 2_000_000 };
    for p in paths {
        let abs = PathBuf::from(p);
        let name = abs
            .file_name()
            .ok_or_else(|| format!("Invalid source path: {p}"))?
            .to_string_lossy()
            .to_string();
        let meta = fs::symlink_metadata(&abs).map_err(|e| format!("{p}: {e}"))?;
        if meta.file_type().is_symlink() {
            w.entries.push(Entry { abs, rel: name, kind: Kind::Link });
        } else if meta.is_dir() {
            w.stack = abs.parent().map(ancestor_ignores).unwrap_or_default();
            w.entries.push(Entry { abs: abs.clone(), rel: name.clone(), kind: Kind::Dir });
            w.dir(&abs, &name, None)?;
        } else {
            w.entries.push(Entry { abs, rel: name, kind: Kind::File(meta.len()) });
        }
    }
    let groups = GROUPS
        .iter()
        .filter_map(|g| {
            w.stats.remove(g).map(|mut s| {
                s.skipped = skip.contains(*g);
                s
            })
        })
        .collect();
    Ok(Walk { entries: w.entries, groups })
}

// ── Plan (what the dialog shows) ────────────────────────────

/// A name Windows can't extract: reserved characters, a trailing dot or
/// space, or a reserved device name like CON or LPT1.
pub fn windows_unsafe(rel: &str) -> bool {
    rel.split('/').any(|part| {
        if part.chars().any(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*' | '\\') || (c as u32) < 32) {
            return true;
        }
        if part.ends_with('.') || part.ends_with(' ') {
            return true;
        }
        let stem = part.split('.').next().unwrap_or("").to_ascii_uppercase();
        matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
            || (stem.len() == 4
                && (stem.starts_with("COM") || stem.starts_with("LPT"))
                && stem.as_bytes()[3].is_ascii_digit()
                && stem.as_bytes()[3] != b'0')
    })
}

pub const MAX_LISTED: usize = 2000;

#[derive(serde::Serialize)]
pub struct PackPlan {
    /// (path inside the archive, size) of the first `MAX_LISTED` files going in.
    pub files: Vec<(String, u64)>,
    pub file_count: usize,
    /// Bytes going in, before compression.
    pub total: u64,
    /// Every group found, left out or not.
    pub groups: Vec<GroupStat>,
    /// The largest files going in, biggest first.
    pub biggest: Vec<(String, u64)>,
    /// Up to ten paths Windows can't extract.
    pub bad_names: Vec<String>,
}

pub fn plan(paths: &[String], skip: &HashSet<String>) -> Result<PackPlan, String> {
    let w = walk(paths, skip)?;
    let mut files: Vec<(String, u64)> = Vec::new();
    let mut all: Vec<(&str, u64)> = Vec::new();
    let mut bad = Vec::new();
    for e in &w.entries {
        if bad.len() < 10 && windows_unsafe(&e.rel) {
            bad.push(e.rel.clone());
        }
        if let Kind::File(size) = e.kind {
            if files.len() < MAX_LISTED {
                files.push((e.rel.clone(), size));
            }
            all.push((&e.rel, size));
        }
    }
    let total = all.iter().map(|(_, s)| s).sum();
    let file_count = all.len();
    all.sort_by(|a, b| b.1.cmp(&a.1));
    let biggest = all.iter().take(5).map(|(p, s)| (p.to_string(), *s)).collect();
    Ok(PackPlan { files, file_count, total, groups: w.groups, biggest, bad_names: bad })
}

#[tauri::command]
pub async fn pack_plan(paths: Vec<String>, skip: Vec<String>) -> Result<PackPlan, String> {
    crate::util::blocking(move || plan(&paths, &skip.into_iter().collect())).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules(t: &str) -> Vec<IgnoreFile> {
        vec![IgnoreFile { base: PathBuf::from("/p"), rules: parse_rules(t) }]
    }
    fn ig(stack: &[IgnoreFile], rel: &str, dir: bool) -> bool {
        ignored(&Path::new("/p").join(rel), dir, stack)
    }

    #[test]
    fn gitignore_patterns() {
        let s = rules("# comment\n*.log\n!keep.log\nbuild/\n/dist\ndocs/**/*.pdf\n**/tmp\nsecret?.txt\n[Bb]in\n");
        assert!(ig(&s, "a.log", false));
        assert!(ig(&s, "deep/er/a.log", false));
        assert!(!ig(&s, "keep.log", false), "negated");
        assert!(ig(&s, "build", true));
        assert!(ig(&s, "src/build", true));
        assert!(!ig(&s, "build", false), "dir-only rule skips files");
        assert!(ig(&s, "dist", true));
        assert!(!ig(&s, "src/dist", true), "leading slash anchors");
        assert!(ig(&s, "docs/a.pdf", false));
        assert!(ig(&s, "docs/x/y/a.pdf", false));
        assert!(!ig(&s, "a.pdf", false));
        assert!(ig(&s, "a/b/tmp", true));
        assert!(ig(&s, "secret1.txt", false));
        assert!(!ig(&s, "secret12.txt", false));
        assert!(ig(&s, "Bin", true) && ig(&s, "bin", true));
        assert!(!ig(&s, "readme.md", false));
    }

    #[test]
    fn deeper_gitignore_wins() {
        let stack = vec![
            IgnoreFile { base: PathBuf::from("/p"), rules: parse_rules("*.csv\n") },
            IgnoreFile { base: PathBuf::from("/p/data"), rules: parse_rules("!results.csv\n") },
        ];
        assert!(ignored(Path::new("/p/a.csv"), false, &stack));
        assert!(!ignored(Path::new("/p/data/results.csv"), false, &stack));
        assert!(ignored(Path::new("/p/data/raw.csv"), false, &stack));
    }

    #[test]
    fn builtin_groups_need_context_for_ambiguous_names() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path();
        assert_eq!(builtin_group(".DS_Store", false, p), Some("clutter"));
        assert_eq!(builtin_group("._essay.docx", false, p), Some("clutter"));
        assert_eq!(builtin_group("~$essay.docx", false, p), Some("clutter"));
        assert_eq!(builtin_group(".git", true, p), Some("git"));
        assert_eq!(builtin_group("node_modules", true, p), Some("deps"));
        assert_eq!(builtin_group("__pycache__", true, p), Some("build"));
        assert_eq!(builtin_group("Main.class", false, p), Some("build"));
        assert_eq!(builtin_group(".env", false, p), Some("secrets"));
        assert_eq!(builtin_group(".env.example", false, p), None);
        assert_eq!(builtin_group(".vscode", true, p), Some("editor"));
        // A plain folder called "build" or "target" is someone's own folder…
        assert_eq!(builtin_group("build", true, p), None);
        assert_eq!(builtin_group("target", true, p), None);
        // …until a project file says otherwise.
        fs::write(p.join("package.json"), "{}").unwrap();
        fs::write(p.join("Cargo.toml"), "").unwrap();
        assert_eq!(builtin_group("build", true, p), Some("build"));
        assert_eq!(builtin_group("target", true, p), Some("build"));
        // A virtualenv under any name.
        fs::create_dir_all(p.join("myenv")).unwrap();
        fs::write(p.join("myenv/pyvenv.cfg"), "").unwrap();
        assert_eq!(builtin_group("myenv", true, p), Some("deps"));
    }

    #[test]
    fn windows_names() {
        assert!(windows_unsafe("hw/what?.txt"));
        assert!(windows_unsafe("hw/notes:1.txt"));
        assert!(windows_unsafe("hw/CON.txt"));
        assert!(windows_unsafe("hw/trailing. "));
        assert!(!windows_unsafe("hw/console.txt"));
        assert!(!windows_unsafe("hw/COM0.txt"));
    }

    #[test]
    fn plan_leaves_out_and_tallies() {
        let d = tempfile::tempdir().unwrap();
        let proj = d.path().join("hw3");
        fs::create_dir_all(proj.join("node_modules/lib")).unwrap();
        fs::create_dir_all(proj.join("src/__pycache__")).unwrap();
        fs::create_dir_all(proj.join(".git")).unwrap();
        fs::write(proj.join("package.json"), "{}").unwrap();
        fs::write(proj.join("node_modules/lib/a.js"), "x".repeat(100)).unwrap();
        fs::write(proj.join("node_modules/lib/b.js"), "x".repeat(50)).unwrap();
        fs::write(proj.join("src/main.py"), "print(1)").unwrap();
        fs::write(proj.join("src/__pycache__/main.pyc"), "x").unwrap();
        fs::write(proj.join(".DS_Store"), "x").unwrap();
        fs::write(proj.join(".git/HEAD"), "ref").unwrap();
        fs::write(proj.join(".gitignore"), "*.log\n").unwrap();
        fs::write(proj.join("run.log"), "log").unwrap();
        let paths = vec![proj.to_string_lossy().to_string()];

        let all: HashSet<String> = GROUPS.iter().map(|s| s.to_string()).collect();
        let p = plan(&paths, &all).unwrap();
        let names: Vec<&str> = p.files.iter().map(|(f, _)| f.as_str()).collect();
        assert_eq!(names, vec!["hw3/.gitignore", "hw3/package.json", "hw3/src/main.py"]);
        let deps = p.groups.iter().find(|g| g.id == "deps").unwrap();
        assert_eq!((deps.count, deps.bytes, deps.skipped), (2, 150, true));
        assert_eq!(deps.examples, vec!["hw3/node_modules"]);
        assert!(p.groups.iter().any(|g| g.id == "ignored" && g.examples == vec!["hw3/run.log"]));

        // Keeping packages puts them back, still counted under their group.
        let mut some = all.clone();
        some.remove("deps");
        let p = plan(&paths, &some).unwrap();
        assert_eq!(p.file_count, 5);
        let deps = p.groups.iter().find(|g| g.id == "deps").unwrap();
        assert_eq!((deps.count, deps.bytes, deps.skipped), (2, 150, false));
        // A kept __pycache__ is named once, not once more for the .pyc inside.
        let p = plan(&paths, &HashSet::new()).unwrap();
        let build = p.groups.iter().find(|g| g.id == "build").unwrap();
        assert_eq!(build.examples, vec!["hw3/src/__pycache__"]);

        // Nothing skipped: everything goes in, exactly as before.
        let p = plan(&paths, &HashSet::new()).unwrap();
        assert_eq!(p.file_count, 9);
    }
}
