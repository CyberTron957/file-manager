import type { DateField, FileEntry, GroupBy, SortCol, SortDir } from './types';
import { usePrefs, type Prefs, type SizeUnits } from './prefs';

// ── Formatting ──────────────────────────────────────────────
// Both follow Settings → Appearance (prefs.ts): sizes count 1 KB as 1,024
// bytes or, as Finder does, 1,000; dates can say Today and Yesterday, read
// as "Nov 3", 03/11/2026 or 2026-11-03, on a 12- or 24-hour clock.

export function formatSize(bytes: number, isDir: boolean, units: SizeUnits = usePrefs.getState().sizeUnits): string {
  if (isDir) return '—';
  if (bytes === 0) return '0 B';
  const k = units === 'decimal' ? 1000 : 1024;
  if (bytes < k) return `${bytes} B`;
  if (bytes < k ** 2) return `${(bytes / k).toFixed(1)} KB`;
  if (bytes < k ** 3) return `${(bytes / k ** 2).toFixed(1)} MB`;
  if (bytes < k ** 4) return `${(bytes / k ** 3).toFixed(2)} GB`;
  return `${(bytes / k ** 4).toFixed(2)} TB`;
}

type DatePrefs = Pick<Prefs, 'relativeDates' | 'dateFormat' | 'clock24'>;

export function formatDate(unix: number, p: DatePrefs = usePrefs.getState()): string {
  if (!unix) return '—';
  const d = new Date(unix * 1000);
  const now = new Date();
  const time = d.toLocaleTimeString('en-US', p.clock24
    ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
    : { hour: '2-digit', minute: '2-digit' });

  if (p.relativeDates) {
    const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const ago = Math.round((day(now) - day(d)) / 86_400_000);
    if (ago === 0) return 'Today, ' + time;
    if (ago === 1) return 'Yesterday, ' + time;
  }

  if (p.dateFormat === 'iso') {
    const two = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${time}`;
  }
  if (p.dateFormat === 'numeric') {
    // The Mac's own order (day/month or month/day), from its region.
    return d.toLocaleDateString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit' }) + ' ' + time;
  }
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: d.getFullYear() !== now.getFullYear() ? 'numeric' : undefined,
  }) + ' ' + time;
}

export function joinPath(base: string, name: string): string {
  if (base === '/') return '/' + name;
  return base.replace(/\/$/, '') + '/' + name;
}

export function pathParts(path: string): string[] {
  return path.split('/').filter(Boolean);
}

/**
 * "New Folder" → "New Folder 2" when the name is taken, so repeatedly
 * creating items never fails with "File exists".
 *
 * This is the optimistic frontend counterpart to Rust's `unique_dest`, which
 * remains the authority since it checks the real filesystem. A leading dot is
 * treated as part of the name, not an extension, so ".env" becomes ".env 2".
 */
export function uniqueName(name: string, entries: FileEntry[]): string {
  const taken = new Set(entries.map(e => e.name));
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let n = 2; n < 10000; n++) {
    const candidate = `${stem} ${n}${ext}`;
    if (!taken.has(candidate)) return candidate;
  }
  return name;
}

// ── Sorting ─────────────────────────────────────────────────

/** Natural sort so "file10" comes after "file9", like Finder. */
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/**
 * The timestamp a date column or date group uses. Missing birth / added
 * times (archives, some network volumes) fall back to the next best date
 * so those rows still sort sensibly instead of piling up at 1970.
 */
export function entryDate(e: FileEntry, field: DateField): number {
  // Never opened stays 0 ("—", sorts oldest), as in Finder.
  if (field === 'opened') return e.opened ?? 0;
  if (field === 'added') return e.added || e.created || e.modified;
  if (field === 'created') return e.created || e.modified;
  return e.modified;
}

export const DATE_FIELDS: readonly DateField[] = ['modified', 'created', 'opened', 'added'];

export function isDateCol(col: SortCol): col is DateField {
  return (DATE_FIELDS as readonly string[]).includes(col);
}

/**
 * The date the date column shows: the active sort when it's a date,
 * otherwise the user's chosen field (Date Modified by default).
 */
export function dateFieldFor(col: SortCol, chosen: DateField = 'modified'): DateField {
  return isDateCol(col) ? col : chosen;
}

export function sortEntries(
  entries: FileEntry[],
  col: SortCol,
  dir: SortDir,
  foldersFirst = true
): FileEntry[] {
  const sorted = [...entries];
  sorted.sort((a, b) => {
    if (foldersFirst && a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;

    let cmp = 0;
    if (col === 'name') {
      cmp = collator.compare(a.name, b.name);
    } else if (col === 'size') {
      cmp = a.size - b.size;
    } else if (isDateCol(col)) {
      cmp = entryDate(a, col) - entryDate(b, col);
    } else if (col === 'kind') {
      cmp = collator.compare(getFileType(a), getFileType(b));
      if (cmp === 0) cmp = collator.compare(a.ext, b.ext);
    }

    // Stable, predictable tiebreak instead of relying on filesystem order.
    if (cmp === 0) cmp = collator.compare(a.name, b.name);

    return dir === 'asc' ? cmp : -cmp;
  });
  return sorted;
}

// ── File type classification ─────────────────────────────────
export type FileTypeClass =
  | 'folder' | 'code' | 'image' | 'video' | 'audio'
  | 'doc' | 'pdf' | 'zip' | 'config' | 'file';

const EXT_MAP: Record<string, FileTypeClass> = {
  // Images
  jpg: 'image', jpeg: 'image', png: 'image', gif: 'image',
  webp: 'image', svg: 'image', ico: 'image', bmp: 'image',
  tiff: 'image', heic: 'image', heif: 'image', avif: 'image',
  // Videos
  mp4: 'video', mkv: 'video', avi: 'video', mov: 'video',
  wmv: 'video', webm: 'video', m4v: 'video', mpeg: 'video',
  // Audio
  mp3: 'audio', wav: 'audio', aac: 'audio', flac: 'audio',
  m4a: 'audio', ogg: 'audio', wma: 'audio', opus: 'audio', aiff: 'audio',
  // Code
  js: 'code', ts: 'code', jsx: 'code', tsx: 'code',
  py: 'code', rb: 'code', go: 'code', rs: 'code',
  java: 'code', c: 'code', cpp: 'code', h: 'code', hpp: 'code',
  cs: 'code', php: 'code', swift: 'code', kt: 'code', dart: 'code',
  sh: 'code', bash: 'code', zsh: 'code', fish: 'code',
  html: 'code', css: 'code', scss: 'code', sass: 'code', less: 'code',
  vue: 'code', svelte: 'code', astro: 'code',
  sql: 'code', r: 'code', m: 'code', lua: 'code', zig: 'code',
  // Config / data
  json: 'config', jsonc: 'config', yaml: 'config', yml: 'config',
  toml: 'config', ini: 'config', cfg: 'config', conf: 'config',
  xml: 'config', env: 'config', lock: 'config', editorconfig: 'config',
  // Docs
  doc: 'doc', docx: 'doc', xls: 'doc', xlsx: 'doc',
  ppt: 'doc', pptx: 'doc', md: 'doc', mdx: 'doc', txt: 'doc',
  rtf: 'doc', pages: 'doc', numbers: 'doc', keynote: 'doc',
  // PDF
  pdf: 'pdf',
  // Archives
  zip: 'zip', tar: 'zip', gz: 'zip', bz2: 'zip',
  '7z': 'zip', rar: 'zip', dmg: 'zip', pkg: 'zip', iso: 'zip',
};

export function getFileType(entry: FileEntry): FileTypeClass {
  if (entry.is_dir) return 'folder';
  return EXT_MAP[entry.ext] || 'file';
}

/** File-type class from a bare name, for rows that have no FileEntry (git changes). */
export function fileTypeForName(name: string): FileTypeClass {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? EXT_MAP[name.slice(dot + 1).toLowerCase()] || 'file' : 'file';
}

/**
 * Icon-view cell geometry from the icon size: cells are icon + label + padding.
 * At the minimum size (32) this reproduces the original fixed 90×92 cell.
 */
export function iconCellGeometry(iconSize: number): { minW: number; h: number } {
  return { minW: Math.max(90, iconSize + 36), h: iconSize + 60 };
}

// ── Archives ────────────────────────────────────────────────

/** Extensions the app can navigate into as virtual folders. */
export function isArchiveName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.endsWith('.zip') ||
    lower.endsWith('.tar') ||
    lower.endsWith('.tar.gz') ||
    lower.endsWith('.tgz')
  );
}

/**
 * Splits `/x/a.zip/inner/dir` into the archive's real path and the member
 * prefix. Returns null when the path isn't inside a browsable archive.
 */
export function archiveSplit(path: string): { archive: string; inner: string } | null {
  // A zip on a server is a file there, not a folder to browse.
  if (path.startsWith('/@remote/')) return null;
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i++) {
    if (isArchiveName(parts[i])) {
      const archive = parts.slice(0, i + 1).join('/');
      const inner = parts.slice(i + 1).join('/');
      return { archive, inner };
    }
  }
  return null;
}

// ── Grouping ────────────────────────────────────────────────

export interface EntryGroup {
  label: string;
  entries: FileEntry[];
}

const DAY_MS = 86_400_000;

/**
 * Days between two local calendar dates — "today" is the date on the wall
 * clock, not the last 24 hours. Counted on UTC day numbers of the local
 * Y/M/D, so a daylight-saving change can't make a day 23 or 25 hours long.
 */
function calendarDayIndex(d: Date): number {
  return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS);
}

function dateGroupLabel(modified: number, now: number): string {
  if (!modified) return 'No Date';
  const d = new Date(modified * 1000);
  const daysAgo = calendarDayIndex(new Date(now)) - calendarDayIndex(d);
  if (daysAgo >= 0) {
    if (daysAgo === 0) return 'Today';
    if (daysAgo === 1) return 'Yesterday';
    if (daysAgo <= 7) return 'Last 7 Days';
    if (daysAgo <= 30) return 'Last 30 Days';
  }
  return d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
}

function sizeGroupLabel(entry: FileEntry): string {
  if (entry.is_dir) return 'Folders';
  const s = entry.size;
  if (s === 0) return 'Empty';
  if (s < 1024 * 1024) return 'Under 1 MB';
  if (s < 100 * 1024 * 1024) return 'Under 100 MB';
  if (s < 1024 * 1024 * 1024) return 'Under 1 GB';
  return 'Over 1 GB';
}

function nameGroupLabel(name: string): string {
  const ch = name[0]?.toUpperCase() ?? '#';
  return /[A-Z]/.test(ch) ? ch : '#';
}

const KIND_ORDER: FileTypeClass[] = [
  'folder', 'doc', 'pdf', 'image', 'video', 'audio', 'code', 'config', 'zip', 'file',
];

const KIND_LABEL: Record<FileTypeClass, string> = {
  folder: 'Folders',
  doc: 'Documents',
  pdf: 'PDFs',
  image: 'Images',
  video: 'Videos',
  audio: 'Audio',
  code: 'Code',
  config: 'Configuration',
  zip: 'Archives',
  file: 'Other',
};

const SIZE_ORDER = ['Folders', 'Empty', 'Under 1 MB', 'Under 100 MB', 'Under 1 GB', 'Over 1 GB'];

/**
 * Buckets entries for the details view's grouped rendering. Groups keep the
 * user's existing sort inside each bucket; bucket order is semantic (kind
 * importance, recency, size) rather than alphabetical.
 */
export function groupEntries(
  entries: FileEntry[], groupBy: GroupBy, now: number = Date.now(), dateField: DateField = 'modified',
): EntryGroup[] {
  if (groupBy === 'none') return [{ label: '', entries }];

  const buckets = new Map<string, FileEntry[]>();
  const bucketMax = new Map<string, number>();
  const order: string[] = [];

  const keyOf = (e: FileEntry): string => {
    switch (groupBy) {
      case 'kind': return KIND_LABEL[getFileType(e)];
      case 'date': return dateGroupLabel(entryDate(e, dateField), now);
      case 'size': return sizeGroupLabel(e);
      case 'name': return nameGroupLabel(e.name);
      default: return '';
    }
  };

  for (const e of entries) {
    const key = keyOf(e);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = [];
      buckets.set(key, bucket);
      order.push(key);
    }
    bucket.push(e);
    if (groupBy === 'date') {
      bucketMax.set(key, Math.max(bucketMax.get(key) ?? 0, entryDate(e, dateField)));
    }
  }

  const sortKeys = (keys: string[]): string[] => {
    if (groupBy === 'kind') {
      return keys.sort(
        (a, b) => KIND_ORDER.indexOf(KIND_LABEL_REVERSE[a] ?? 'file') -
                  KIND_ORDER.indexOf(KIND_LABEL_REVERSE[b] ?? 'file')
      );
    }
    if (groupBy === 'size') {
      return keys.sort((a, b) => SIZE_ORDER.indexOf(a) - SIZE_ORDER.indexOf(b));
    }
    if (groupBy === 'date') {
      // Newest bucket first — "Today" above "Last 7 Days".
      const rank = (l: string) =>
        l === 'Today' ? 0 : l === 'Yesterday' ? 1 : l === 'Last 7 Days' ? 2 :
        l === 'Last 30 Days' ? 3 : l === 'No Date' ? 99 : 4;
      return keys.sort((a, b) => {
        const ra = rank(a), rb = rank(b);
        if (ra !== rb) return ra - rb;
        // Month buckets sort newest first — compare real timestamps, since
        // JavaScriptCore can't parse "December 2024" back into a date.
        return (bucketMax.get(b) ?? 0) - (bucketMax.get(a) ?? 0) || collator.compare(a, b);
      });
    }
    return keys.sort(collator.compare);
  };

  return sortKeys(order).map(label => ({ label, entries: buckets.get(label)! }));
}

const KIND_LABEL_REVERSE: Record<string, FileTypeClass> = Object.fromEntries(
  Object.entries(KIND_LABEL).map(([k, v]) => [v, k as FileTypeClass])
);

// ── Git status badges ─────────────────────────────────────

export interface GitBadge {
  /** Single letter shown on the row: M, A, D, R, ?, U. */
  ch: string;
  /** CSS class suffix: git-mod, git-add, git-del, git-ren, git-untracked, git-conflict. */
  cls: string;
}

const UNMERGED = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

/**
 * Collapses a two-letter porcelain code into the one badge a file row shows.
 * The worktree letter (Y) wins over the index letter (X) because the row
 * reflects what's on disk; conflicts and untracked get their own marks.
 */
export function gitBadge(xy: string | undefined): GitBadge | null {
  if (!xy) return null;
  if (UNMERGED.has(xy)) return { ch: 'U', cls: 'git-conflict' };
  const ch = xy === '??' ? '?' : xy === '!!' ? '!' : xy[1] !== ' ' ? xy[1] : xy[0];
  switch (ch) {
    case 'M': case 'T': return { ch: 'M', cls: 'git-mod' };
    case 'A': return { ch: 'A', cls: 'git-add' };
    case 'D': return { ch: 'D', cls: 'git-del' };
    case 'R': case 'C': return { ch: 'R', cls: 'git-ren' };
    case '?': return { ch: '?', cls: 'git-untracked' };
    case '!': return { ch: '!', cls: 'git-ignored' };
    default: return null;
  }
}

/**
 * A human sentence for a folder that can't be listed, naming the folder.
 * The backend's messages are raw ("Permission denied (os error 13)",
 * "Path does not exist: /full/path").
 */
export function friendlyOpenError(path: string, err: unknown, isSymlink = false): string {
  const raw = String(err);
  const name = path.split('/').filter(Boolean).pop() ?? path;
  const q = `“${name}”`;
  if (/permission denied|os error 13|operation not permitted|os error 1\b/i.test(raw)) {
    return `Can't open ${q}: you don't have permission to view it.`;
  }
  if (/does not exist|no such file|os error 2\b|not found/i.test(raw)) {
    return isSymlink
      ? `Can't open ${q}: the item it links to no longer exists.`
      : `Can't open ${q}: it no longer exists. It may have been moved or deleted.`;
  }
  if (/not a directory|os error 20\b/i.test(raw)) {
    return `Can't open ${q}: it isn't a folder.`;
  }
  return `Can't open ${q}: ${raw}`;
}

/**
 * Shorten a file name in the middle so the start *and* the extension stay
 * visible ("Quarterly rep…finance.docx"), like Finder's icon labels.
 */
export function middleEllipsis(name: string, max: number): string {
  if (name.length <= max) return name;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && name.length - dot <= 8 ? name.slice(dot) : '';
  const stem = name.slice(0, name.length - ext.length);
  const room = Math.max(2, max - ext.length - 1);
  const head = Math.ceil(room * 0.6);
  const tail = room - head;
  return stem.slice(0, head) + '…' + (tail > 0 ? stem.slice(-tail) : '') + ext;
}

/** Roughly how many characters fit on the two lines of an icon label. */
export function iconLabelBudget(cellWidth: number): number {
  const perLine = Math.max(6, Math.floor((cellWidth - 18) / 6.4));
  return perLine * 2 - 1;
}
