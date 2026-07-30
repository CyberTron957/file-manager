/**
 * Mirrors `MAX_PREVIEW_BYTES` in `src-tauri/src/commands/preview.rs`. Kept in
 * sync by hand rather than round-tripped through IPC — it's a display constant
 * for the truncation note, not something that needs to be authoritative on the
 * frontend (the backend enforces the real cap).
 */
export const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
