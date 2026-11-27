//! Find a file from a description, on this Mac: "the course PDF I downloaded
//! last month", "screenshots from yesterday", "big videos".
//!
//! The page (src/smartFind.ts) turns the description into a filter: kinds, a
//! date range and which date it means, downloaded or not, where it came
//! from, size, places, and the words left over (what the file is about).
//! Spotlight's index answers the filter: it already covers the home folder,
//! so there is nothing to build or keep, and a query takes a fraction of a
//! second. The files it returns are ranked here by how well their name,
//! folder, web address and text fit the leftover words, related words
//! included ("course" also finds "lecture", "syllabus", "module"), by how
//! close their date is, and by whether they look like the user's own files
//! rather than an app's or a build's. Nothing leaves the Mac.
//!
//! Without Spotlight (indexing turned off, or a folder it doesn't cover,
//! like the Trash) the folders are walked instead, by name and dates only.

use crate::models::FileEntry;
use crate::util::{blocking, get_file_entry};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::command;

// ── What the page asks for ──────────────────────────────────

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Filter {
    /// Kind ids from `KINDS` ("image", "pdf", …); any of them.
    pub kinds: Vec<String>,
    /// Extensions without the dot; any of them (alongside `kinds`).
    pub exts: Vec<String>,
    pub date: Option<DateRange>,
    /// Came from the internet (or sits in Downloads).
    pub downloaded: bool,
    pub screenshot: bool,
    /// Has been opened at some point (no date given).
    pub opened: bool,
    /// Folders to look in (`~/` allowed); empty means the home folder.
    pub places: Vec<String>,
    /// "in the physics folder": look inside folders with these names.
    pub folder_words: Vec<String>,
    pub sources: Vec<Source>,
    pub size_min: Option<u64>,
    pub size_max: Option<u64>,
    /// What the file is about.
    pub words: Vec<String>,
    /// "newest" | "oldest" | "largest" | "smallest"; relevance otherwise.
    pub sort: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DateRange {
    /// "any" | "added" | "modified" | "created" | "opened" | "downloaded".
    pub field: String,
    /// Unix seconds, `to` exclusive.
    pub from: i64,
    pub to: i64,
    /// How far outside the range still counts, less the further out.
    #[serde(default)]
    pub fuzz: i64,
}

/// Where a file came from: a site or app. Matches web addresses, names and
/// camera models containing a needle, files an app put in Downloads
/// (`agents`, from the quarantine stamp), and anything in `dirs`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Source {
    pub needles: Vec<String>,
    pub agents: Vec<String>,
    pub dirs: Vec<String>,
}

// ── What it sends back ──────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
pub struct Why {
    /// "name" | "folder" | "source" | "text".
    pub place: &'static str,
    /// The word that matched; `None` for related words found in the text.
    pub term: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Hit {
    pub entry: FileEntry,
    /// Which date to show and when: "downloaded" | "added" | "modified" |
    /// "created" | "opened".
    pub when: Option<(&'static str, u64)>,
    /// The site it was downloaded from, or the app that saved it.
    pub from: Option<String>,
    pub why: Option<Why>,
    pub score: f32,
}

#[derive(Debug, Clone, Serialize)]
pub struct Folded {
    pub dir: String,
    /// Matches in it not listed.
    pub more: usize,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct FindResult {
    /// Best first. With words, the files about them.
    pub hits: Vec<Hit>,
    /// With words: files that fit everything else but aren't about them.
    pub others: Vec<Hit>,
    /// Folders with so many matches (a burst of exports, a build) that only
    /// a few are listed.
    pub folded: Vec<Folded>,
    /// Files that fit, before the lists were cut.
    pub total: usize,
    /// Spotlight wasn't used: folders were walked by name and dates.
    pub walked: bool,
    /// More fit than were looked at.
    pub partial: bool,
    pub took_ms: u64,
}

// ── Kinds ───────────────────────────────────────────────────

/// (id, Spotlight content types, extensions). Content types cover what
/// Spotlight knows; extensions are for walking folders, and the only test
/// for kinds with no content type of their own.
const KINDS: &[(&str, &[&str], &[&str])] = &[
    ("image", &["public.image"], &[
        "png", "jpg", "jpeg", "heic", "heif", "gif", "webp", "bmp", "tif", "tiff", "svg", "dng", "cr2", "cr3", "nef",
        "arw", "raf", "orf", "rw2", "psd", "avif", "ico",
    ]),
    ("video", &["public.movie"], &["mp4", "mov", "m4v", "mkv", "avi", "webm", "wmv", "flv", "mpg", "mpeg", "3gp"]),
    ("audio", &["public.audio"], &["mp3", "m4a", "wav", "aac", "flac", "aif", "aiff", "ogg", "opus", "wma", "caf"]),
    ("pdf", &["com.adobe.pdf"], &["pdf"]),
    ("doc", &[
        "org.openxmlformats.wordprocessingml.document", "com.microsoft.word.doc", "public.rtf", "com.apple.rtfd",
        "com.apple.iwork.pages.sffpages", "com.apple.iwork.pages.pages", "org.oasis-open.opendocument.text",
    ], &["docx", "doc", "rtf", "rtfd", "pages", "odt"]),
    ("sheet", &["public.spreadsheet", "public.comma-separated-values-text", "com.microsoft.excel.xls"], &[
        "xlsx", "xls", "csv", "tsv", "numbers", "ods",
    ]),
    ("slides", &["public.presentation", "com.microsoft.powerpoint.ppt"], &["pptx", "ppt", "key", "odp"]),
    // Plain text by extension: code is plain text to Spotlight too.
    ("text", &["net.daringfireball.markdown"], &["txt", "md", "markdown", "text"]),
    ("code", &["public.source-code"], &[
        "rs", "py", "js", "ts", "tsx", "jsx", "java", "kt", "c", "h", "cpp", "hpp", "cs", "go", "rb", "php", "swift",
        "sh", "sql", "r", "lua", "dart", "scala", "html", "css", "ipynb",
    ]),
    ("archive", &["public.archive"], &["zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz"]),
    ("app", &["com.apple.application-bundle"], &["app"]),
    ("folder", &["public.folder"], &[]),
    ("ebook", &["org.idpf.epub-container"], &["epub", "mobi", "azw", "azw3"]),
    ("font", &["public.font"], &["ttf", "otf", "woff", "woff2", "ttc"]),
    ("diskimage", &[], &["dmg", "iso", "img", "sparseimage"]),
    ("installer", &["com.apple.installer-package-archive"], &["pkg", "mpkg", "dmg"]),
    ("design", &[], &["psd", "ai", "sketch", "fig", "xd", "afdesign", "afphoto", "indd", "eps"]),
    ("model3d", &[], &["blend", "stl", "obj", "fbx", "usdz", "glb", "gltf", "3mf", "step", "stp"]),
];

fn kind(id: &str) -> Option<&'static (&'static str, &'static [&'static str], &'static [&'static str])> {
    KINDS.iter().find(|k| k.0 == id)
}

/// Kinds whose text Spotlight can read (worth asking about words inside).
const TEXT_KINDS: &[&str] = &["pdf", "doc", "sheet", "slides", "text", "code", "ebook"];

/// Content types searched for words inside when no kind was named: the
/// documents people write and read, not code or app data.
const DOC_TYPES: &[&str] = &[
    "com.adobe.pdf", "public.presentation", "public.spreadsheet", "org.openxmlformats.wordprocessingml.document",
    "com.microsoft.word.doc", "public.rtf", "com.apple.iwork.pages.sffpages", "com.apple.iwork.pages.pages",
    "org.idpf.epub-container", "net.daringfireball.markdown",
];

// ── Related words ───────────────────────────────────────────

/// Words that go together when describing files. A word in a group's
/// `core` relates strongly to the rest of the core; `loose` words are
/// related, weakly, in both directions. Abbreviations people put in file
/// names ("lec", "hw", "mod") are listed too.
struct Group {
    core: &'static [&'static str],
    loose: &'static [&'static str],
}

const GROUPS: &[Group] = &[
    Group {
        core: &[
            "course", "class", "lecture", "lec", "syllabus", "module", "mod", "lesson", "semester", "sem", "tutorial",
            "coursework", "curriculum", "canvas", "moodle", "blackboard", "instructure", "brightspace", "coursera",
            "udemy", "edx", "nptel", "professor", "prof", "instructor", "university", "college", "campus", "textbook",
            "academic",
        ],
        loose: &[
            "slides", "notes", "chapter", "ch", "unit", "week", "wk", "lab", "assignment", "homework", "hw", "quiz",
            "exam", "midterm", "worksheet", "handout", "reading", "study", "revision", "school",
        ],
    },
    Group {
        core: &[
            "homework", "hw", "assignment", "asgn", "assgn", "pset", "worksheet", "exercise", "submission", "solution",
            "lab", "labwork", "problem",
        ],
        loose: &["course", "class", "due", "answers", "questions", "project"],
    },
    Group {
        core: &["exam", "midterm", "final", "quiz", "test", "practice", "mock", "pyq", "revision", "cheatsheet", "answer"],
        loose: &["course", "study", "notes", "solution", "question"],
    },
    Group {
        core: &["notes", "note", "summary", "cheatsheet", "handout", "outline", "transcript", "minutes"],
        loose: &["lecture", "class", "meeting"],
    },
    Group { core: &["slides", "slide", "deck", "presentation", "ppt", "pptx", "keynote", "pitch"], loose: &["lecture", "talk"] },
    Group {
        core: &[
            "receipt", "invoice", "bill", "order", "payment", "paid", "purchase", "transaction", "refund", "quote",
            "quotation", "estimate", "expense", "reimbursement", "billing",
        ],
        loose: &["amazon", "paypal", "stripe", "bank", "tax", "gst", "vat", "total", "price", "statement"],
    },
    Group {
        core: &["bank", "statement", "account", "transactions", "debit", "upi", "passbook", "loan", "emi", "mortgage"],
        loose: &["money", "finance", "payment"],
    },
    Group {
        core: &["tax", "irs", "w2", "w9", "1099", "1040", "itr", "form16", "gst", "vat", "hmrc"],
        loose: &["income", "salary", "payslip", "finance", "refund", "return"],
    },
    Group {
        core: &["salary", "payslip", "paystub", "payroll", "compensation", "appraisal"],
        loose: &["job", "offer", "tax"],
    },
    Group {
        core: &[
            "id", "identity", "passport", "license", "licence", "aadhaar", "aadhar", "pan", "ssn", "visa", "voter",
            "permit",
        ],
        loose: &["scan", "card", "copy", "kyc", "birth", "certificate"],
    },
    Group {
        core: &[
            "flight", "ticket", "boarding", "itinerary", "booking", "reservation", "hotel", "airbnb", "trip", "travel",
            "airline", "eticket", "pnr", "train", "irctc",
        ],
        loose: &["visa", "passport", "vacation", "holiday"],
    },
    Group {
        core: &["resume", "cv", "portfolio", "job", "application", "offer", "interview", "linkedin", "internship", "recommendation"],
        loose: &["career", "hiring", "cover", "letter"],
    },
    Group {
        core: &[
            "lease", "rent", "rental", "tenancy", "tenant", "landlord", "apartment", "flat", "house", "housing",
            "sublease", "deposit", "property",
        ],
        loose: &["agreement", "contract", "utility", "electricity"],
    },
    Group {
        core: &["contract", "agreement", "nda", "terms", "signed", "signature", "deed", "mou", "consent", "waiver"],
        loose: &["legal", "lease", "offer"],
    },
    Group {
        core: &[
            "medical", "health", "prescription", "rx", "doctor", "hospital", "clinic", "vaccine", "vaccination", "xray",
            "mri", "diagnosis", "discharge", "blood",
        ],
        loose: &["insurance", "report", "results", "scan", "lab"],
    },
    Group { core: &["insurance", "policy", "claim", "premium", "coverage", "insurer"], loose: &["car", "health", "medical"] },
    Group {
        core: &[
            "certificate", "cert", "certification", "diploma", "degree", "transcript", "marksheet", "grade",
            "gradesheet", "result", "award", "completion",
        ],
        loose: &["university", "course"],
    },
    Group {
        core: &["report", "essay", "paper", "thesis", "dissertation", "draft", "research", "article", "writeup", "proposal"],
        loose: &["final", "project", "review"],
    },
    Group {
        core: &["photo", "picture", "pic", "img", "image", "dsc", "dscn", "dcim", "camera", "selfie", "portrait", "photograph"],
        loose: &["screenshot", "wallpaper"],
    },
    Group { core: &["screenshot", "capture", "cleanshot", "snip", "screengrab"], loose: &["image", "screen"] },
    Group { core: &["wallpaper", "background", "backdrop"], loose: &["desktop", "4k", "hd"] },
    Group {
        core: &["song", "music", "track", "album", "playlist", "mp3", "beat", "remix", "audio"],
        loose: &["mix", "sound"],
    },
    Group {
        core: &["video", "movie", "clip", "film", "footage", "vid", "recording", "reel", "vlog"],
        loose: &["mp4", "mov", "edit"],
    },
    Group {
        core: &["meeting", "zoom", "call", "recording", "minutes", "agenda", "standup", "webinar", "teams"],
        loose: &["notes", "video"],
    },
    Group {
        core: &[
            "logo", "design", "mockup", "icon", "figma", "sketch", "banner", "poster", "flyer", "brand", "branding",
            "artwork", "illustration", "thumbnail",
        ],
        loose: &["psd", "svg", "png"],
    },
    Group { core: &["book", "ebook", "novel", "epub", "textbook"], loose: &["chapter", "reading", "manual", "guide"] },
    Group {
        core: &["manual", "guide", "instructions", "handbook", "documentation", "docs", "readme", "howto"],
        loose: &["setup", "install", "tutorial"],
    },
    Group { core: &["recipe", "cooking", "food", "menu", "meal"], loose: &["kitchen"] },
    Group { core: &["data", "dataset", "spreadsheet", "sheet", "table", "export"], loose: &["excel", "csv", "numbers", "report"] },
];

/// A word the file should be about, with what else would do.
#[derive(Debug, Clone)]
struct Want {
    word: String,
    stem: String,
    /// For words like "lease" ⇒ "leasing": the stem less a final "e".
    prefix: String,
    strong: HashSet<String>,
    loose: HashSet<String>,
    /// Neighbours in macOS's word model.
    near: HashSet<String>,
}

/// Lowercase, a plural or possessive "s" taken off.
fn stem(w: &str) -> String {
    let w = w.to_lowercase();
    let w = w.strip_suffix("'s").unwrap_or(&w);
    for (suf, rep) in [("ies", "y"), ("sses", "ss"), ("xes", "x"), ("ches", "ch"), ("shes", "sh")] {
        if w.len() > suf.len() + 2 && w.ends_with(suf) {
            return format!("{}{}", &w[..w.len() - suf.len()], rep);
        }
    }
    if w.len() > 3 && w.ends_with('s') && !w.ends_with("ss") && !w.ends_with("us") && !w.ends_with("is") {
        return w[..w.len() - 1].to_string();
    }
    w.to_string()
}

static NEAR: Mutex<Option<HashMap<String, Vec<String>>>> = Mutex::new(None);

fn neighbours(word: &str) -> Vec<String> {
    if word.len() < 3 || !word.chars().all(|c| c.is_ascii_alphabetic()) {
        return Vec::new();
    }
    if let Some(v) = NEAR.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|m| m.get(word)) {
        return v.clone();
    }
    let found: Vec<String> = crate::semantic::similar_words(word, 10)
        .into_iter()
        .map(|w| w.to_lowercase())
        .filter(|w| w.len() >= 3 && w.chars().all(|c| c.is_alphabetic()))
        .take(6)
        .collect();
    let mut slot = NEAR.lock().unwrap_or_else(|e| e.into_inner());
    slot.get_or_insert_with(HashMap::new).insert(word.to_string(), found.clone());
    found
}

impl Want {
    fn new(word: &str, use_model: bool) -> Want {
        let word = word.to_lowercase();
        let s = stem(&word);
        let mut strong = HashSet::new();
        let mut loose = HashSet::new();
        for g in GROUPS {
            if g.core.iter().any(|c| stem(c) == s) {
                strong.extend(g.core.iter().map(|c| stem(c)));
                loose.extend(g.loose.iter().map(|c| stem(c)));
            } else if g.loose.iter().any(|c| stem(c) == s) {
                loose.extend(g.core.iter().map(|c| stem(c)));
            }
        }
        let near: HashSet<String> = if use_model { neighbours(&s).iter().map(|w| stem(w)).collect() } else { HashSet::new() };
        for set in [&mut strong, &mut loose] {
            set.remove(&s);
        }
        let prefix = if s.len() >= 5 && s.ends_with('e') { s[..s.len() - 1].to_string() } else { s.clone() };
        Want { word, stem: s, prefix, strong, loose, near }
    }

    /// How well one token (lowercase) of a name or folder fits.
    fn token(&self, tok: &str) -> (f32, bool) {
        let ts = stem(tok);
        if ts == self.stem {
            return (1.0, false);
        }
        if self.prefix.len() >= 4 && tok.starts_with(&self.prefix) {
            return (0.85, false);
        }
        if self.strong.contains(&ts) {
            return (0.7, true);
        }
        if self.near.contains(&ts) {
            return (0.45, true);
        }
        if self.loose.contains(&ts) {
            return (0.4, true);
        }
        (0.0, false)
    }

    /// Best fit among tokens, and the token if it wasn't the word itself.
    fn best(&self, toks: &[String]) -> (f32, Option<String>) {
        let mut best = (0.0f32, None);
        for t in toks {
            let (s, related) = self.token(t);
            if s > best.0 {
                best = (s, related.then(|| t.clone()));
            }
        }
        best
    }

    /// Related words worth looking for in file text: the strong ones, then
    /// the model's neighbours.
    fn text_terms(&self) -> Vec<String> {
        let mut v: Vec<String> = self.strong.iter().filter(|w| w.len() >= 4).cloned().collect();
        v.sort();
        v.truncate(10);
        let mut near: Vec<String> = self.near.iter().filter(|w| w.len() >= 4 && !v.contains(w)).cloned().collect();
        near.sort();
        v.extend(near.into_iter().take(5));
        v
    }
}

/// The words in a name: split at punctuation, case changes and digits
/// ("CS101_LectureNotes" ⇒ cs, 101, lecture, notes).
fn tokens(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut prev: Option<char> = None;
    for c in s.chars() {
        if !c.is_alphanumeric() {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur).to_lowercase());
            }
            prev = None;
            continue;
        }
        if let Some(p) = prev {
            let split = (p.is_lowercase() && c.is_uppercase()) || (p.is_alphabetic() != c.is_alphabetic());
            if split && !cur.is_empty() {
                out.push(std::mem::take(&mut cur).to_lowercase());
            }
        }
        cur.push(c);
        prev = Some(c);
    }
    if !cur.is_empty() {
        out.push(cur.to_lowercase());
    }
    out
}

// ── Spotlight ───────────────────────────────────────────────

/// Keeps a value safe inside a Spotlight string: letters, digits and a few
/// marks; quotes, backslashes and wildcards are dropped.
fn lit(s: &str) -> String {
    s.chars().filter(|c| c.is_alphanumeric() || " .-_/:@&+#".contains(*c)).collect()
}

fn iso(t: i64) -> String {
    let d = time::OffsetDateTime::from_unix_timestamp(t.clamp(0, 4_102_444_800)).unwrap_or(time::OffsetDateTime::UNIX_EPOCH);
    format!(
        "$time.iso({:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z)",
        d.year(),
        d.month() as u8,
        d.day(),
        d.hour(),
        d.minute(),
        d.second()
    )
}

fn any_of(parts: Vec<String>) -> Option<String> {
    match parts.len() {
        0 => None,
        1 => parts.into_iter().next(),
        _ => Some(format!("({})", parts.join(" || "))),
    }
}

/// The Spotlight attributes holding the date a field means.
fn date_attrs(field: &str) -> &'static [&'static str] {
    match field {
        "added" => &["kMDItemDateAdded"],
        "modified" => &["kMDItemFSContentChangeDate"],
        // A photo's "taken" date is its content creation date.
        "created" => &["kMDItemFSCreationDate", "kMDItemContentCreationDate"],
        "opened" => &["kMDItemLastUsedDate"],
        // A downloaded file is created when it arrives, and keeps that date
        // when moved; in Downloads, its date added says the same.
        "downloaded" => &["kMDItemDownloadedDate", "kMDItemFSCreationDate", "kMDItemDateAdded"],
        // A new file's content date is when it was made; a copied,
        // moved or downloaded one's date added is when it arrived.
        _ => &["kMDItemFSContentChangeDate", "kMDItemDateAdded"],
    }
}

/// The kind and extension test, if any.
fn kind_clause(f: &Filter) -> Option<String> {
    let mut parts = Vec::new();
    for k in f.kinds.iter().filter_map(|k| kind(k)) {
        for uti in k.1 {
            parts.push(format!("kMDItemContentTypeTree == \"{uti}\""));
        }
        // Kinds Spotlight has no type for, and plain text, go by extension.
        if k.1.is_empty() || k.0 == "text" {
            for e in k.2 {
                parts.push(format!("kMDItemFSName == \"*.{e}\"c"));
            }
        }
    }
    for e in &f.exts {
        let e = lit(e).replace(' ', "");
        if !e.is_empty() {
            parts.push(format!("kMDItemFSName == \"*.{e}\"c"));
        }
    }
    any_of(parts)
}

/// Everything in the filter Spotlight can test, except where it came from.
fn base_clauses(f: &Filter, now: i64) -> Vec<String> {
    let mut c = Vec::new();
    if let Some(k) = kind_clause(f) {
        c.push(k);
    }
    if let Some(d) = &f.date {
        let lo = d.from - d.fuzz.max(0);
        let hi = (d.to + d.fuzz.max(0)).min(now + 3600);
        // InRange is a third the time of `a >= x && a < y` on this Mac.
        let parts = date_attrs(&d.field).iter().map(|a| format!("InRange({a},{},{})", iso(lo), iso(hi - 1))).collect();
        if let Some(p) = any_of(parts) {
            c.push(p);
        }
    }
    if let Some(n) = f.size_min {
        c.push(format!("kMDItemFSSize >= {n}"));
    }
    if let Some(n) = f.size_max {
        c.push(format!("kMDItemFSSize <= {n}"));
    }
    if f.screenshot {
        c.push(
            "(kMDItemIsScreenCapture == 1 || kMDItemFSName == \"Screenshot*\"c || kMDItemFSName == \"Screen Shot*\"c \
             || kMDItemFSName == \"Screen Recording*\"c || kMDItemFSName == \"CleanShot*\"c)"
                .into(),
        );
    }
    if f.opened && f.date.is_none() {
        c.push(format!("kMDItemLastUsedDate >= {}", iso(978_307_200)));
    }
    c
}

/// A source's needles, for Spotlight.
fn source_clause(s: &Source) -> Option<String> {
    let mut parts = Vec::new();
    for n in s.needles.iter().map(|n| lit(n)).filter(|n| n.len() >= 2) {
        parts.push(format!("kMDItemWhereFroms == \"*{n}*\"cd"));
        parts.push(format!("kMDItemFSName == \"*{n}*\"cd"));
        parts.push(format!("kMDItemAcquisitionModel == \"*{n}*\"cd"));
    }
    any_of(parts)
}

fn join(c: &[String]) -> String {
    if c.is_empty() {
        // Everything (in the folders asked about).
        "kMDItemFSName == \"*\"".into()
    } else {
        c.join(" && ")
    }
}

/// The paths a query finds in `scopes`, at most `cap` (and whether there
/// were more).
fn mdfind(query: &str, scopes: &[PathBuf], cap: usize) -> (Vec<String>, bool) {
    if scopes.is_empty() {
        return (Vec::new(), false);
    }
    let mut cmd = Command::new("/usr/bin/mdfind");
    cmd.arg("-0");
    for s in scopes {
        cmd.arg("-onlyin").arg(s);
    }
    cmd.arg(query).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    let Ok(mut child) = cmd.spawn() else { return (Vec::new(), false) };
    let Some(mut out) = child.stdout.take() else { return (Vec::new(), false) };
    let mut paths = Vec::new();
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = vec![0u8; 1 << 16];
    let mut capped = false;
    'read: loop {
        let n = match out.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        buf.extend_from_slice(&chunk[..n]);
        let mut start = 0;
        while let Some(i) = buf[start..].iter().position(|&b| b == 0) {
            let p = String::from_utf8_lossy(&buf[start..start + i]).into_owned();
            start += i + 1;
            if !p.is_empty() {
                paths.push(p);
                if paths.len() >= cap {
                    capped = true;
                    break 'read;
                }
            }
        }
        buf.drain(..start);
    }
    if capped {
        let _ = child.kill();
    }
    let _ = child.wait();
    (paths, capped)
}

/// Whether Spotlight indexes the home folder, checked now and then.
fn spotlight_on(home: &Path) -> bool {
    static STATE: Mutex<Option<(bool, Instant)>> = Mutex::new(None);
    let mut s = STATE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((on, at)) = *s {
        if at.elapsed() < Duration::from_secs(300) {
            return on;
        }
    }
    // The home folder's own folders: a query that finds few things answers
    // at once (Spotlight hands results over only when it has them all).
    let scopes = [home.to_path_buf()];
    let q = "kMDItemFSName == \"Desktop\" || kMDItemFSName == \"Downloads\" || kMDItemFSName == \"Documents\"";
    let on = !mdfind(q, &scopes, 50).0.is_empty();
    *s = Some((on, Instant::now()));
    on
}

// ── Which files count ───────────────────────────────────────

/// Folders of things nobody looks for by description: dependencies, build
/// output, caches.
const NOISE_DIRS: &[&str] = &[
    "node_modules", "bower_components", "__pycache__", "site-packages", "dist-packages", "DerivedData", "Pods",
    "Carthage", "__MACOSX", "Caches", "cache", "venv", "CachedData", "GPUCache", "Code Cache", "tmp",
];
/// Folders that are really one document or app: their insides don't count.
const PACKAGE_EXTS: &[&str] = &[
    "app", "bundle", "framework", "photoslibrary", "musiclibrary", "imovielibrary", "fcpbundle", "tvlibrary",
    "sparsebundle", "pkg", "rtfd", "xcassets", "lproj", "logicx", "band", "xcodeproj", "xcworkspace", "plugin",
    "appex", "kext", "photosLibrary",
];

/// iCloud Drive, below the home folder.
const ICLOUD: &str = "Library/Mobile Documents/com~apple~CloudDocs";
/// The user's own folders, below the home folder.
const USER_DIRS: &[&str] = &["Desktop", "Documents", "Downloads", "Pictures", "Movies", "Music"];

fn icloud(home: &Path) -> PathBuf {
    home.join(ICLOUD)
}

/// A path to leave out: hidden, inside Library (bar iCloud Drive) or a
/// package, or in a dependency, build or cache folder. Below `roots` the
/// user asked for (and the roots themselves) only the folders' own names
/// count.
fn noisy(path: &str, home: &Path, roots: &[PathBuf]) -> bool {
    // String work, not Path: this runs on thousands of paths per search.
    let under = |base: &str| path.strip_prefix(base).and_then(|r| r.strip_prefix('/'));
    let root = roots.iter().filter_map(|r| r.to_str()).filter(|r| under(r).is_some()).max_by_key(|r| r.len());
    let rel: &str = if let Some(r) = root.and_then(under) {
        r
    } else if let Some(r) = home.to_str().and_then(under) {
        if let Some(ic) = r.strip_prefix(ICLOUD).and_then(|x| x.strip_prefix('/')) {
            ic
        } else if r == "Library" || r.starts_with("Library/") {
            return true;
        } else {
            r
        }
    } else if let Some(r) = path.strip_prefix("/Applications/") {
        // Apps themselves, not what's inside them.
        return r.contains('/');
    } else {
        return true;
    };
    let mut comps = rel.split('/').peekable();
    while let Some(c) = comps.next() {
        if c.starts_with('.') || NOISE_DIRS.contains(&c) {
            return true;
        }
        let Some(next) = comps.peek() else { break };
        if let Some((_, ext)) = c.rsplit_once('.') {
            if PACKAGE_EXTS.iter().any(|x| x.eq_ignore_ascii_case(ext)) {
                return true;
            }
        }
        if (c == "target" || c == "build") && ["debug", "release", "intermediates"].contains(next) {
            return true;
        }
    }
    false
}

/// The folders searched when none was named: the home folder's own (not
/// Library), and iCloud Drive.
fn default_scopes(home: &Path, f: &Filter) -> Vec<PathBuf> {
    let mut v = Vec::new();
    if let Ok(rd) = std::fs::read_dir(home) {
        for e in rd.flatten() {
            let name = e.file_name();
            let name = name.to_string_lossy();
            if name.starts_with('.') || name == "Library" {
                continue;
            }
            if e.file_type().is_ok_and(|t| t.is_dir()) {
                v.push(e.path());
            }
        }
    }
    let ic = icloud(home);
    if ic.is_dir() {
        v.push(ic);
    }
    if f.kinds.iter().any(|k| k == "app" || k == "installer") {
        v.push(PathBuf::from("/Applications"));
    }
    v.sort();
    v
}

fn expand(home: &Path, p: &str) -> PathBuf {
    if p == "~" {
        home.to_path_buf()
    } else if let Some(r) = p.strip_prefix("~/") {
        home.join(r)
    } else {
        PathBuf::from(p)
    }
}

/// The path below the home folder, if it's in it.
fn below_home<'a>(p: &'a Path, home: &Path) -> Option<&'a str> {
    p.to_str()?.strip_prefix(home.to_str()?)?.strip_prefix('/')
}

/// Near the top of the user's own folders (Downloads, Documents/School…):
/// more likely the one meant than a file deep in a project.
fn in_user_dir(p: &Path, home: &Path) -> bool {
    let Some(rel) = below_home(p, home) else { return false };
    USER_DIRS
        .iter()
        .chain(std::iter::once(&ICLOUD))
        .find_map(|d| rel.strip_prefix(d).and_then(|r| r.strip_prefix('/')))
        .is_some_and(|rest| rest.split('/').count() <= 3)
}

/// Folders below the home folder.
fn depth(p: &Path, home: &Path) -> usize {
    below_home(p, home).map(|r| r.split('/').count().saturating_sub(1)).unwrap_or(4)
}

/// Folders whose matches are never folded away.
fn user_root(dir: &Path, home: &Path) -> bool {
    dir == home || below_home(dir, home).is_some_and(|r| USER_DIRS.contains(&r) || r == ICLOUD)
}

// ── Reading a candidate ─────────────────────────────────────

struct Cand {
    entry: FileEntry,
    path: PathBuf,
    /// Where it was downloaded from (file address, then page address).
    urls: Vec<String>,
    /// The app that downloaded or saved it (quarantine stamp).
    agent: String,
    /// When it was downloaded (quarantine stamp); 0 if unknown.
    dl: u64,
    /// Per wanted word: Spotlight found the word / a related word inside.
    text_exact: Vec<bool>,
    text_related: Vec<bool>,
}

#[cfg(target_os = "macos")]
fn xattr(path: &Path, name: &std::ffi::CStr) -> Option<Vec<u8>> {
    use std::os::unix::ffi::OsStrExt;
    let cp = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut buf = vec![0u8; 4096];
    let n = unsafe { libc::getxattr(cp.as_ptr(), name.as_ptr(), buf.as_mut_ptr() as *mut _, buf.len(), 0, libc::XATTR_NOFOLLOW) };
    if n <= 0 {
        return None;
    }
    buf.truncate(n as usize);
    Some(buf)
}

#[cfg(not(target_os = "macos"))]
fn xattr(_: &Path, _: &std::ffi::CStr) -> Option<Vec<u8>> {
    None
}

/// Apps whose quarantine stamp means the file came from someone else:
/// browsers, and apps people send files through. (Preview, Quick Look and
/// the like stamp files too.)
const DOWNLOADERS: &[&str] = &[
    "Google Chrome", "Chrome", "Safari", "Firefox", "Arc", "Microsoft Edge", "Brave Browser", "Opera", "Vivaldi",
    "Orion", "Zen", "Dia", "WhatsApp", "Telegram", "Slack", "Discord", "Mail", "Microsoft Teams",
    "Microsoft Outlook", "Messages", "LocalSend", "Signal", "zoom.us", "Zoom", "Skype", "Spark", "Airmail",
    "Thunderbird", "sharingd", "AirDrop", "Dropbox", "Google Drive", "OneDrive", "Transmission", "qBittorrent",
];
/// Downloaders worth naming (browsers aren't: the site says more).
const NAMED: &[&str] = &[
    "WhatsApp", "Telegram", "Slack", "Discord", "Mail", "Microsoft Teams", "Microsoft Outlook", "Messages",
    "LocalSend", "Signal", "zoom.us", "Zoom", "Skype", "Spark", "Airmail", "Thunderbird", "Dropbox", "Google Drive",
    "OneDrive", "Transmission", "qBittorrent",
];

impl Cand {
    /// It came from the internet or another person, by its own stamps.
    fn downloaded(&self) -> bool {
        !self.urls.is_empty() || DOWNLOADERS.iter().any(|a| a.eq_ignore_ascii_case(&self.agent))
    }
}

/// "0081;6b072295;Chrome;UUID" ⇒ (when, app).
fn parse_quarantine(raw: &[u8]) -> (u64, String) {
    let s = String::from_utf8_lossy(raw);
    let mut it = s.split(';');
    let _flags = it.next();
    let when = it.next().and_then(|h| u64::from_str_radix(h.trim(), 16).ok()).unwrap_or(0);
    let agent = it.next().unwrap_or("").trim().to_string();
    (when, agent)
}

fn read_cand(path: &Path, words: usize) -> Option<Cand> {
    let entry = get_file_entry(path)?;
    let urls = xattr(path, c"com.apple.metadata:kMDItemWhereFroms")
        .and_then(|raw| plist::Value::from_reader(std::io::Cursor::new(raw)).ok())
        .map(|v| match v {
            plist::Value::Array(a) => a.into_iter().filter_map(|x| x.into_string()).collect(),
            plist::Value::String(s) => vec![s],
            _ => Vec::new(),
        })
        .unwrap_or_default();
    let (dl, agent) = xattr(path, c"com.apple.quarantine").map(|q| parse_quarantine(&q)).unwrap_or((0, String::new()));
    Some(Cand { entry, path: path.to_path_buf(), urls, agent, dl, text_exact: vec![false; words], text_related: vec![false; words] })
}

/// Reads candidates on a few threads (each is a handful of system calls).
fn read_all(paths: Vec<String>, words: usize) -> Vec<Cand> {
    if paths.len() < 600 {
        return paths.iter().filter_map(|p| read_cand(Path::new(p), words)).collect();
    }
    let n = 4;
    let size = paths.len().div_ceil(n);
    std::thread::scope(|s| {
        let handles: Vec<_> = paths
            .chunks(size)
            .map(|chunk| s.spawn(move || chunk.iter().filter_map(|p| read_cand(Path::new(p), words)).collect::<Vec<_>>()))
            .collect();
        handles.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect()
    })
}

/// "https://www.canvas.uni.edu/files/1/download" ⇒ "canvas.uni.edu".
fn host(url: &str) -> Option<String> {
    let rest = url.split_once("://")?.1;
    let h = rest.split(['/', '?', '#']).next()?.rsplit('@').next()?.split(':').next()?;
    let h = h.strip_prefix("www.").unwrap_or(h);
    (!h.is_empty()).then(|| h.to_lowercase())
}

/// The site to show: the page it was downloaded from if known (people know
/// the site, not its file servers), else the file's own address.
fn shown_from(c: &Cand) -> Option<String> {
    c.urls.get(1).and_then(|u| host(u)).or_else(|| c.urls.first().and_then(|u| host(u))).or_else(|| {
        let a = c.agent.as_str();
        if a == "sharingd" || a == "AirDrop" {
            Some("AirDrop".into())
        } else {
            NAMED.iter().find(|n| n.eq_ignore_ascii_case(a)).map(|n| n.to_string())
        }
    })
}

/// Words in where it came from: site names and address words.
fn source_tokens(c: &Cand) -> Vec<String> {
    const SKIP: &[&str] = &["com", "org", "net", "edu", "io", "co", "in", "uk", "www", "https", "http", "html", "php", "download", "files", "file"];
    let mut v = Vec::new();
    for u in c.urls.iter().take(2) {
        for t in tokens(u).into_iter().take(16) {
            if t.len() >= 2 && !SKIP.contains(&t.as_str()) && !t.chars().all(|c| c.is_ascii_digit()) {
                v.push(t);
            }
        }
    }
    if !c.agent.is_empty() {
        v.extend(tokens(&c.agent));
    }
    v
}

// ── Ranking ─────────────────────────────────────────────────

fn now_secs() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// The dates a field means for this file, with the label to show.
fn dates_for(field: &str, c: &Cand, home: &Path) -> Vec<(&'static str, u64)> {
    let e = &c.entry;
    let downloaded = if c.dl > 0 && c.downloaded() {
        c.dl
    } else if c.path.starts_with(home.join("Downloads")) && e.added > 0 {
        e.added
    } else {
        e.created
    };
    match field {
        "added" => vec![("added", e.added)],
        "modified" => vec![("modified", e.modified)],
        "created" => vec![("created", e.created)],
        "opened" => vec![("opened", e.opened)],
        "downloaded" => vec![("downloaded", downloaded)],
        // In order of preference when several fit equally well: a
        // screenshot was created, not "modified".
        _ if c.downloaded() => vec![("downloaded", downloaded), ("created", e.created), ("modified", e.modified)],
        _ => vec![("created", e.created), ("added", e.added), ("modified", e.modified)],
    }
}

/// 1 inside the range, falling to 0 at `fuzz` outside it.
fn closeness(t: u64, d: &DateRange) -> f32 {
    if t == 0 {
        return 0.0;
    }
    let t = t as i64;
    let off = if t < d.from { d.from - t } else if t >= d.to { t - d.to + 1 } else { 0 };
    if off == 0 {
        1.0
    } else if d.fuzz > 0 && off < d.fuzz {
        0.7 * (1.0 - off as f32 / d.fuzz as f32)
    } else {
        0.0
    }
}

struct Scored {
    cand: Cand,
    score: f32,
    topic: f32,
    when: Option<(&'static str, u64)>,
    why: Option<Why>,
    /// The date to sort "newest"/"oldest" by.
    at: u64,
}

fn score(c: Cand, f: &Filter, wants: &[Want], home: &Path, now: i64, crowd: usize) -> Scored {
    let e = &c.entry;
    // ── What it's about ──
    let mut topic = 0.0f32;
    let mut why: Option<(f32, Why)> = None;
    if !wants.is_empty() {
        let stem_name = Path::new(&e.name).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
        let name_toks = tokens(&stem_name);
        let name_low = stem_name.to_lowercase();
        let rel = c.path.parent().and_then(|p| p.strip_prefix(home).ok().map(Path::to_path_buf)).unwrap_or_default();
        let folder_toks: Vec<String> = rel
            .components()
            .rev()
            .take(3)
            .flat_map(|comp| tokens(&comp.as_os_str().to_string_lossy()))
            .collect();
        let src_toks = source_tokens(&c);
        let mut sum = 0.0;
        for (i, w) in wants.iter().enumerate() {
            let mut best = (0.0f32, Why { place: "name", term: None });
            let mut take = |s: f32, why: Why| {
                if s > best.0 {
                    best = (s, why);
                }
            };
            let (s, t) = w.best(&name_toks);
            take(s, Why { place: "name", term: t });
            if w.word.len() >= 4 && name_low.contains(&w.word) {
                take(0.8, Why { place: "name", term: None });
            }
            let (s, t) = w.best(&folder_toks);
            take(s * 0.75, Why { place: "folder", term: t });
            let (s, t) = w.best(&src_toks);
            take(s * 0.65, Why { place: "source", term: t });
            if c.text_exact.get(i).copied().unwrap_or(false) {
                take(0.6, Why { place: "text", term: Some(w.word.clone()) });
            }
            if c.text_related.get(i).copied().unwrap_or(false) {
                take(0.35, Why { place: "text", term: None });
            }
            sum += best.0;
            if best.0 > 0.0 && why.as_ref().is_none_or(|(s, _)| best.0 > *s) {
                why = Some(best);
            }
        }
        topic = sum / wants.len() as f32;
    }

    // ── When ──
    let mut when = None;
    let mut ts = 0.0f32;
    if let Some(d) = &f.date {
        for (label, t) in dates_for(&d.field, &c, home) {
            let s = closeness(t, d);
            if s > ts {
                ts = s;
                when = Some((label, t));
            }
        }
        if when.is_none() {
            // Spotlight matched a date not read here (a photo's "taken"
            // date, say): trust it.
            ts = 0.5;
        }
    }
    if when.is_none() {
        when = if f.downloaded && c.downloaded() {
            dates_for("downloaded", &c, home).into_iter().next()
        } else if f.opened && e.opened > 0 {
            Some(("opened", e.opened))
        } else if e.added > e.modified && e.added > 0 {
            Some(("added", e.added))
        } else {
            Some(("modified", e.modified))
        };
    }
    let latest = e.modified.max(e.added).max(e.opened);
    let age_days = (now - latest as i64).max(0) as f32 / 86_400.0;
    let recency = (-age_days / 60.0).exp();

    let mut s = 0.0;
    if !wants.is_empty() {
        s += 2.2 * topic;
    }
    if f.date.is_some() {
        s += 0.8 * ts;
    }
    // Nothing said about what or when: the latest first, mostly.
    s += if wants.is_empty() && f.date.is_none() { 1.0 } else { 0.35 } * recency;
    if e.opened > 0 {
        s += 0.12;
    }
    if c.downloaded() {
        s += 0.08;
    }
    if in_user_dir(&c.path, home) {
        s += 0.2;
    }
    s -= (0.04 * depth(&c.path, home).saturating_sub(3) as f32).min(0.2);
    if f.downloaded && c.path.starts_with(home.join("Downloads")) {
        s += 0.05;
    }
    // Lots of matches in one project folder: a burst of exports or renders.
    // (Downloads and the like are full of files by nature.)
    if crowd > 4 && !c.path.parent().is_some_and(|d| user_root(d, home)) {
        s -= (0.1 * (crowd as f32 / 4.0).ln()).min(0.5);
    }
    let at = when.map(|w| w.1).unwrap_or(latest);
    Scored { cand: c, score: s, topic, when, why: why.map(|w| w.1), at }
}

// ── Walking folders (no Spotlight) ──────────────────────────

fn ext_kind(ext: &str, is_dir: bool) -> Vec<&'static str> {
    if is_dir && ext.is_empty() {
        return vec!["folder"];
    }
    KINDS.iter().filter(|k| k.2.contains(&ext)).map(|k| k.0).collect()
}

/// The filter's own test, for files Spotlight didn't vouch for.
fn fits(c: &Cand, f: &Filter, wants: &[Want], home: &Path, constrained: bool) -> bool {
    let e = &c.entry;
    if !f.kinds.is_empty() || !f.exts.is_empty() {
        let kinds = ext_kind(&e.ext, e.is_dir);
        let k_ok = f.kinds.iter().any(|k| kinds.contains(&k.as_str()));
        let e_ok = f.exts.iter().any(|x| x.eq_ignore_ascii_case(&e.ext));
        if !k_ok && !e_ok {
            return false;
        }
    }
    if f.size_min.is_some_and(|n| e.size < n) || f.size_max.is_some_and(|n| e.is_dir || e.size > n) {
        return false;
    }
    if let Some(d) = &f.date {
        if !dates_for(&d.field, c, home).iter().any(|(_, t)| closeness(*t, d) > 0.0) {
            return false;
        }
    }
    if f.screenshot {
        let n = e.name.to_lowercase();
        if !["screenshot", "screen shot", "screen recording", "cleanshot"].iter().any(|p| n.starts_with(p)) {
            return false;
        }
    }
    if f.opened && e.opened == 0 {
        return false;
    }
    if !constrained && !wants.is_empty() {
        let toks = tokens(&e.name);
        if !wants.iter().any(|w| w.best(&toks).0 >= 0.4 || (w.word.len() >= 4 && e.name.to_lowercase().contains(&w.word))) {
            return false;
        }
    }
    true
}

/// Walks `roots` for at most `budget`, returning the paths of the files
/// that fit, and whether it ran out of time.
fn walk(roots: &[PathBuf], f: &Filter, wants: &[Want], home: &Path, constrained: bool, budget: Duration) -> (Vec<Cand>, bool) {
    let start = Instant::now();
    let mut out = Vec::new();
    let mut stack: Vec<(PathBuf, usize)> = roots.iter().map(|r| (r.clone(), 0)).collect();
    let mut seen = 0usize;
    while let Some((dir, depth)) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            seen += 1;
            if seen % 512 == 0 && start.elapsed() > budget {
                return (out, true);
            }
            let name = e.file_name();
            let name = name.to_string_lossy();
            if name.starts_with('.') || NOISE_DIRS.contains(&name.as_ref()) {
                continue;
            }
            let Ok(ft) = e.file_type() else { continue };
            let path = e.path();
            let package = ft.is_dir()
                && Path::new(name.as_ref())
                    .extension()
                    .and_then(|x| x.to_str())
                    .is_some_and(|x| PACKAGE_EXTS.iter().any(|p| p.eq_ignore_ascii_case(x)));
            if ft.is_dir() && !package {
                if depth < 10 {
                    stack.push((path.clone(), depth + 1));
                }
                if !f.kinds.iter().any(|k| k == "folder") {
                    continue;
                }
            }
            if let Some(c) = read_cand(&path, wants.len()) {
                if fits(&c, f, wants, home, constrained) && from_ok(&c, f, home) {
                    out.push(c);
                }
            }
        }
    }
    (out, false)
}

/// The downloaded and where-from tests, read from the file itself.
fn from_ok(c: &Cand, f: &Filter, home: &Path) -> bool {
    if f.downloaded && !c.downloaded() && !c.path.starts_with(home.join("Downloads")) {
        return false;
    }
    for s in &f.sources {
        let path = c.path.to_string_lossy().to_lowercase();
        let hay: Vec<String> = c.urls.iter().map(|u| u.to_lowercase()).collect();
        let needle_ok = s.needles.iter().any(|n| {
            let n = n.to_lowercase();
            hay.iter().any(|u| u.contains(&n)) || path.contains(&n)
        });
        let agent_ok = s.agents.iter().any(|a| c.agent.eq_ignore_ascii_case(a));
        let dir_ok = s.dirs.iter().any(|d| c.path.starts_with(expand(home, d)));
        if !needle_ok && !agent_ok && !dir_ok {
            return false;
        }
    }
    true
}

// ── Ranking many ────────────────────────────────────────────

fn crowd_of<'a>(paths: impl Iterator<Item = &'a Path>) -> HashMap<PathBuf, usize> {
    let mut m: HashMap<PathBuf, usize> = HashMap::new();
    for p in paths {
        if let Some(d) = p.parent() {
            *m.entry(d.to_path_buf()).or_default() += 1;
        }
    }
    m
}

/// Too many to read in full: rank them by what one stat and the path say
/// (the words in the name and folder, the text matches, where it is, the
/// date and size) and keep the best `PREREAD`. Also returns, when there are
/// no words (so every candidate is a match), how many each folder lost.
#[allow(clippy::too_many_arguments)]
fn prerank(
    pool: Vec<String>,
    f: &Filter,
    wants: &[Want],
    home: &Path,
    crowd: &HashMap<PathBuf, usize>,
    exact: &[HashSet<String>],
    related: &[HashSet<String>],
    now: i64,
) -> (Vec<String>, HashMap<PathBuf, usize>) {
    let secs = |t: std::io::Result<SystemTime>| t.ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs());
    let mut ranked: Vec<(f32, u64, u64, String)> = pool
        .into_iter()
        .map(|p| {
            let path = Path::new(&p);
            let (size, date) = std::fs::symlink_metadata(path).map(|m| (m.len(), secs(m.modified()).max(secs(m.created())))).unwrap_or((0, 0));
            let mut s = 0.0f32;
            if !wants.is_empty() {
                let stem = path.file_stem().map(|x| x.to_string_lossy().into_owned()).unwrap_or_default();
                let name = tokens(&stem);
                let folder: Vec<String> = path
                    .parent()
                    .and_then(|d| d.strip_prefix(home).ok())
                    .map(|r| r.components().rev().take(3).flat_map(|c| tokens(&c.as_os_str().to_string_lossy())).collect())
                    .unwrap_or_default();
                let mut sum = 0.0;
                for (i, w) in wants.iter().enumerate() {
                    let mut b = w.best(&name).0.max(w.best(&folder).0 * 0.75);
                    if exact[i].contains(&p) {
                        b = b.max(0.6);
                    } else if related[i].contains(&p) {
                        b = b.max(0.35);
                    }
                    sum += b;
                }
                s += 2.2 * sum / wants.len() as f32;
            }
            if let Some(d) = &f.date {
                s += 0.8 * closeness(date, d);
            }
            let weight = if wants.is_empty() && f.date.is_none() { 1.0 } else { 0.35 };
            s += weight * (-((now - date as i64).max(0) as f32 / 86_400.0) / 60.0).exp();
            if in_user_dir(path, home) {
                s += 0.2;
            }
            s -= (0.04 * depth(path, home).saturating_sub(3) as f32).min(0.2);
            let n = path.parent().and_then(|d| crowd.get(d)).copied().unwrap_or(1);
            if n > 4 && !path.parent().is_some_and(|d| user_root(d, home)) {
                s -= (0.1 * (n as f32 / 4.0).ln()).min(0.5);
            }
            (s, date, size, p)
        })
        .collect();
    match f.sort.as_deref() {
        Some("newest") => ranked.sort_by(|a, b| b.1.cmp(&a.1)),
        Some("oldest") => ranked.sort_by(|a, b| a.1.cmp(&b.1)),
        Some("largest") => ranked.sort_by(|a, b| b.2.cmp(&a.2)),
        Some("smallest") => ranked.sort_by(|a, b| a.2.cmp(&b.2)),
        _ => ranked.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal)),
    }
    let mut gone: HashMap<PathBuf, usize> = HashMap::new();
    let rest = ranked.split_off(PREREAD.min(ranked.len()));
    if wants.is_empty() {
        for (_, _, _, p) in &rest {
            if let Some(d) = Path::new(p).parent() {
                *gone.entry(d.to_path_buf()).or_default() += 1;
            }
        }
    }
    (ranked.into_iter().map(|r| r.3).collect(), gone)
}

/// Loads the word model and checks Spotlight ahead of the first search.
#[command]
pub async fn smart_find_warm() -> Result<(), String> {
    blocking(|| {
        let home = dirs::home_dir().ok_or("no home folder")?;
        spotlight_on(&home);
        let _ = neighbours("file");
        Ok(())
    })
    .await
}

// ── The search ──────────────────────────────────────────────

/// Bumped by every search, so one overtaken by the next stops early.
static GENERATION: AtomicU64 = AtomicU64::new(0);

const MAIN_CAP: usize = 12_000;
/// Files read in full (dates, where from) per search; more are first
/// ranked by their path and one stat.
const PREREAD: usize = 900;
const WORD_CAP: usize = 3_000;
const MAX_HITS: usize = 100;
const MAX_OTHERS: usize = 40;
/// A folder with more matches than this is folded to its best few…
const CROWDED: usize = 12;
/// …this many.
const FOLD_TO: usize = 3;

enum Role {
    /// Candidates.
    Main,
    /// Candidates that must also have been saved by one of these apps.
    Agent(Vec<String>),
    /// Word `i` (or a related word) is in the file's name.
    Name(usize),
    /// Word `i` is in the text.
    TextExact(usize),
    /// A word related to word `i` is in the text.
    TextRelated(usize),
}

struct Job {
    query: String,
    scopes: Vec<PathBuf>,
    cap: usize,
    role: Role,
}

pub fn run(f: Filter) -> Result<FindResult, String> {
    let started = Instant::now();
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let overtaken = || GENERATION.load(Ordering::SeqCst) != generation;
    let home = dirs::home_dir().ok_or("no home folder")?;
    let now = now_secs();

    let words: Vec<String> = {
        let mut seen = HashSet::new();
        f.words
            .iter()
            .map(|w| w.trim().to_lowercase())
            .filter(|w| !w.is_empty() && seen.insert(w.clone()))
            .take(5)
            .collect()
    };
    let wants: Vec<Want> = words.iter().map(|w| Want::new(w, true)).collect();

    // ── Where to look ──
    let explicit: Vec<PathBuf> = f.places.iter().map(|p| expand(&home, p)).filter(|p| p.is_dir()).collect();
    if !f.places.is_empty() && explicit.is_empty() {
        return Ok(FindResult { took_ms: started.elapsed().as_millis() as u64, ..Default::default() });
    }
    let mut scopes = if explicit.is_empty() { default_scopes(&home, &f) } else { explicit.clone() };
    let spotlight = spotlight_on(&home);
    let mut roots = explicit.clone();
    let folder_named = !f.folder_words.is_empty();
    if folder_named {
        // "in the physics folder": the folders with that name, then inside them.
        let mut dirs: Vec<PathBuf> = Vec::new();
        for w in f.folder_words.iter().map(|w| lit(w)).filter(|w| !w.is_empty()) {
            let found: Vec<String> = if spotlight {
                let q = format!("kMDItemContentTypeTree == \"public.folder\" && kMDItemFSName == \"*{w}*\"cd");
                mdfind(&q, &scopes, 400).0
            } else {
                let probe = Filter { kinds: vec!["folder".into()], ..Default::default() };
                let want = Want::new(&w, false);
                walk(&scopes, &probe, std::slice::from_ref(&want), &home, false, Duration::from_millis(800))
                    .0
                    .into_iter()
                    .map(|c| c.entry.path)
                    .collect()
            };
            dirs.extend(found.into_iter().filter(|p| !noisy(p, &home, &roots)).map(PathBuf::from));
        }
        // Outermost first; a folder inside another found one adds nothing.
        dirs.sort_by_key(|d| d.components().count());
        let mut kept: Vec<PathBuf> = Vec::new();
        for d in dirs {
            if !kept.iter().any(|k| d.starts_with(k)) {
                kept.push(d);
            }
            if kept.len() >= 25 {
                break;
            }
        }
        if kept.is_empty() {
            return Ok(FindResult { took_ms: started.elapsed().as_millis() as u64, walked: !spotlight, ..Default::default() });
        }
        scopes = kept.clone();
        roots = kept;
    }
    // Spotlight doesn't index the Trash or other hidden folders.
    let hidden_place = roots.iter().any(|r| r.components().any(|c| c.as_os_str().to_string_lossy().starts_with('.')));

    let base = base_clauses(&f, now);
    let constrained = !base.is_empty() || !roots.is_empty() || f.downloaded || !f.sources.is_empty();
    if !constrained && wants.is_empty() {
        return Ok(FindResult { took_ms: started.elapsed().as_millis() as u64, ..Default::default() });
    }

    let mut cands: Vec<Cand>;
    let partial;
    // Matches per folder (all that fit, not only those read).
    let crowd: HashMap<PathBuf, usize>;
    // Per folder: matches not read (only when every match fits; see prerank).
    let mut dropped: HashMap<PathBuf, usize> = HashMap::new();
    let walked = !spotlight || hidden_place;
    if walked {
        let (found, out_of_time) = walk(&scopes, &f, &wants, &home, constrained, Duration::from_millis(1500));
        cands = found;
        partial = out_of_time;
        crowd = crowd_of(cands.iter().map(|c| c.path.as_path()));
    } else {
        // ── Ask Spotlight ──
        let mut jobs: Vec<Job> = Vec::new();
        let src: Vec<String> = f.sources.iter().filter_map(source_clause).collect();
        let mut main = base.clone();
        main.extend(src.iter().cloned());
        let downloads = home.join("Downloads");
        let downloads_in_scope = scopes.iter().any(|s| downloads.starts_with(s) || s.starts_with(&downloads));
        if constrained {
            if f.downloaded {
                let mut a = main.clone();
                a.push("kMDItemWhereFroms == \"*\"".into());
                jobs.push(Job { query: join(&a), scopes: scopes.clone(), cap: MAIN_CAP, role: Role::Main });
                if downloads_in_scope {
                    let only: Vec<PathBuf> = if scopes.iter().any(|s| downloads.starts_with(s)) { vec![downloads.clone()] } else { scopes.iter().filter(|s| s.starts_with(&downloads)).cloned().collect() };
                    jobs.push(Job { query: join(&main), scopes: only, cap: MAIN_CAP, role: Role::Main });
                }
            } else {
                jobs.push(Job { query: join(&main), scopes: scopes.clone(), cap: MAIN_CAP, role: Role::Main });
            }
            // Sources with folders or apps of their own: everything there
            // came from them.
            for s in &f.sources {
                // Never other apps' data: macOS asks the user first.
                let dirs: Vec<PathBuf> = s
                    .dirs
                    .iter()
                    .map(|d| expand(&home, d))
                    .filter(|d| d.is_dir() && !d.starts_with(home.join("Library/Containers")) && !d.starts_with(home.join("Library/Group Containers")))
                    .collect();
                if !dirs.is_empty() {
                    for d in &dirs {
                        roots.push(d.clone());
                    }
                    jobs.push(Job { query: join(&base), scopes: dirs, cap: MAIN_CAP, role: Role::Main });
                }
                if !s.agents.is_empty() && downloads.is_dir() {
                    jobs.push(Job { query: join(&base), scopes: vec![downloads.clone()], cap: MAIN_CAP, role: Role::Agent(s.agents.clone()) });
                }
            }
        }
        // The words: in names, and in the text of documents.
        let text_ok = f.kinds.is_empty() || f.kinds.iter().any(|k| TEXT_KINDS.contains(&k.as_str()));
        let doc_types = if f.kinds.is_empty() && f.exts.is_empty() {
            any_of(DOC_TYPES.iter().map(|t| format!("kMDItemContentTypeTree == \"{t}\"")).collect())
        } else {
            None
        };
        for (i, w) in wants.iter().enumerate() {
            let safe = lit(&w.word);
            if safe.len() < 2 {
                continue;
            }
            // With other constraints the main query already has every file
            // that fits, and names are judged here; without, names find them.
            // Only the word itself is matched anywhere in a name: leading
            // wildcards are slow, so related words must start a word.
            if !constrained {
                let mut names = vec![format!("kMDItemFSName == \"*{safe}*\"cd")];
                let mut rel: Vec<&String> = w.strong.iter().filter(|x| x.len() >= 4).collect();
                rel.sort();
                names.extend(rel.into_iter().take(8).map(|x| format!("kMDItemFSName == \"{}*\"cdw", lit(x))));
                let mut q = main.clone();
                q.extend(any_of(names));
                if f.kinds.is_empty() {
                    q.push("kMDItemContentTypeTree != \"public.source-code\"".into());
                }
                jobs.push(Job { query: join(&q), scopes: scopes.clone(), cap: WORD_CAP, role: Role::Name(i) });
            }
            if text_ok && safe.len() >= 3 && safe.chars().all(|c| c.is_alphabetic()) {
                let mut q = main.clone();
                q.extend(doc_types.clone());
                q.push(format!("kMDItemTextContent == \"{}*\"cdw", lit(&w.prefix)));
                jobs.push(Job { query: join(&q), scopes: scopes.clone(), cap: WORD_CAP, role: Role::TextExact(i) });
                // Without other constraints this searches every document:
                // the closest few related words only.
                let mut terms = w.text_terms();
                if !constrained {
                    terms.retain(|t| w.strong.contains(t));
                    terms.truncate(5);
                }
                if let Some(rel) = any_of(terms.iter().map(|t| format!("kMDItemTextContent == \"{}*\"cdw", lit(t))).collect()) {
                    let mut q = main.clone();
                    q.extend(doc_types.clone());
                    q.push(rel);
                    jobs.push(Job { query: join(&q), scopes: scopes.clone(), cap: WORD_CAP, role: Role::TextRelated(i) });
                }
            }
        }

        #[cfg(debug_assertions)]
        let t_query = Instant::now();
        let results: Vec<(Vec<String>, bool)> = std::thread::scope(|s| {
            let hs: Vec<_> = jobs.iter().map(|j| s.spawn(move || mdfind(&j.query, &j.scopes, j.cap))).collect();
            hs.into_iter().map(|h| h.join().unwrap_or_default()).collect()
        });
        #[cfg(debug_assertions)]
        eprintln!("[smartfind] {} queries in {:?} (words ready at {:?})", jobs.len(), t_query.elapsed(), t_query.duration_since(started));
        if overtaken() {
            return Err("superseded".into());
        }

        // ── Put the answers together ──
        let mut main_paths: Vec<String> = Vec::new();
        let mut main_seen: HashSet<String> = HashSet::new();
        let mut agent_only: HashMap<String, Vec<String>> = HashMap::new();
        let mut name_hits: Vec<HashSet<String>> = vec![HashSet::new(); wants.len()];
        let mut exact: Vec<HashSet<String>> = vec![HashSet::new(); wants.len()];
        let mut related: Vec<HashSet<String>> = vec![HashSet::new(); wants.len()];
        let mut main_capped = false;
        for (job, (paths, capped)) in jobs.iter().zip(results) {
            match &job.role {
                Role::Main => {
                    main_capped |= capped;
                    for p in paths {
                        if main_seen.insert(p.clone()) {
                            main_paths.push(p);
                        }
                    }
                }
                Role::Agent(a) => {
                    for p in paths {
                        agent_only.entry(p).or_default().extend(a.iter().cloned());
                    }
                }
                Role::Name(i) => name_hits[*i].extend(paths),
                Role::TextExact(i) => exact[*i].extend(paths),
                Role::TextRelated(i) => related[*i].extend(paths),
            }
        }
        partial = main_capped;
        // Found only by an app's query: that app must have saved it.
        agent_only.retain(|p, _| !main_seen.contains(p));
        let mut pool: Vec<String> = if constrained {
            let mut v = main_paths;
            for p in agent_only.keys() {
                if main_seen.insert(p.clone()) {
                    v.push(p.clone());
                }
            }
            // Too many to have seen them all: the ones about the words
            // (they fit the rest too) can't be left out.
            if main_capped {
                for set in name_hits.iter().chain(exact.iter()).chain(related.iter()) {
                    for p in set {
                        if main_seen.insert(p.clone()) {
                            v.push(p.clone());
                        }
                    }
                }
            }
            v
        } else {
            let mut seen = HashSet::new();
            name_hits.iter().chain(exact.iter()).chain(related.iter()).flat_map(|s| s.iter()).filter(|p| seen.insert((*p).clone())).cloned().collect()
        };
        #[cfg(debug_assertions)]
        let (t_pool, n_pool) = (Instant::now(), pool.len());
        pool.retain(|p| !noisy(p, &home, &roots));
        pool.truncate(MAIN_CAP + WORD_CAP);
        crowd = crowd_of(pool.iter().map(Path::new));
        #[cfg(debug_assertions)]
        eprintln!("[smartfind] filtered {n_pool} → {} in {:?}", pool.len(), t_pool.elapsed());
        #[cfg(debug_assertions)]
        let t_pre = Instant::now();
        if pool.len() > PREREAD {
            let (kept, gone) = prerank(pool, &f, &wants, &home, &crowd, &exact, &related, now);
            pool = kept;
            dropped = gone;
        }
        #[cfg(debug_assertions)]
        eprintln!("[smartfind] preranked in {:?}", t_pre.elapsed());
        #[cfg(debug_assertions)]
        let (t_read, n_read) = (Instant::now(), pool.len());
        cands = read_all(pool, wants.len());
        #[cfg(debug_assertions)]
        eprintln!("[smartfind] read {n_read} files in {:?}", t_read.elapsed());
        if overtaken() {
            return Err("superseded".into());
        }
        // Downloaded, and saved by the right app, read from the files.
        cands.retain(|c| {
            let p = c.entry.path.as_str();
            if agent_only.get(p).is_some_and(|agents| !agents.iter().any(|a| c.agent.eq_ignore_ascii_case(a))) {
                return false;
            }
            !f.downloaded || c.downloaded() || c.path.starts_with(&downloads)
        });
        for c in cands.iter_mut() {
            for i in 0..wants.len() {
                c.text_exact[i] = exact[i].contains(&c.entry.path);
                c.text_related[i] = related[i].contains(&c.entry.path);
            }
        }
    }

    // ── Rank ──
    #[cfg(debug_assertions)]
    let t_rank = Instant::now();
    let total = crowd.values().sum::<usize>().max(cands.len());
    let mut scored: Vec<Scored> = cands
        .into_iter()
        .map(|c| {
            let n = c.path.parent().and_then(|d| crowd.get(d)).copied().unwrap_or(1);
            score(c, &f, &wants, &home, now, n)
        })
        .collect();
    let order = |a: &Scored, b: &Scored| -> std::cmp::Ordering {
        let by = match f.sort.as_deref() {
            Some("newest") => b.at.cmp(&a.at),
            Some("oldest") => a.at.cmp(&b.at),
            Some("largest") => b.cand.entry.size.cmp(&a.cand.entry.size),
            Some("smallest") => a.cand.entry.size.cmp(&b.cand.entry.size),
            _ => std::cmp::Ordering::Equal,
        };
        by.then(b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal))
    };
    let (mut about, mut rest): (Vec<Scored>, Vec<Scored>) = if wants.is_empty() {
        (scored, Vec::new())
    } else {
        // Without other constraints, one related word of several isn't enough.
        let enough = if constrained { 0.3 } else { 0.4 };
        scored.drain(..).partition(|s| s.topic >= enough)
    };
    // Without other constraints only files about the words count.
    if !constrained {
        rest.clear();
    }
    about.sort_by(order);
    rest.sort_by(order);

    let fold = |list: Vec<Scored>, max: usize, folded: &mut HashMap<PathBuf, usize>| -> Vec<Hit> {
        let mut per: HashMap<PathBuf, usize> = HashMap::new();
        let mut out = Vec::new();
        for s in list {
            let dir = s.cand.path.parent().map(Path::to_path_buf).unwrap_or_default();
            let busy = crowd.get(&dir).copied().unwrap_or(0) > CROWDED && !user_root(&dir, &home) && !roots.contains(&dir);
            let n = per.entry(dir.clone()).or_default();
            *n += 1;
            if busy && *n > FOLD_TO {
                *folded.entry(dir).or_default() += 1;
                continue;
            }
            if out.len() >= max {
                continue;
            }
            let from = shown_from(&s.cand);
            out.push(Hit { entry: s.cand.entry, when: s.when, from, why: s.why, score: s.score });
        }
        out
    };
    let mut folded_map: HashMap<PathBuf, usize> = HashMap::new();
    for (dir, n) in &dropped {
        if crowd.get(dir).copied().unwrap_or(0) > CROWDED && !user_root(dir, &home) && !roots.contains(dir) {
            *folded_map.entry(dir.clone()).or_default() += n;
        }
    }
    let hits = fold(about, MAX_HITS, &mut folded_map);
    let others = fold(rest, MAX_OTHERS, &mut folded_map);
    let mut folded: Vec<Folded> =
        folded_map.into_iter().map(|(d, more)| Folded { dir: d.to_string_lossy().into_owned(), more }).collect();
    folded.sort_by(|a, b| b.more.cmp(&a.more));
    folded.truncate(8);
    #[cfg(debug_assertions)]
    eprintln!("[smartfind] ranked in {:?}; all in {:?}", t_rank.elapsed(), started.elapsed());

    Ok(FindResult { hits, others, folded, total, walked, partial, took_ms: started.elapsed().as_millis() as u64 })
}

#[command]
pub async fn smart_find(filter: Filter) -> Result<FindResult, String> {
    blocking(move || run(filter)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stems_plurals() {
        assert_eq!(stem("Lectures"), "lecture");
        assert_eq!(stem("classes"), "class");
        assert_eq!(stem("studies"), "study");
        assert_eq!(stem("syllabus"), "syllabus");
        assert_eq!(stem("course's"), "course");
        assert_eq!(stem("pdf"), "pdf");
    }

    #[test]
    fn splits_names_into_words() {
        assert_eq!(tokens("CS101_LectureNotes v2"), vec!["cs", "101", "lecture", "notes", "v", "2"]);
        assert_eq!(tokens("mod7"), vec!["mod", "7"]);
        assert_eq!(tokens("Module 6 (2)"), vec!["module", "6", "2"]);
    }

    #[test]
    fn related_words_count_less_than_the_word() {
        let w = Want::new("course", false);
        assert_eq!(w.token("courses").0, 1.0);
        assert_eq!(w.token("coursework").0, 0.85);
        assert_eq!(w.token("lecture").0, 0.7);
        assert_eq!(w.token("mod").0, 0.7);
        assert_eq!(w.token("week").0, 0.4);
        assert_eq!(w.token("invoice").0, 0.0);
        let lease = Want::new("lease", false);
        assert_eq!(lease.token("leasing").0, 0.85);
        assert_eq!(lease.token("rental").0, 0.7);
    }

    #[test]
    fn leaves_out_dependencies_builds_and_library() {
        let home = Path::new("/Users/u");
        assert!(noisy("/Users/u/proj/node_modules/x/logo.png", home, &[]));
        assert!(noisy("/Users/u/.Trash/a.pdf", home, &[]));
        assert!(noisy("/Users/u/Library/Caches/a.png", home, &[]));
        assert!(noisy("/Users/u/Pictures/Photos Library.photoslibrary/originals/a.heic", home, &[]));
        assert!(noisy("/Users/u/app/target/debug/icon.png", home, &[]));
        assert!(!noisy("/Users/u/Library/Mobile Documents/com~apple~CloudDocs/notes.pdf", home, &[]));
        assert!(!noisy("/Users/u/Downloads/mod7.pdf", home, &[]));
        assert!(!noisy("/Applications/Safari.app", home, &[]));
        assert!(noisy("/Applications/Safari.app/Contents/Info.plist", home, &[]));
        // Asked for: the Trash itself is fine.
        assert!(!noisy("/Users/u/.Trash/a.pdf", home, &[PathBuf::from("/Users/u/.Trash")]));
    }

    #[test]
    fn knows_the_users_own_folders() {
        let home = Path::new("/Users/u");
        assert!(in_user_dir(Path::new("/Users/u/Downloads/a.pdf"), home));
        assert!(in_user_dir(Path::new("/Users/u/Documents/School/CS/a.pdf"), home));
        assert!(!in_user_dir(Path::new("/Users/u/Documents/a/b/c/d.pdf"), home));
        assert!(!in_user_dir(Path::new("/Users/u/Movies2/a.pdf"), home));
        assert!(in_user_dir(Path::new("/Users/u/Library/Mobile Documents/com~apple~CloudDocs/x.pdf"), home));
        assert!(user_root(Path::new("/Users/u/Downloads"), home));
        assert!(user_root(Path::new("/Users/u"), home));
        assert!(!user_root(Path::new("/Users/u/Downloads/x"), home));
        assert_eq!(depth(Path::new("/Users/u/a/b/c.txt"), home), 2);
    }

    #[test]
    fn builds_spotlight_queries() {
        let f = Filter {
            kinds: vec!["pdf".into()],
            date: Some(DateRange { field: "downloaded".into(), from: 1_793_491_200, to: 1_796_083_200, fuzz: 0 }),
            size_min: Some(1000),
            ..Default::default()
        };
        let q = join(&base_clauses(&f, 1_800_000_000));
        assert!(q.starts_with("kMDItemContentTypeTree == \"com.adobe.pdf\" && ("));
        assert!(q.contains("InRange(kMDItemDownloadedDate,$time.iso(2026-11-01T00:00:00Z),$time.iso(2026-11-30T23:59:59Z))"), "{q}");
        assert!(q.ends_with("kMDItemFSSize >= 1000"));
        // Quotes and wildcards in words can't break out of the string.
        assert_eq!(lit("a\"b*c\\d"), "abcd");
    }

    #[test]
    fn reads_the_quarantine_stamp() {
        assert_eq!(parse_quarantine(b"0281;6b072295;Chrome;A65A18AB"), (0x6b072295, "Chrome".into()));
        assert_eq!(parse_quarantine(b"garbage"), (0, String::new()));
    }

    #[test]
    fn hosts_drop_www_and_paths() {
        assert_eq!(host("https://www.Canvas.uni.edu/files/1/download?x=1").as_deref(), Some("canvas.uni.edu"));
        assert_eq!(host("blob:"), None);
    }

    #[test]
    fn closeness_fades_outside_the_range() {
        let d = DateRange { field: "any".into(), from: 1000, to: 2000, fuzz: 100 };
        assert_eq!(closeness(1500, &d), 1.0);
        assert!(closeness(950, &d) > 0.0 && closeness(950, &d) < 0.7);
        assert_eq!(closeness(800, &d), 0.0);
        assert_eq!(closeness(0, &d), 0.0);
    }
}
