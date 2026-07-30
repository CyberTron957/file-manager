import type { FileEntry, SortCol, SortDir } from './types';

// ── Formatting ──────────────────────────────────────────────
export function formatSize(bytes: number, isDir: boolean): string {
  if (isDir) return '—';
  if (bytes === 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${(bytes / 1073741824).toFixed(2)} GB`;
}

export function formatDate(unix: number): string {
  if (!unix) return '—';
  const d = new Date(unix * 1000);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const fileDay = new Date(d.getFullYear(), d.getMonth(), d.getDate());

  if (fileDay.getTime() === today.getTime()) {
    return 'Today, ' + d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
  }

  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: d.getFullYear() !== now.getFullYear() ? 'numeric' : undefined,
  }) + ' ' + d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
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
    } else if (col === 'modified') {
      cmp = a.modified - b.modified;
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
