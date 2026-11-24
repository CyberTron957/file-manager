//! Serializable types shared between the Rust commands and the frontend.
//! Field names are snake_case to match the TypeScript interfaces in
//! `src/types.ts` verbatim, so no serde renaming is involved.

use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: u64,
    /// Birth time (Unix seconds); 0 when the filesystem doesn't keep one.
    #[serde(default)]
    pub created: u64,
    /// When the item arrived in its folder — Finder's "Date Added". 0 when
    /// unknown (the frontend falls back to `created`).
    #[serde(default)]
    pub added: u64,
    /// When it was last opened — Finder's "Date Last Opened"
    /// (`kMDItemLastUsedDate`). 0 when never opened since it arrived.
    #[serde(default)]
    pub opened: u64,
    pub ext: String,
    pub is_hidden: bool,
    pub is_symlink: bool,
    /// Finder tag names ("Red", "Work"…); empty when none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct DirListing {
    pub path: String,
    pub entries: Vec<FileEntry>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct QuickLocation {
    pub name: String,
    pub path: String,
    pub icon: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ItemInfo {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: u64,
    pub created: u64,
    pub permissions: String,
    pub ext: String,
}

/// The frontend never asks to preview more than this; the cap also exists
/// server-side so a hand-crafted call can't force a huge read into memory.
#[derive(Debug, Serialize, Deserialize)]
pub struct TextPreview {
    /// Lossily-decoded UTF-8 text, truncated to the byte cap.
    pub content: String,
    /// True when the file is longer than the cap and `content` is a prefix.
    pub truncated: bool,
    /// True when the file looks binary (a null byte in the sampled prefix),
    /// in which case `content` is empty and the caller should not render it.
    pub is_binary: bool,
    /// Newline count in `content`, for the status footer. Reflects only the
    /// truncated slice when `truncated` is true.
    pub line_count: usize,
    /// Total size of the file on disk, in bytes — independent of the cap, so
    /// the UI can say "showing first 2.0 MB of 40 MB".
    pub total_size: u64,
    /// The file's mtime at the moment it was read. Editing uses this as the
    /// conflict-detection token, so it must come from the same `stat` as the
    /// content rather than from a possibly-stale directory listing.
    pub modified: u64,
}

/// Result of a save. A conflict is a normal outcome the user has to decide
/// about, not an I/O failure, so it travels in the success channel; genuine
/// errors still come back as `Err`.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "status")]
pub enum SaveOutcome {
    #[serde(rename = "saved")]
    Saved { modified: u64, size: u64 },
    #[serde(rename = "conflict")]
    Conflict { disk_modified: u64 },
}

/// Outcome of a batch copy/move. Partial success is normal (permissions,
/// vanished sources), so we report per-item failures instead of aborting.
#[derive(Debug, Serialize, Deserialize)]
pub struct TransferResult {
    pub moved: Vec<String>,
    pub failed: Vec<TransferError>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct TransferError {
    pub path: String,
    pub error: String,
}
