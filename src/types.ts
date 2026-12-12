export interface FileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  modified: number;
  /** Birth time; 0 or absent when unknown. */
  created?: number;
  /** Finder's "Date Added" — when it arrived in its folder; 0 or absent when unknown. */
  added?: number;
  /** Finder's "Date Last Opened"; 0 or absent when never opened. */
  opened?: number;
  ext: string;
  is_hidden: boolean;
  is_symlink: boolean;
  /** Finder tags ("Red", "Work"…); absent when none. */
  tags?: string[];
}

export interface DirListing {
  path: string;
  entries: FileEntry[];
}

export interface QuickLocation {
  name: string;
  path: string;
  icon: string;
}

export interface ItemInfo {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  modified: number;
  created: number;
  permissions: string;
  ext: string;
}

export type SortCol = 'name' | 'size' | 'modified' | 'created' | 'opened' | 'added' | 'kind';
/**
 * The sort columns that are dates. The date column shows the active one, or
 * the user's chosen field while sorting by something else.
 */
export type DateField = 'modified' | 'created' | 'opened' | 'added';
/** A folder's remembered sort. */
export interface FolderSort { col: SortCol; dir: SortDir; }
export type SortDir = 'asc' | 'desc';
export type ViewMode = 'details' | 'icons' | 'list';
/** How much room rows, the sidebar and the window footer take up. */
export type Density = 'compact' | 'comfortable';

export interface ColumnWidths {
  size: number;
  modified: number;
}

export interface TransferError {
  path: string;
  error: string;
}

export interface TransferResult {
  /** Destination paths that were successfully written. */
  moved: string[];
  failed: TransferError[];
}

export interface TextPreview {
  content: string;
  truncated: boolean;
  is_binary: boolean;
  line_count: number;
  total_size: number;
  /** mtime at read time; the token used for save conflict detection. */
  modified: number;
}

/** Discriminated by `status`, matching the Rust `SaveOutcome` enum. */
export type SaveOutcome =
  | { status: 'saved'; modified: number; size: number }
  | { status: 'conflict'; disk_modified: number };

export interface Toast {
  id: string;
  message: string;
  type: 'success' | 'error' | 'info';
}

export interface ContextMenuState {
  x: number;
  y: number;
  targetPath: string | null; // null = background right-click
  /** Opened from the keyboard (⇧F10 / ⌃↵): focus lands on the first row. */
  keyboard?: boolean;
}

// ── Transfer engine ───────────────────────────────────────

/** Mirrors `transfer-progress` events from Rust. */
export type TransferPhase =
  | 'scanning' | 'running' | 'verifying' | 'finishing' | 'paused' | 'conflict'
  | 'done' | 'cancelled' | 'failed';

export interface TransferJob {
  id: string;
  label: string;
  copy: boolean;
  destDir: string;
  phase: TransferPhase;
  totalItems: number;
  totalBytes: number;
  doneItems: number;
  doneBytes: number;
  current: string;
  bytesPerSec: number;
  movedCount: number;
  failedCount: number;
  startedAt: number;
}

/** Mirrors `transfer-conflict`. */
export interface ConflictInfo {
  jobId: string;
  src: string;
  dst: string;
  srcSize: number;
  dstSize: number;
  srcModified: number;
  dstModified: number;
  bothDirs: boolean;
}

export type ConflictAction = 'replace' | 'skip' | 'keepBoth';

// ── Tabs ──────────────────────────────────────────────────

export interface TabInfo {
  id: string;
  /** Last browsed path — snapshot target on tab switch. */
  path: string;
  history: string[];
  historyIndex: number;
}

// ── Grouping ──────────────────────────────────────────────

export type GroupBy = 'none' | 'kind' | 'date' | 'size' | 'name';

// ── Git ───────────────────────────────────────────────────

/** One changed path from `git status --porcelain`. */
export interface GitStatusFile {
  /** Absolute path. */
  path: string;
  /** Two-letter porcelain code: " M", "M ", "??", "R ", "UU"… */
  xy: string;
  /** Source path for renames/copies. */
  old_path?: string | null;
}

export interface GitStatusInfo {
  root: string;
  /** Empty when HEAD is detached. */
  branch: string;
  detached: boolean;
  ahead: number;
  behind: number;
  files: GitStatusFile[];
}

export interface GitCommit {
  hash: string;
  short: string;
  author: string;
  email: string;
  time: number;
  subject: string;
  refs: string;
}

export interface GitCommitFile {
  status: string;
  path: string;
  old_path?: string | null;
}

export interface GitCommitDetail {
  hash: string;
  short: string;
  author: string;
  email: string;
  time: number;
  body: string;
  files: GitCommitFile[];
  patch: string;
  patch_truncated: boolean;
}

export interface GitBranch {
  name: string;
  short_hash: string;
  is_head: boolean;
  upstream: string;
  is_remote: boolean;
}

// ── Terminals & agent launch profiles ─────────────────────

export interface TerminalInfo {
  id: string;
  name: string;
  /** False when the terminal can open a directory but not run a command. */
  supports_command: boolean;
}

/**
 * A launchable agent/tool profile. `command` is a shell line run inside the
 * terminal at the target directory; `terminal` is a TerminalInfo id or
 * 'auto' (first installed terminal that can run commands).
 */
export interface AgentProfile {
  id: string;
  name: string;
  command: string;
  terminal: string;
}

// ── Local tools (PDF / images / dupes / rename) ────────────

export interface DuplicateGroup {
  size: number;
  paths: string[];
}

export interface RenamePreviewItem {
  from: string;
  to: string;
  error?: string | null;
}

export interface RenameResult {
  renamed: [string, string][];
  failed: TransferError[];
}

export type RenameRule =
  | { mode: 'replace'; find: string; replace: string; regex: boolean }
  | { mode: 'add'; text: string; position: 'before' | 'after' }
  | { mode: 'format'; pattern: string; start: number; pad: number }
  /** One whole new name per item, in order; "" keeps the current name. */
  | { mode: 'set'; names: string[] };

export interface HashEntry {
  algo: string;
  hex: string;
}

export interface CompressResult {
  path: string;
  before: number;
  after: number;
  settings: string;
}

export interface DiffLine {
  tag: 'same' | 'added' | 'removed';
  text: string;
}

export interface AiAgent {
  id: string;
  name: string;
  /** Ready to use: the CLI is installed, or ChatGPT is signed in with plan usage on. */
  installed: boolean;
  /** "account": signed into inside the app (ChatGPT). "cli": installed separately. */
  kind?: 'account' | 'cli';
}

/** Sign in with ChatGPT, as the Rust side reports it (`chatgpt:status`). */
export interface ChatGptStatus {
  signedIn: boolean;
  /** The account let this app use its ChatGPT plan. */
  planUsage: boolean;
  name: string | null;
  email: string | null;
  /** Model slug picked by the user; null = the first one the plan lists. */
  model: string | null;
  /** Show the one-time "You're using your ChatGPT plan" notice. */
  showWelcome: boolean;
  /** A browser sign-in is waiting to finish. */
  signingIn: boolean;
}

export interface ChatGptModel {
  slug: string;
  name: string;
}

/** What a Folder Rule does to a file that fits it. */
export type RuleAction = { kind: 'move'; dest: string } | { kind: 'tag'; tag: string } | { kind: 'rename' };

export interface FolderRule {
  id: string;
  /** Which files it's for, in the user's words: "a receipt or invoice". */
  when: string;
  action: RuleAction;
}

/** A folder's rules, as rules.rs stores them. */
export interface FolderRules {
  dir: string;
  enabled: boolean;
  /** Act as soon as a file fits, rather than asking first. */
  auto: boolean;
  agent: string;
  rules: FolderRule[];
}

/** One thing Folder Rules did or suggests. */
export interface RuleActivity {
  id: string;
  time: number;
  dir: string;
  path: string;
  ruleId: string | null;
  when: string | null;
  action: RuleAction | null;
  status: 'done' | 'suggested' | 'none' | 'failed' | 'skipped' | 'undone' | 'dismissed';
  to: string | null;
  tags: [string[], string[]] | null;
  note: string | null;
}

export interface RuleProposal { path: string; ruleId: string | null; reason: string }

/** An AI answer, or why there isn't one ("CANCELLED" when stopped). */
export type AiAnswer = { text: string } | { error: string };

export interface MetaGroup {
  group: string;
  items: [string, string][];
}

export interface MediaInfo {
  duration_secs: number;
  size: number;
  bitrate: number;
  width: number;
  height: number;
  video_codec: string;
  audio_codec: string;
  format_name: string;
}

export interface DocDiff {
  lines: DiffLine[];
  added: number;
  removed: number;
  identical: boolean;
  a_label: string;
  b_label: string;
}

export interface DetectedTool {
  id: string;
  name: string;
  path: string;
}

export interface ArchiveFlag {
  path: string;
  reason: string;
}

export interface ArchiveAnalysis {
  file_count: number;
  dir_count: number;
  uncompressed_size: number;
  archive_size: number;
  top_types: [string, number][];
  flags: ArchiveFlag[];
  /** [path inside the archive, size] of the first 2000 files. */
  files: [string, number][];
}

/** The panes of the Settings window. */
export type SettingsTab = 'general' | 'appearance' | 'sidebar' | 'editor' | 'terminal' | 'privacy' | 'shortcuts';

/** Which tool dialog is open; `null` when none. */
export type ToolModal =
  | { kind: 'settings'; tab?: SettingsTab }
  | { kind: 'rename'; paths: string[]; mode?: 'ai' }
  | { kind: 'image'; paths: string[] }
  | { kind: 'pdfExtract'; path: string }
  | { kind: 'pdfCompress'; path: string }
  | { kind: 'checksums'; path: string }
  | { kind: 'secureDelete'; paths: string[] }
  | { kind: 'confirmTrash'; paths: string[] }
  /** Servers have no Trash: deleting there is for good. */
  | { kind: 'confirmDelete'; paths: string[] }
  /** Connect to Server; `edit` is a saved server's id, `error` why it last failed. */
  | { kind: 'connectServer'; edit?: string; error?: string }
  | { kind: 'compress'; paths: string[]; submit?: boolean }
  | { kind: 'print'; paths: string[] }
  | { kind: 'archiveInfo'; path: string }
  | { kind: 'pdfOrganize'; path: string }
  | { kind: 'pdfEditor'; paths: string[] }
  | { kind: 'pdfRedact'; path: string }
  | { kind: 'compare'; paths: [string, string] }
  | { kind: 'toPdf'; paths: string[] }
  | { kind: 'ocrText'; path: string; text: string }
  | { kind: 'media'; path: string }
  | { kind: 'meta'; path: string }
  | { kind: 'ai'; paths: string[] }
  | { kind: 'autoTag'; paths: string[] }
  | { kind: 'askFolder'; dir: string; project?: boolean }
  | { kind: 'folderRules'; dir: string }
  | { kind: 'workflow'; paths: string[] }
  /** Search: 'file' describes a file to find anywhere on this Mac; the others look inside this folder's files. */
  | { kind: 'find'; dir: string; mode?: 'file' | 'words' | 'meaning'; query?: string }
  | { kind: 'transcribe'; path: string }
  | { kind: 'imageEdit'; path: string }
  | { kind: 'stitch'; paths: string[] }
  | { kind: 'qrNew'; dir: string }
  | { kind: 'qrRead'; path: string; codes: string[] }
  | { kind: 'pdfSplit'; path: string }
  | { kind: 'pdfPassword'; path: string }
  | { kind: 'pdfStamp'; path: string; mode?: 'numbers' | 'watermark' | 'header' }
  | { kind: 'pdfSign'; path: string }
  | { kind: 'pdfImages'; path: string }
  | { kind: 'pdfCrop'; path: string }
  | { kind: 'pdfForm'; path: string }
  | { kind: 'join'; paths: string[] }
  | { kind: 'dataPreview'; path: string }
  | { kind: 'validate'; path: string }
  | { kind: 'textStats'; paths: string[] }
  | { kind: 'textEncoding'; paths: string[] }
  | { kind: 'replace'; paths: string[] }
  | { kind: 'spaceUsage'; dir: string }
  | { kind: 'largeOld'; dir: string }
  | { kind: 'organize'; dir: string; mode?: 'type' | 'ext' | 'month' | 'year' | 'flatten' }
  | { kind: 'compareFolders'; left: string; right?: string }
  | { kind: 'splitFile'; path: string }
  | { kind: 'fileDates'; paths: string[] }
  | { kind: 'encryptDmg'; paths: string[] }
  | { kind: 'dupes'; dir: string };
