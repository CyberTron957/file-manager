//! Batch rename with live preview — Finder's three modes (Replace Text,
//! Add Text, Format) plus a regex option. `rename_preview` computes the
//! mapping and flags collisions before anything touches disk; `apply_renames`
//! uses exclusive renames and atomic exchanges, including cycles.

use crate::util::blocking;
use crate::models::TransferError;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum RenameRule {
    /// Find & replace in the filename (stem + extension treated separately
    /// so a find that hits the extension is deliberate).
    Replace { find: String, replace: String, regex: bool },
    /// Insert text before or after the stem.
    Add { text: String, position: String },
    /// Rename to a pattern with tokens {name} {ext} {n} {date}.
    Format { pattern: String, start: i64, pad: usize },
    /// A whole new name per item, in order (Smart Rename's suggestions,
    /// as edited). An empty name keeps the item's current one.
    Set { names: Vec<String> },
}

#[derive(Debug, Serialize)]
pub struct RenamePreviewItem {
    pub from: String,
    pub to: String,
    /// Set when this item can't be renamed (collision, invalid name).
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct RenameResult {
    /// (from, to) pairs that actually landed — for the undo journal.
    pub renamed: Vec<(String, String)>,
    pub failed: Vec<TransferError>,
}

fn split_name(name: &str) -> (String, String) {
    match name.rfind('.') {
        // ".env" is all stem — leading dots aren't extensions.
        Some(i) if i > 0 => (name[..i].to_string(), name[i..].to_string()),
        _ => (name.to_string(), String::new()),
    }
}

fn apply_rule(name: &str, index: usize, mtime: u64, rule: &RenameRule) -> Result<String, String> {
    let (stem, ext) = split_name(name);
    let new_name = match rule {
        RenameRule::Replace { find, replace, regex } => {
            if find.is_empty() {
                return Err("nothing to find".into());
            }
            if *regex {
                let re = regex::Regex::new(find).map_err(|e| format!("bad regex: {e}"))?;
                re.replace_all(name, replace.as_str()).to_string()
            } else {
                name.replace(find.as_str(), replace)
            }
        }
        RenameRule::Set { names } => match names.get(index).map(|n| n.trim()) {
            Some(n) if !n.is_empty() => n.to_string(),
            _ => name.to_string(),
        },
        RenameRule::Add { text, position } => match position.as_str() {
            "before" => format!("{text}{stem}{ext}"),
            _ => format!("{stem}{text}{ext}"),
        },
        RenameRule::Format { pattern, start, pad } => {
            let n = start + index as i64;
            let date = mtime_to_date(mtime);
            let out = pattern
                .replace("{name}", &stem)
                .replace("{ext}", ext.trim_start_matches('.'))
                .replace("{n}", &format!("{:0width$}", n, width = *pad))
                .replace("{date}", &date);
            if pattern.contains("{ext}") {
                // "{name}.{ext}" on a file without one: no dangling dot.
                out.trim_end_matches('.').to_string()
            } else if pattern.contains('.') {
                // The pattern spells out its own extension ("doc-{n}.txt").
                out
            } else {
                // "{name}-{n}" keeps the file's extension.
                out + &ext
            }
        }
    };
    Ok(new_name)
}

pub(crate) fn mtime_to_date(secs: u64) -> String {
    time::OffsetDateTime::from_unix_timestamp(secs as i64)
        .map(|d| format!("{:04}-{:02}-{:02}", d.year(), d.month() as u8, d.day()))
        .unwrap_or_default()
}

/// Names that would break the filesystem or be invisible to users.
fn invalid_name(name: &str) -> Option<&'static str> {
    if name.is_empty() {
        return Some("empty name");
    }
    if name == "." || name == ".." {
        return Some("reserved name");
    }
    if name.contains('/') || name.contains('\0') {
        return Some("contains a path separator");
    }
    None
}

fn compute(
    paths: &[String],
    rule: &RenameRule,
) -> Result<Vec<RenamePreviewItem>, String> {
    let mut items = Vec::with_capacity(paths.len());
    // Track claimed destinations within the batch so a→b and b→a collide.
    let mut claimed: HashMap<PathBuf, ()> = HashMap::new();

    for (i, src) in paths.iter().enumerate() {
        let p = Path::new(src);
        let name = p
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .ok_or_else(|| format!("\"{src}\" has no filename"))?;
        let mtime = std::fs::symlink_metadata(p)
            .map(|m| crate::util::mtime_secs(&m))
            .unwrap_or(0);

        let new_name = match apply_rule(&name, i, mtime, rule) {
            Ok(n) => n,
            Err(e) => {
                items.push(RenamePreviewItem { from: src.clone(), to: name, error: Some(e) });
                continue;
            }
        };

        let dest = p.parent().unwrap_or(p).join(&new_name);
        let error = invalid_name(&new_name)
            .map(str::to_string)
            .or_else(|| {
                if claimed.contains_key(&dest) {
                    Some("two files would get the same name".into())
                } else if dest != p && dest.exists() {
                    Some("a file with that name already exists".into())
                } else {
                    None
                }
            });
        claimed.insert(dest.clone(), ());
        items.push(RenamePreviewItem {
            from: src.clone(),
            to: dest.to_string_lossy().to_string(),
            error,
        });
    }
    Ok(items)
}

#[tauri::command]
pub async fn rename_preview(
    paths: Vec<String>,
    rule: RenameRule,
) -> Result<Vec<RenamePreviewItem>, String> {
    blocking(move || compute(&paths, &rule)).await
}

/// Each source and destination occurs at most once. Work backwards along
/// chains into a free name. Rotate cycles by exchanging two existing names
/// at a time. Even a hard stop between steps leaves every item visible.
fn apply_pairs(pairs: Vec<(String, String)>) -> RenameResult {
    use crate::util::safe::{exchange, rename_new};
    use std::collections::HashSet;
    let mut renamed = Vec::new();
    let mut failed = Vec::new();
    let mut next = HashMap::new();
    let mut claimed = HashSet::new();
    for (i, (from, to)) in pairs.iter().enumerate() {
        if next.contains_key(from) || !claimed.insert(to) {
            failed.push(TransferError { path: from.clone(), error: "Duplicate name in batch".into() });
        } else {
            next.insert(from, i);
        }
    }

    for (start, _) in &pairs {
        let mut chain = Vec::new();
        let mut current = start;
        while let Some(i) = next.remove(current) {
            chain.push(i);
            current = &pairs[i].1;
        }
        if chain.is_empty() {
            continue;
        }
        if current == start && chain.len() > 1 {
            let pivot = Path::new(start);
            let mut completed = 0;
            let mut failure = None;
            for &i in &chain[1..] {
                if let Err(e) = exchange(pivot, Path::new(&pairs[i].0)) {
                    failure = Some(e.to_string());
                    break;
                }
                completed += 1;
            }
            if let Some(mut error) = failure {
                for &i in chain[1..1 + completed].iter().rev() {
                    if exchange(pivot, Path::new(&pairs[i].0)).is_err() {
                        error.push_str(". Some names changed. Check the folder.");
                        break;
                    }
                }
                for i in chain {
                    failed.push(TransferError { path: pairs[i].0.clone(), error: error.clone() });
                }
            } else {
                renamed.extend(chain.into_iter().map(|i| pairs[i].clone()));
            }
            continue;
        }
        for i in chain.into_iter().rev() {
            let (from, to) = &pairs[i];
            let result = if from == to {
                std::fs::symlink_metadata(from).map(|_| ())
            } else {
                rename_new(Path::new(from), Path::new(to))
            };
            match result {
                Ok(()) => renamed.push(pairs[i].clone()),
                Err(e) => failed.push(TransferError {
                    path: from.clone(),
                    error: if e.kind() == std::io::ErrorKind::AlreadyExists {
                        format!("{} already exists", Path::new(to).file_name().unwrap_or_default().to_string_lossy())
                    } else { e.to_string() },
                }),
            }
        }
    }
    RenameResult { renamed, failed }
}

#[tauri::command]
pub async fn apply_renames(pairs: Vec<(String, String)>) -> Result<RenameResult, String> {
    blocking(move || Ok(apply_pairs(pairs))).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn rule_replace(find: &str, with: &str) -> RenameRule {
        RenameRule::Replace { find: find.into(), replace: with.into(), regex: false }
    }

    #[test]
    fn preview_replace() {
        let dir = tempdir().unwrap();
        let p = dir.path().join("IMG_0001.jpg");
        std::fs::write(&p, b"x").unwrap();
        let items = compute(&[p.to_string_lossy().to_string()], &rule_replace("IMG", "photo")).unwrap();
        assert_eq!(items[0].to, dir.path().join("photo_0001.jpg").to_string_lossy());
        assert!(items[0].error.is_none());
    }

    #[test]
    fn preview_format_pattern() {
        let dir = tempdir().unwrap();
        let p = dir.path().join("a.txt");
        std::fs::write(&p, b"x").unwrap();
        let rule = RenameRule::Format {
            pattern: "doc-{n}.txt".into(),
            start: 1,
            pad: 3,
        };
        let items = compute(&[p.to_string_lossy().to_string()], &rule).unwrap();
        assert!(items[0].to.ends_with("doc-001.txt"));
    }

    #[test]
    fn format_pattern_keeps_the_extension() {
        let dir = tempdir().unwrap();
        let a = dir.path().join("photo.jpg");
        let b = dir.path().join("README");
        std::fs::write(&a, b"x").unwrap();
        std::fs::write(&b, b"x").unwrap();
        let paths = [a.to_string_lossy().to_string(), b.to_string_lossy().to_string()];
        let rule = RenameRule::Format { pattern: "trip-{n}".into(), start: 1, pad: 2 };
        let items = compute(&paths, &rule).unwrap();
        assert!(items[0].to.ends_with("/trip-01.jpg"), "{}", items[0].to);
        assert!(items[1].to.ends_with("/trip-02"), "{}", items[1].to);
        let rule = RenameRule::Format { pattern: "{name}.{ext}".into(), start: 1, pad: 1 };
        let items = compute(&paths, &rule).unwrap();
        assert!(items[1].to.ends_with("/README"), "{}", items[1].to);
    }

    #[test]
    fn set_rule_gives_each_item_its_own_name() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("IMG_1.jpg");
        let b = dir.path().join("IMG_2.jpg");
        std::fs::write(&a, b"a").unwrap();
        std::fs::write(&b, b"b").unwrap();
        let paths = vec![a.display().to_string(), b.display().to_string()];
        let rule = RenameRule::Set { names: vec!["Beach Sunset.jpg".into(), " ".into()] };
        let items = compute(&paths, &rule).unwrap();
        assert!(items[0].to.ends_with("/Beach Sunset.jpg") && items[0].error.is_none());
        assert_eq!(items[1].to, paths[1], "an empty name keeps the old one");
    }

    #[test]
    fn preview_flags_batch_internal_collision() {
        let dir = tempdir().unwrap();
        let a = dir.path().join("a-one.txt");
        let b = dir.path().join("b-one.txt");
        std::fs::write(&a, b"x").unwrap();
        std::fs::write(&b, b"x").unwrap();
        // Both become "one.txt" after stripping the prefix.
        let rule = RenameRule::Replace {
            find: "^[ab]-".into(),
            replace: "".into(),
            regex: true,
        };
        let items = compute(
            &[
                a.to_string_lossy().to_string(),
                b.to_string_lossy().to_string(),
            ],
            &rule,
        )
        .unwrap();
        assert!(items[0].error.is_none());
        assert!(items[1].error.is_some(), "second item must flag the collision");
    }

    #[test]
    fn preview_flags_existing_destination() {
        let dir = tempdir().unwrap();
        let a = dir.path().join("old.txt");
        let existing = dir.path().join("new.txt");
        std::fs::write(&a, b"x").unwrap();
        std::fs::write(&existing, b"y").unwrap();
        let items = compute(
            &[a.to_string_lossy().to_string()],
            &rule_replace("old", "new"),
        )
        .unwrap();
        assert_eq!(items[0].error.as_deref(), Some("a file with that name already exists"));
    }

    #[test]
    fn blocked_chain_never_overwrites_an_earlier_source() {
        let d = tempdir().unwrap();
        let path = |n: &str| d.path().join(n).to_string_lossy().into_owned();
        for name in ["a", "b", "c"] {
            std::fs::write(path(name), name).unwrap();
        }
        let result = apply_pairs(vec![(path("a"), path("b")), (path("b"), path("c"))]);
        assert_eq!(result.failed.len(), 2);
        for name in ["a", "b", "c"] {
            assert_eq!(std::fs::read(path(name)).unwrap(), name.as_bytes());
        }
        assert_eq!(std::fs::read_dir(d.path()).unwrap().count(), 3);
    }

    #[test]
    fn apply_handles_swap() {
        let dir = tempdir().unwrap();
        let a = dir.path().join("a.txt");
        let b = dir.path().join("b.txt");
        std::fs::write(&a, b"A").unwrap();
        std::fs::write(&b, b"B").unwrap();

        // Swap the names — sequential rename would collide.
        let res = apply_pairs(vec![
            (a.to_string_lossy().to_string(), b.to_string_lossy().to_string()),
            (b.to_string_lossy().to_string(), a.to_string_lossy().to_string()),
        ]);
        assert_eq!(res.renamed.len(), 2);
        assert!(res.failed.is_empty());
        assert_eq!(std::fs::read(&a).unwrap(), b"B");
        assert_eq!(std::fs::read(&b).unwrap(), b"A");
    }

    #[test]
    fn apply_reports_missing_source() {
        let dir = tempdir().unwrap();
        let missing = dir.path().join("gone.txt");
        let res = apply_pairs(vec![(
            missing.to_string_lossy().to_string(),
            dir.path().join("x.txt").to_string_lossy().to_string(),
        )]);
        assert_eq!(res.renamed.len(), 0);
        assert_eq!(res.failed.len(), 1);
    }
    #[test]
    fn apply_refuses_to_overwrite_an_existing_file() {
        let dir = tempdir().unwrap();
        let a = dir.path().join("rn1.txt");
        let b = dir.path().join("rn2.txt");
        std::fs::write(&a, b"one").unwrap();
        std::fs::write(&b, b"two").unwrap();

        let res = apply_pairs(vec![(
            a.to_string_lossy().to_string(),
            b.to_string_lossy().to_string(),
        )]);
        assert!(res.renamed.is_empty());
        assert_eq!(res.failed.len(), 1);
        assert!(res.failed[0].error.contains("already exists"));
        // Both files untouched, source back under its own name.
        assert_eq!(std::fs::read(&a).unwrap(), b"one");
        assert_eq!(std::fs::read(&b).unwrap(), b"two");
        let stray: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with(".fm-rename-"))
            .collect();
        assert!(stray.is_empty());
    }

    #[test]
    fn apply_refuses_duplicate_targets_in_one_batch() {
        let dir = tempdir().unwrap();
        let a = dir.path().join("a.txt");
        let b = dir.path().join("b.txt");
        let t = dir.path().join("t.txt");
        std::fs::write(&a, b"A").unwrap();
        std::fs::write(&b, b"B").unwrap();

        let res = apply_pairs(vec![
            (a.to_string_lossy().to_string(), t.to_string_lossy().to_string()),
            (b.to_string_lossy().to_string(), t.to_string_lossy().to_string()),
        ]);
        assert_eq!(res.renamed.len(), 1);
        assert_eq!(res.failed.len(), 1);
        assert_eq!(std::fs::read(&t).unwrap(), b"A");
        assert_eq!(std::fs::read(&b).unwrap(), b"B");
    }

    #[test]
    fn apply_rotates_a_chain_through_names_being_vacated() {
        // a→b, b→c, c→a: every target is a file renamed away in the batch.
        let dir = tempdir().unwrap();
        let p = |n: &str| dir.path().join(n);
        for (n, c) in [("a", "A"), ("b", "B"), ("c", "C")] {
            std::fs::write(p(n), c).unwrap();
        }
        let s = |n: &str| p(n).to_string_lossy().to_string();
        let res = apply_pairs(vec![(s("a"), s("b")), (s("b"), s("c")), (s("c"), s("a"))]);
        assert!(res.failed.is_empty());
        assert_eq!(std::fs::read(p("b")).unwrap(), b"A");
        assert_eq!(std::fs::read(p("c")).unwrap(), b"B");
        assert_eq!(std::fs::read(p("a")).unwrap(), b"C");
    }
}
