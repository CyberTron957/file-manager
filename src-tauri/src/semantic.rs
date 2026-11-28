//! Search by meaning, on this Mac.
//!
//! Each file in a folder is cut into passages, and each passage becomes a
//! vector: the average of Apple's NaturalLanguage word vectors for its
//! words. (Measured on this Mac, that ranks better than NaturalLanguage's
//! sentence model and is about 16× faster.) A query finds the passages whose
//! vectors point the same way as its own once the folder's average is taken
//! out, plus a boost for words they share, so names, codes and numbers
//! still count. ChatGPT plan
//! usage has no embeddings endpoint, and this way file contents never
//! leave the Mac.
//!
//! A folder's index is kept gzipped in the app's cache folder and brought
//! up to date (changed files only) before each search. Ask AI about a
//! folder uses the same index to pick the passages it sends.

use crate::ai::{self, cancelled, progress, tracked};
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{command, AppHandle, Manager};

const VERSION: u32 = 2;
/// Files looked at per folder; the rest are left out (and the UI says so).
const MAX_FILES: usize = 6000;
/// Passages per index, across all files.
const MAX_PASSAGES: usize = 30_000;
/// Passages per file; longer documents are sampled evenly.
const PER_FILE: usize = 80;
/// Bigger files are found by name only.
const MAX_BYTES: u64 = 60 << 20;
const PASSAGE_MIN: usize = 200;
const PASSAGE_MAX: usize = 600;
const MAX_DEPTH: usize = 12;
/// Files read ahead at once, on several threads, while indexing.
const READ_BATCH: usize = 24;
/// A freshly checked index is trusted this long before the folder is
/// walked again (searching as you type shouldn't re-walk every time).
const FRESH_FOR: Duration = Duration::from_secs(30);

/// Read as plain text.
const TEXT_EXTS: &[&str] = &[
    "txt", "md", "markdown", "mdx", "rst", "org", "tex", "bib", "csv", "tsv", "json", "jsonl", "yaml", "yml", "toml",
    "xml", "ini", "cfg", "conf", "log", "srt", "vtt", "ics", "vcf", "eml", "rs", "py", "js", "mjs", "cjs", "ts",
    "tsx", "jsx", "java", "kt", "kts", "c", "h", "cc", "cpp", "hpp", "cs", "go", "rb", "php", "swift", "m", "mm",
    "sh", "zsh", "bash", "fish", "sql", "r", "lua", "dart", "scala", "vue", "svelte", "css", "scss", "less", "ipynb",
    "gradle", "pl", "ex", "exs", "erl", "hs", "clj", "jl", "nim", "zig", "proto", "graphql", "tf",
];
/// Folders that are really one document or app: indexed by name only.
const PACKAGE_EXTS: &[&str] = &[
    "app", "bundle", "framework", "photoslibrary", "musiclibrary", "imovielibrary", "fcpbundle", "tvlibrary",
    "sparsebundle", "pkg", "rtfd", "pages", "numbers", "key", "xcassets", "lproj", "scriptd",
];

// ── NaturalLanguage ─────────────────────────────────────────

#[cfg(target_os = "macos")]
mod nl {
    use objc2::msg_send;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2_foundation::NSString;
    use std::collections::HashMap;

    #[link(name = "NaturalLanguage", kind = "framework")]
    extern "C" {
        static NLLanguageEnglish: &'static NSString;
    }

    /// NaturalLanguage's English word vectors, with the ones looked up so
    /// far kept (words repeat a lot).
    pub struct Embedder {
        obj: Retained<AnyObject>,
        pub dim: usize,
        cache: HashMap<String, Option<Box<[f32]>>>,
    }

    // Only ever used under the EMBEDDER lock, one thread at a time.
    unsafe impl Send for Embedder {}

    impl Embedder {
        pub fn new() -> Result<Self, String> {
            let cls = AnyClass::get(c"NLEmbedding").ok_or("NaturalLanguage isn't available on this Mac")?;
            let obj: Option<Retained<AnyObject>> =
                unsafe { msg_send![cls, wordEmbeddingForLanguage: NLLanguageEnglish] };
            let obj = obj.ok_or("macOS has no English word model on this Mac")?;
            let dim: usize = unsafe { msg_send![&*obj, dimension] };
            if dim == 0 {
                return Err("macOS's word model isn't ready".into());
            }
            Ok(Embedder { obj, dim, cache: HashMap::new() })
        }

        /// The vector for one lowercase word, if the model knows it.
        pub fn word(&mut self, w: &str) -> Option<&[f32]> {
            if !self.cache.contains_key(w) {
                if self.cache.len() > 200_000 {
                    self.cache.clear();
                }
                let s = NSString::from_str(w);
                let mut v = vec![0f32; self.dim];
                let ok: bool = unsafe { msg_send![&*self.obj, getVector: v.as_mut_ptr(), forString: &*s] };
                self.cache.insert(w.to_string(), ok.then(|| v.into_boxed_slice()));
            }
            self.cache.get(w).and_then(|v| v.as_deref())
        }

        /// The words the model puts nearest to `w`, nearest first.
        pub fn neighbors(&self, w: &str, n: usize) -> Vec<String> {
            use objc2_foundation::NSArray;
            let s = NSString::from_str(w);
            // NLDistanceType.cosine is 0.
            let found: Option<Retained<NSArray<NSString>>> =
                unsafe { msg_send![&*self.obj, neighborsForString: &*s, maximumCount: n, distanceType: 0isize] };
            found.map(|a| a.iter().map(|x| x.to_string()).collect()).unwrap_or_default()
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod nl {
    pub struct Embedder {
        pub dim: usize,
    }
    impl Embedder {
        pub fn new() -> Result<Self, String> {
            Err("search by meaning needs macOS".into())
        }
        pub fn word(&mut self, _: &str) -> Option<&[f32]> {
            None
        }
        pub fn neighbors(&self, _: &str, _: usize) -> Vec<String> {
            Vec::new()
        }
    }
}

impl nl::Embedder {
    /// The average vector of the text's words (common little words left
    /// out). `None` when the model knows none of them.
    pub fn vector(&mut self, text: &str) -> Option<Vec<f32>> {
        let mut acc = vec![0f32; self.dim];
        let mut n = 0;
        for w in text.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| w.len() >= 2 && !STOP.contains(w)) {
            if let Some(v) = self.word(w) {
                add_into(&mut acc, v);
                n += 1;
            }
        }
        (n > 0).then(|| acc.into_iter().map(|a| a / n as f32).collect())
    }
}

/// `acc += v`, element by element. Accelerate's vDSP does it in one
/// vectorised call, which matters in debug builds, where the plain loop
/// runs unoptimised for every word of every passage. Same sums either way.
fn add_into(acc: &mut [f32], v: &[f32]) {
    let n = acc.len().min(v.len());
    #[cfg(target_os = "macos")]
    {
        #[link(name = "Accelerate", kind = "framework")]
        extern "C" {
            fn vDSP_vadd(a: *const f32, ia: isize, b: *const f32, ib: isize, c: *mut f32, ic: isize, n: usize);
        }
        let out = acc.as_mut_ptr();
        // In place: c may be a, per vDSP's docs.
        unsafe { vDSP_vadd(out, 1, v.as_ptr(), 1, out, 1, n) };
    }
    #[cfg(not(target_os = "macos"))]
    for (a, b) in acc[..n].iter_mut().zip(v) {
        *a += b;
    }
}

static EMBEDDER: Mutex<Option<nl::Embedder>> = Mutex::new(None);

/// Run `f` with the shared embedder, loading it the first time.
fn with_embedder<T>(f: impl FnOnce(&mut nl::Embedder) -> T) -> Result<T, String> {
    let mut slot = EMBEDDER.lock().unwrap_or_else(|e| e.into_inner());
    if slot.is_none() {
        *slot = Some(nl::Embedder::new()?);
    }
    Ok(f(slot.as_mut().expect("loaded above")))
}

/// Words macOS's word model puts nearest to `word` (lowercase), nearest
/// first; empty when it doesn't know the word. Finding a file from a
/// description uses them as loose synonyms.
pub fn similar_words(word: &str, n: usize) -> Vec<String> {
    with_embedder(|e| e.neighbors(word, n)).unwrap_or_default()
}

/// A vector scaled into i8 (so an index stays small on disk and in
/// memory), and the scale that turns it back: v ≈ q · scale / 127.
fn quantize(v: &[f32]) -> (Vec<i8>, f32) {
    let max = v.iter().fold(0f32, |m, x| m.max(x.abs()));
    if max == 0.0 {
        return (vec![0; v.len()], 0.0);
    }
    (v.iter().map(|x| (x / max * 127.0).round() as i8).collect(), max)
}

fn dot_q(q: &[f32], v: &[i8], scale: f32) -> f32 {
    q.iter().zip(v).map(|(a, &b)| a * b as f32).sum::<f32>() * scale / 127.0
}

// ── Passages ────────────────────────────────────────────────

fn collapse(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Sentences of a line: cut after ". ", "! " or "? ".
fn sentences(line: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let b = line.as_bytes();
    for i in 0..b.len().saturating_sub(1) {
        if matches!(b[i], b'.' | b'!' | b'?') && b[i + 1] == b' ' {
            out.push(&line[start..=i]);
            start = i + 2;
        }
    }
    if start < line.len() {
        out.push(&line[start..]);
    }
    out
}

/// A long run of text cut at spaces into pieces of at most `PASSAGE_MAX`.
fn hard_split(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    for word in s.split(' ') {
        if !cur.is_empty() && cur.len() + word.len() + 1 > PASSAGE_MAX {
            out.push(std::mem::take(&mut cur));
        }
        if !cur.is_empty() {
            cur.push(' ');
        }
        // One enormous "word" (base64, minified code) is cut anywhere.
        if word.len() > PASSAGE_MAX {
            let mut w = word;
            while w.len() > PASSAGE_MAX {
                let mut at = PASSAGE_MAX;
                while !w.is_char_boundary(at) {
                    at -= 1;
                }
                out.push(w[..at].to_string());
                w = &w[at..];
            }
            cur.push_str(w);
        } else {
            cur.push_str(word);
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// Text cut into passages of roughly `PASSAGE_MIN`–`PASSAGE_MAX`
/// characters, at paragraph and sentence ends where it can.
pub fn passages(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    for raw in text.lines() {
        let line = collapse(raw);
        if line.is_empty() {
            if cur.len() >= PASSAGE_MIN {
                out.push(std::mem::take(&mut cur));
            }
            continue;
        }
        for s in sentences(&line) {
            if !cur.is_empty() && cur.len() + s.len() + 1 > PASSAGE_MAX {
                out.push(std::mem::take(&mut cur));
            }
            if s.len() > PASSAGE_MAX {
                let mut pieces = hard_split(s);
                let last = pieces.pop().unwrap_or_default();
                out.extend(pieces);
                cur = last;
                continue;
            }
            if !cur.is_empty() {
                cur.push(' ');
            }
            cur.push_str(s);
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out.retain(|p| p.chars().filter(|c| c.is_alphanumeric()).count() >= 20);
    out
}

/// At most `n` items, spread evenly over the whole list.
fn spread<T>(items: Vec<T>, n: usize) -> Vec<T> {
    if items.len() <= n {
        return items;
    }
    let step = items.len() as f64 / n as f64;
    let keep: HashSet<usize> = (0..n).map(|i| (i as f64 * step) as usize).collect();
    items.into_iter().enumerate().filter(|(i, _)| keep.contains(i)).map(|(_, x)| x).collect()
}

/// The words of a file name and its folder: what the file is called is
/// often the best clue to what it is.
fn title_of(rel: &str) -> String {
    let path = Path::new(rel);
    let stem = path.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let words = |s: &str| collapse(&s.replace(['_', '-', '.', '+'], " "));
    let mut t = words(&stem);
    if let Some(dir) = path.parent().map(|d| d.to_string_lossy().to_string()).filter(|d| !d.is_empty()) {
        t.push_str(&format!(" (in {})", words(&dir.replace('/', " / "))));
    }
    t
}

// ── Index ───────────────────────────────────────────────────

mod b64 {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(v: &[i8], s: S) -> Result<S::Ok, S::Error> {
        let bytes: Vec<u8> = v.iter().map(|&x| x as u8).collect();
        s.serialize_str(&STANDARD.encode(bytes))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<i8>, D::Error> {
        let s = String::deserialize(d)?;
        let bytes = STANDARD.decode(s).map_err(serde::de::Error::custom)?;
        Ok(bytes.into_iter().map(|x| x as i8).collect())
    }
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Passage {
    pub text: String,
    #[serde(with = "b64")]
    vec: Vec<i8>,
    scale: f32,
    /// Filled in after loading: this vector · the folder's average, and the
    /// length of (this vector − the average).
    #[serde(skip)]
    dot_mean: f32,
    #[serde(skip)]
    norm_c: f32,
    #[serde(skip)]
    lower: String,
}

impl Passage {
    fn new(text: String, v: Option<&[f32]>) -> Self {
        let (vec, scale) = v.map(quantize).unwrap_or_default();
        let lower = text.to_lowercase();
        Passage { text, vec, scale, dot_mean: 0.0, norm_c: 0.0, lower }
    }
}

#[derive(Serialize, Deserialize, Clone)]
pub struct FileRec {
    /// Path relative to the folder.
    pub rel: String,
    mtime: u64,
    size: u64,
    /// The first passage is the file's name and folder; the rest its text.
    pub passages: Vec<Passage>,
}

#[derive(Serialize, Deserialize)]
pub struct Index {
    version: u32,
    pub root: String,
    pub files: Vec<FileRec>,
    /// More files than MAX_FILES (or passages than MAX_PASSAGES): some were left out.
    pub partial: bool,
    /// The average passage vector, taken out of every comparison so words
    /// common to the whole folder don't make everything look alike.
    #[serde(skip)]
    mean: Vec<f32>,
    #[serde(skip)]
    mean_sq: f32,
}

impl Index {
    /// Work out the folder's average vector and each passage's numbers
    /// against it.
    fn prepare(&mut self) {
        let dim = self.files.iter().flat_map(|f| &f.passages).find(|p| !p.vec.is_empty()).map_or(0, |p| p.vec.len());
        let mut mean = vec![0f32; dim];
        let mut n = 0;
        for p in self.files.iter().flat_map(|f| &f.passages).filter(|p| p.vec.len() == dim && dim > 0) {
            for (m, &x) in mean.iter_mut().zip(&p.vec) {
                *m += x as f32 * p.scale / 127.0;
            }
            n += 1;
        }
        if n > 0 {
            mean.iter_mut().for_each(|m| *m /= n as f32);
        }
        let mean_sq: f32 = mean.iter().map(|m| m * m).sum();
        for p in self.files.iter_mut().flat_map(|f| f.passages.iter_mut()) {
            p.lower = p.text.to_lowercase();
            if p.vec.len() != dim || dim == 0 {
                continue;
            }
            p.dot_mean = dot_q(&mean, &p.vec, p.scale);
            let sq: f32 = p.vec.iter().map(|&x| { let f = x as f32 * p.scale / 127.0; f * f }).sum();
            p.norm_c = (sq - 2.0 * p.dot_mean + mean_sq).max(0.0).sqrt();
        }
        self.mean = mean;
        self.mean_sq = mean_sq;
    }
}

struct Cached {
    index: Arc<Index>,
    checked: Instant,
}

static CACHE: Mutex<Option<HashMap<String, Cached>>> = Mutex::new(None);
/// One index build at a time per process: two windows searching the same
/// folder shouldn't both embed it.
static BUILD: Mutex<()> = Mutex::new(());

fn index_file(app: &AppHandle, root: &str) -> Result<PathBuf, String> {
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("semantic");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // FNV-1a: a stable name per folder without pulling in a hash crate.
    let mut h: u64 = 0xcbf29ce484222325;
    for b in root.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    Ok(dir.join(format!("{h:016x}.json.gz")))
}

fn load(path: &Path, root: &str) -> Option<Index> {
    let mut json = String::new();
    GzDecoder::new(std::fs::File::open(path).ok()?).read_to_string(&mut json).ok()?;
    let mut index: Index = serde_json::from_str(&json).ok()?;
    if index.version != VERSION || index.root != root {
        return None;
    }
    index.prepare();
    Some(index)
}

fn save(path: &Path, index: &Index) -> Result<(), String> {
    let tmp = path.with_extension("tmp");
    {
        let file = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
        let mut gz = GzEncoder::new(file, Compression::fast());
        serde_json::to_writer(&mut gz, index).map_err(|e| e.to_string())?;
        gz.finish().map_err(|e| e.to_string())?.flush().map_err(|e| e.to_string())?;
    }
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

struct Found {
    abs: PathBuf,
    rel: String,
    mtime: u64,
    size: u64,
    /// Read its text (false: name only).
    read: bool,
}

/// Every file under `root` worth indexing, skipping hidden files,
/// dependency and build folders, version control and secrets.
fn walk(root: &Path) -> (Vec<Found>, bool) {
    let mut out = Vec::new();
    let mut stack = vec![(root.to_path_buf(), 0usize)];
    let mut partial = false;
    while let Some((dir, depth)) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let name = e.file_name().to_string_lossy().to_string();
            let Ok(ft) = e.file_type() else { continue };
            if name.starts_with('.') || ft.is_symlink() {
                continue;
            }
            if crate::packfilter::builtin_group(&name, ft.is_dir(), &dir).is_some() {
                continue;
            }
            let abs = e.path();
            let ext = ai::ext_of(&abs);
            let package = ft.is_dir() && PACKAGE_EXTS.contains(&ext.as_str());
            if ft.is_dir() && !package {
                if depth < MAX_DEPTH {
                    stack.push((abs, depth + 1));
                }
                continue;
            }
            if out.len() >= MAX_FILES {
                partial = true;
                continue;
            }
            let Ok(meta) = e.metadata() else { continue };
            let rel = abs.strip_prefix(root).unwrap_or(&abs).to_string_lossy().to_string();
            out.push(Found {
                read: !package && meta.len() <= MAX_BYTES,
                abs,
                rel,
                mtime: crate::util::mtime_secs(&meta),
                size: meta.len(),
            });
        }
    }
    (out, partial)
}

/// A file's text for the index, if it has any we can read.
fn file_text(path: &Path, size: u64) -> Option<String> {
    let ext = ai::ext_of(path);
    if ai::DOC_EXTS.contains(&ext.as_str()) {
        return crate::docs::doc_to_text(path).ok();
    }
    if TEXT_EXTS.contains(&ext.as_str()) || (ext.is_empty() && size < (1 << 20)) {
        return ai::read_text(path, 4 << 20);
    }
    None
}

/// Name passage plus text passages for one file, embedded.
/// `text` is the file's, read beforehand (None: name only).
fn embed_file(emb: &mut nl::Embedder, f: &Found, text: Option<String>, room: usize) -> FileRec {
    let mut texts = vec![title_of(&f.rel)];
    if room > 1 {
        if let Some(t) = text {
            texts.extend(spread(passages(&t), PER_FILE.min(room - 1)));
        }
    }
    let passages = texts
        .into_iter()
        .map(|t| {
            let v = emb.vector(&t);
            Passage::new(t, v.as_deref())
        })
        .collect();
    FileRec { rel: f.rel.clone(), mtime: f.mtime, size: f.size, passages }
}

/// The folder's index, brought up to date: unchanged files are kept,
/// changed and new ones embedded, deleted ones dropped. Reports
/// `ai:progress` as `id` while it embeds.
pub fn fresh_index(app: &AppHandle, root: &Path, id: &str, cancel: &AtomicBool) -> Result<Arc<Index>, String> {
    let key = root.to_string_lossy().to_string();
    if let Some(c) = CACHE.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|m| m.get(&key)) {
        if c.checked.elapsed() < FRESH_FOR {
            return Ok(c.index.clone());
        }
    }
    let _build = BUILD.lock().unwrap_or_else(|e| e.into_inner());
    let file = index_file(app, &key)?;
    let old = CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .and_then(|m| m.get(&key).map(|c| c.index.clone()))
        .or_else(|| load(&file, &key).map(Arc::new));
    let mut known: HashMap<&str, &FileRec> = HashMap::new();
    if let Some(old) = &old {
        for f in &old.files {
            known.insert(f.rel.as_str(), f);
        }
    }

    let (found, mut partial) = walk(root);
    let todo: Vec<&Found> = found
        .iter()
        .filter(|f| !known.get(f.rel.as_str()).is_some_and(|k| k.mtime == f.mtime && k.size == f.size))
        .collect();
    let mut changed = !todo.is_empty() || old.as_ref().map_or(true, |o| o.files.len() != found.len());
    let mut fresh: HashMap<String, FileRec> = HashMap::new();
    if !todo.is_empty() {
        let mut used: usize = found
            .iter()
            .filter_map(|f| known.get(f.rel.as_str()).filter(|k| k.mtime == f.mtime && k.size == f.size))
            .map(|k| k.passages.len())
            .sum();
        let total = todo.len();
        let mut last = Instant::now();
        progress(app, id, 0, total);
        with_embedder(|emb| -> Result<(), String> {
            let mut i = 0;
            for batch in todo.chunks(READ_BATCH) {
                cancelled(cancel)?;
                // Reading documents (PDFKit, textutil, unzipping) is most of
                // the time and each file stands alone, so a batch is read on
                // several threads; the word model then embeds them in order.
                let full = MAX_PASSAGES.saturating_sub(used) <= 1;
                let texts = crate::bulkdir::par_filter_map_heavy(batch, |f| {
                    Some((f.read && !full).then(|| file_text(&f.abs, f.size)).flatten())
                });
                for (f, text) in batch.iter().zip(texts) {
                    let room = MAX_PASSAGES.saturating_sub(used);
                    if room == 0 {
                        partial = true;
                    }
                    let rec = embed_file(emb, f, text, room.max(1));
                    used += rec.passages.len();
                    fresh.insert(f.rel.clone(), rec);
                    i += 1;
                    if last.elapsed() > Duration::from_millis(200) || i == total {
                        progress(app, id, i, total);
                        last = Instant::now();
                    }
                }
            }
            Ok(())
        })??;
    }
    let files: Vec<FileRec> = found
        .iter()
        .filter_map(|f| fresh.remove(&f.rel).or_else(|| known.get(f.rel.as_str()).map(|k| (*k).clone())))
        .collect();
    if old.as_ref().is_some_and(|o| o.partial != partial) {
        changed = true;
    }
    let index = if changed {
        let mut index = Index { version: VERSION, root: key.clone(), files, partial, mean: vec![], mean_sq: 0.0 };
        let _ = save(&file, &index);
        index.prepare();
        Arc::new(index)
    } else {
        old.expect("unchanged means there was an index")
    };
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let map = cache.get_or_insert_with(HashMap::new);
    // Keep a few folders in memory, not every one ever searched.
    if map.len() >= 4 && !map.contains_key(&key) {
        if let Some(oldest) = map.iter().min_by_key(|(_, c)| c.checked).map(|(k, _)| k.clone()) {
            map.remove(&oldest);
        }
    }
    map.insert(key, Cached { index: index.clone(), checked: Instant::now() });
    Ok(index)
}

// ── Ranking ─────────────────────────────────────────────────

const STOP: &[&str] = &[
    "the", "a", "an", "of", "for", "in", "on", "to", "and", "or", "with", "about", "my", "me", "is", "are", "was",
    "what", "where", "which", "file", "files", "document", "documents", "that", "this", "from", "by", "at", "it",
    "find", "show", "any", "all", "some", "do", "does", "did", "i", "we", "our", "you", "your", "how", "when",
];

fn terms(query: &str) -> Vec<String> {
    let mut out: Vec<String> = query
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.len() >= 2 && !STOP.contains(w))
        .map(String::from)
        .collect();
    out.sort();
    out.dedup();
    out
}

/// Whether `term` starts a word in `text` (both lowercase).
fn has_word(text: &str, term: &str) -> bool {
    let mut from = 0;
    while let Some(i) = text[from..].find(term) {
        let at = from + i;
        if at == 0 || !text[..at].chars().next_back().is_some_and(|c| c.is_alphanumeric()) {
            return true;
        }
        from = at + term.len();
    }
    false
}

/// (file index, passage index, score) for passages like the query, best
/// first.
pub fn rank(index: &Index, query: &str) -> Result<Vec<(usize, usize, f32)>, String> {
    // Centred query: q − mean. No known words means words alone decide.
    let qv = with_embedder(|emb| emb.vector(query))?.filter(|v| v.len() == index.mean.len());
    let q_mean = qv.as_ref().map_or(0.0, |q| q.iter().zip(&index.mean).map(|(a, b)| a * b).sum::<f32>());
    let q_norm_c = qv.as_ref().map_or(0.0, |q| {
        (q.iter().map(|a| a * a).sum::<f32>() - 2.0 * q_mean + index.mean_sq).max(0.0).sqrt()
    });
    let words = terms(query);
    // How rare each word is: a word in every passage says little.
    let total = index.files.iter().map(|f| f.passages.len()).sum::<usize>().max(1) as f32;
    let idf: Vec<f32> = words
        .iter()
        .map(|w| {
            let df = index.files.iter().flat_map(|f| &f.passages).filter(|p| has_word(&p.lower, w)).count() as f32;
            ((total + 1.0) / (df + 1.0)).ln().max(0.1)
        })
        .collect();
    let idf_sum: f32 = idf.iter().sum::<f32>().max(1e-6);
    let mut out = Vec::new();
    for (fi, f) in index.files.iter().enumerate() {
        for (pi, p) in f.passages.iter().enumerate() {
            let mut score = match &qv {
                Some(q) if p.norm_c > 0.0 && q_norm_c > 0.0 && p.vec.len() == q.len() => {
                    let qp = dot_q(q, &p.vec, p.scale);
                    (qp - q_mean - p.dot_mean + index.mean_sq) / (q_norm_c * p.norm_c)
                }
                _ => 0.0,
            };
            if !words.is_empty() {
                let hit: f32 = words.iter().zip(&idf).filter(|(w, _)| has_word(&p.lower, w)).map(|(_, i)| i).sum();
                score += 0.35 * hit / idf_sum;
            }
            if pi == 0 {
                score += 0.03;
            }
            out.push((fi, pi, score));
        }
    }
    out.sort_by(|a, b| b.2.total_cmp(&a.2));
    Ok(out)
}

/// About `len` characters of `text` around the first query word in it.
fn snippet(text: &str, words: &[String], len: usize) -> String {
    let lower = text.to_lowercase();
    let at = words.iter().filter_map(|w| lower.find(w.as_str())).min().unwrap_or(0);
    let mut start = at.saturating_sub(len / 3);
    while !text.is_char_boundary(start) {
        start -= 1;
    }
    let mut s: String = text[start..].chars().take(len).collect();
    if start > 0 {
        s = format!("…{}", s.trim_start());
    }
    if text.len() > start + s.len() {
        s.push('…');
    }
    s
}

#[derive(Serialize)]
pub struct Hit {
    pub path: String,
    pub score: f32,
    pub snippet: String,
    /// The match was on the file's name rather than its text.
    pub by_name: bool,
}

#[derive(Serialize)]
pub struct SearchResult {
    pub hits: Vec<Hit>,
    pub files: usize,
    pub partial: bool,
}

/// Search `dir` (and its subfolders) by meaning. The first search of a
/// folder reads and indexes it, reporting `ai:progress`.
#[command]
pub async fn semantic_search(app: AppHandle, dir: String, query: String, id: Option<String>) -> Result<SearchResult, String> {
    let rid = id.clone().unwrap_or_default();
    tracked(id, move |cancel| {
        let root = PathBuf::from(&dir);
        let index = fresh_index(&app, &root, &rid, cancel)?;
        let query = query.trim();
        if query.is_empty() {
            return Ok(SearchResult { hits: vec![], files: index.files.len(), partial: index.partial });
        }
        let words = terms(query);
        let mut seen = HashSet::new();
        let mut hits = Vec::new();
        for (fi, pi, score) in rank(&index, query)? {
            if hits.len() >= 40 || score < 0.2 {
                break;
            }
            if !seen.insert(fi) {
                continue;
            }
            let f = &index.files[fi];
            let p = &f.passages[pi];
            hits.push(Hit {
                path: root.join(&f.rel).to_string_lossy().to_string(),
                score,
                snippet: if pi == 0 { String::new() } else { snippet(&p.text, &words, 220) },
                by_name: pi == 0,
            });
        }
        Ok(SearchResult { hits, files: index.files.len(), partial: index.partial })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_is_cut_into_passages_at_sentence_ends() {
        let para = "The quarterly budget grew by four percent. Most of it went to hiring. ".repeat(12);
        let ps = passages(&format!("{para}\n\nShort tail line with enough words to count as a passage here."));
        assert!(ps.len() >= 2, "{ps:?}");
        assert!(ps.iter().all(|p| p.len() <= PASSAGE_MAX), "{ps:?}");
        assert!(ps[0].ends_with('.'), "cut at a sentence end: {}", ps[0]);
        assert!(ps.last().unwrap().starts_with("Short tail"));
        let blob = "x".repeat(3000);
        assert!(passages(&blob).iter().all(|p| p.len() <= PASSAGE_MAX));
    }

    #[test]
    fn add_into_sums_element_by_element() {
        let v: Vec<f32> = (0..301).map(|i| i as f32 * 0.25).collect();
        let mut acc = vec![1.0f32; 301];
        add_into(&mut acc, &v);
        add_into(&mut acc, &v);
        assert!(acc.iter().enumerate().all(|(i, a)| *a == 1.0 + 2.0 * (i as f32 * 0.25)));
    }

    #[test]
    fn names_become_words() {
        assert_eq!(title_of("Taxes/2023/electricity_bill-march.pdf"), "electricity bill march (in Taxes / 2023)");
        assert_eq!(title_of("notes.md"), "notes");
    }

    #[test]
    fn words_match_at_word_starts_only() {
        assert!(has_word("the lease agreement", "lease"));
        assert!(has_word("leases signed", "lease"));
        assert!(!has_word("release notes", "lease"));
        assert_eq!(terms("Where is my LEASE agreement?"), ["agreement", "lease"]);
    }

    #[test]
    fn evenly_spread_sample() {
        assert_eq!(spread((0..10).collect(), 5), [0, 2, 4, 6, 8]);
        assert_eq!(spread(vec![1, 2], 5), [1, 2]);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn search_finds_by_meaning_and_by_word() {
        if nl::Embedder::new().is_err() {
            return; // No word model on this machine: nothing to compare.
        }
        let doc = |rel: &str, text: &str| FileRec {
            rel: rel.into(),
            mtime: 0,
            size: 0,
            passages: [title_of(rel), text.to_string()]
                .into_iter()
                .map(|t| { let v = with_embedder(|e| e.vector(&t)).unwrap(); Passage::new(t, v.as_deref()) })
                .collect(),
        };
        let mut index = Index {
            version: VERSION,
            root: "/x".into(),
            files: vec![
                doc("a.txt", "The tenant agrees to pay the landlord rent every month for the flat."),
                doc("b.txt", "Bake the cake at 180 degrees for forty minutes, then let it cool."),
                doc("c.txt", "Your energy usage this period was 320 kWh. Amount due by 3 March."),
                doc("d.txt", "Quarterly revenue grew four percent year over year, led by services."),
                doc("e.txt", "Invoice number INV-4410 for consulting, payment terms net 30."),
            ],
            partial: false,
            mean: vec![],
            mean_sq: 0.0,
        };
        index.prepare();
        let top = |q: &str| index.files[rank(&index, q).unwrap()[0].0].rel.clone();
        assert_eq!(top("contract for renting an apartment"), "a.txt");
        assert_eq!(top("dessert recipe oven"), "b.txt");
        assert_eq!(top("electricity bill"), "c.txt");
        assert_eq!(top("INV-4410"), "e.txt", "a code the model doesn't know still matches by word");
    }
}
