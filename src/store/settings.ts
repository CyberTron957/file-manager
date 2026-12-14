import type { AgentProfile, DateField, Density, FolderSort, GroupBy, SortCol, SortDir, ViewMode, ColumnWidths } from '../types';

export const SETTINGS_KEY = 'filemanager_settings';
export const LOCATIONS_KEY = 'filemanager_custom_locations';

/** The subset of store state that survives a restart. */
export interface PersistedSettings {
  viewMode: ViewMode;
  density: Density;
  /** The sort a folder gets until you sort it yourself. */
  defaultSortCol: SortCol;
  defaultSortDir: SortDir;
  /** Each folder's own sort, by path — most recently changed last. */
  folderSorts: Record<string, FolderSort>;
  /** The grouping a folder gets until you group it yourself (see `folderDefaults`). */
  defaultGroupBy: GroupBy;
  /** Each folder's own grouping, by path — most recently changed last. */
  folderGroups: Record<string, GroupBy>;
  showHidden: boolean;
  foldersFirst: boolean;
  columnWidths: ColumnWidths;
  previewOpen: boolean;
  previewWidth: number;
  previewHeight: number;
  /** Icon-view icon size in CSS px. */
  iconSize: number;
  /** The date column's field while sorting by something else. */
  dateColumn: DateField;
  /** Preferred terminal id from `list_terminals`, or 'auto'. */
  preferredTerminal: string;
  /** "Open agent here" launchers — name + shell command + terminal. */
  agentProfiles: AgentProfile[];
}

/** Seeded on first run; users can add arbitrary commands via the UI. */
export const DEFAULT_AGENT_PROFILES: AgentProfile[] = [
  { id: 'claude', name: 'Claude Code', command: 'claude', terminal: 'auto' },
  { id: 'codex', name: 'Codex', command: 'codex', terminal: 'auto' },
  { id: 'gemini', name: 'Gemini CLI', command: 'gemini', terminal: 'auto' },
];

export const DEFAULT_COLUMN_WIDTHS: ColumnWidths = { size: 90, modified: 150 };

/** Icon-view icon size bounds and the ⌘+/⌘- keyboard step. */
export const ICON_SIZE_MIN = 32;
export const ICON_SIZE_MAX = 256;
export const DEFAULT_ICON_SIZE = 64;
export const ICON_SIZE_STEP = 16;

export function clampIconSize(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_ICON_SIZE;
  return Math.round(Math.min(Math.max(n, ICON_SIZE_MIN), ICON_SIZE_MAX));
}

/**
 * Preview panel bounds. The minimum keeps roughly 40 monospace columns legible;
 * the maximum stops a persisted width from swallowing the file list on a
 * smaller display than the one it was saved on.
 */
export const PREVIEW_W_MIN = 260;
/** Quick Look is its own window, so it may be as big as a large display. */
export const PREVIEW_W_MAX = 3000;
export const DEFAULT_PREVIEW_WIDTH = 420;

export function clampPreviewWidth(w: number): number {
  if (!Number.isFinite(w)) return DEFAULT_PREVIEW_WIDTH;
  return Math.round(Math.min(Math.max(w, PREVIEW_W_MIN), PREVIEW_W_MAX));
}

export const PREVIEW_H_MIN = 200;
export const PREVIEW_H_MAX = 2000;
export const DEFAULT_PREVIEW_HEIGHT = 540;

export function clampPreviewHeight(h: number): number {
  if (!Number.isFinite(h)) return DEFAULT_PREVIEW_HEIGHT;
  return Math.round(Math.min(Math.max(h, PREVIEW_H_MIN), PREVIEW_H_MAX));
}

export const DEFAULT_SETTINGS: PersistedSettings = {
  viewMode: 'details',
  density: 'compact',
  defaultSortCol: 'name',
  defaultSortDir: 'asc',
  folderSorts: {},
  defaultGroupBy: 'none',
  folderGroups: {},
  showHidden: false,
  foldersFirst: true,
  columnWidths: DEFAULT_COLUMN_WIDTHS,
  previewOpen: false,
  previewWidth: DEFAULT_PREVIEW_WIDTH,
  previewHeight: DEFAULT_PREVIEW_HEIGHT,
  iconSize: DEFAULT_ICON_SIZE,
  dateColumn: 'modified',
  preferredTerminal: 'auto',
  agentProfiles: DEFAULT_AGENT_PROFILES,
};

/** Drops malformed entries so a hand-edited settings blob can't crash the menu. */
function sanitizeProfiles(value: unknown): AgentProfile[] {
  if (!Array.isArray(value)) return DEFAULT_AGENT_PROFILES;
  const clean = value.filter(
    (p): p is AgentProfile =>
      p !== null &&
      typeof p === 'object' &&
      typeof (p as AgentProfile).id === 'string' &&
      typeof (p as AgentProfile).name === 'string' &&
      typeof (p as AgentProfile).command === 'string' &&
      typeof (p as AgentProfile).terminal === 'string',
  );
  return clean;
}

const SORT_COLS: SortCol[] = ['name', 'size', 'modified', 'created', 'opened', 'added', 'kind'];
const DATE_FIELDS: DateField[] = ['modified', 'created', 'opened', 'added'];

function validDateField(v: unknown): DateField {
  return DATE_FIELDS.includes(v as DateField) ? (v as DateField) : 'modified';
}

function validSortCol(v: unknown): SortCol | null {
  return SORT_COLS.includes(v as SortCol) ? (v as SortCol) : null;
}

/** Remembered folder sorts (and groupings) beyond this drop the least recently changed. */
export const MAX_FOLDER_SORTS = 500;

const GROUPS: GroupBy[] = ['none', 'kind', 'date', 'size', 'name'];
const validGroup = (v: unknown): GroupBy | null => (GROUPS.includes(v as GroupBy) ? (v as GroupBy) : null);

function sanitizeFolderGroups(v: unknown): Record<string, GroupBy> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, GroupBy> = {};
  for (const [path, g] of Object.entries(v as Record<string, unknown>)) {
    const ok = validGroup(g);
    if (ok) out[path] = ok;
  }
  return out;
}

/**
 * The sort and grouping a folder starts with before you choose its own.
 * Your home folder and the two levels inside it (Documents, Documents/Work)
 * are where you look for things by name: sorted by name, not grouped. Other
 * folders use the defaults from Settings.
 */
export function folderDefaults(
  path: string,
  home: string,
  d: { defaultSortCol: SortCol; defaultSortDir: SortDir; defaultGroupBy: GroupBy },
): { col: SortCol; dir: SortDir; group: GroupBy } {
  const h = home.replace(/\/+$/, '');
  if (h && (path === h || path.startsWith(`${h}/`))) {
    const depth = path.slice(h.length).split('/').filter(Boolean).length;
    if (depth <= 2) return { col: 'name', dir: 'asc', group: 'none' };
  }
  return { col: d.defaultSortCol, dir: d.defaultSortDir, group: d.defaultGroupBy };
}

/** Adds `path → value` as the newest entry, dropping the oldest past the cap. */
export function rememberFor<T>(map: Record<string, T>, path: string, value: T): Record<string, T> {
  const { [path]: _, ...rest } = map;
  const next: Record<string, T> = { ...rest, [path]: value };
  const keys = Object.keys(next);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_FOLDER_SORTS))) delete next[k];
  return next;
}

function sanitizeFolderSorts(v: unknown): Record<string, FolderSort> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, FolderSort> = {};
  for (const [path, fs] of Object.entries(v as Record<string, any>)) {
    const col = validSortCol(fs?.col);
    if (col) out[path] = { col, dir: fs.dir === 'desc' ? 'desc' : 'asc' };
  }
  return out;
}

/**
 * Reads persisted settings, falling back to defaults for anything missing or
 * corrupt. Merging per-key rather than trusting the blob means a settings file
 * written by an older version never leaves a field undefined.
 */
export function loadSettings(): PersistedSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw);
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      // The compact list view no longer has a toolbar button; a window saved
      // in it reopens in the columns view rather than in a mode with no way
      // back.
      viewMode: parsed.viewMode === 'icons' ? 'icons' : 'details',
      density: parsed.density === 'comfortable' ? 'comfortable' : 'compact',
      // Before sorts were per folder there was one global sort: it becomes
      // the default for folders you haven't sorted.
      defaultSortCol: validSortCol(parsed.defaultSortCol ?? parsed.sortCol) ?? 'name',
      defaultSortDir: (parsed.defaultSortDir ?? parsed.sortDir) === 'desc' ? 'desc' : 'asc',
      folderSorts: sanitizeFolderSorts(parsed.folderSorts),
      // Grouping was one setting for every folder; folders now keep their
      // own, and start without groups.
      defaultGroupBy: validGroup(parsed.defaultGroupBy) ?? 'none',
      folderGroups: sanitizeFolderGroups(parsed.folderGroups),
      columnWidths: { ...DEFAULT_COLUMN_WIDTHS, ...(parsed.columnWidths ?? {}) },
      // Re-clamp on read: the window may be narrower than when this was saved,
      // and a hand-edited value should never escape the bounds.
      previewOpen: parsed.previewOpen === true,
      previewWidth: clampPreviewWidth(parsed.previewWidth ?? DEFAULT_PREVIEW_WIDTH),
      previewHeight: clampPreviewHeight(parsed.previewHeight ?? DEFAULT_PREVIEW_HEIGHT),
      iconSize: clampIconSize(parsed.iconSize ?? DEFAULT_ICON_SIZE),
      dateColumn: validDateField(parsed.dateColumn),
      preferredTerminal:
        typeof parsed.preferredTerminal === 'string' ? parsed.preferredTerminal : 'auto',
      agentProfiles: sanitizeProfiles(parsed.agentProfiles),
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

/** Accepts any object carrying the persisted fields, so slices can pass state directly. */
export function persistSettings(s: PersistedSettings): void {
  const payload: PersistedSettings = {
    viewMode: s.viewMode,
    density: s.density,
    defaultSortCol: s.defaultSortCol,
    defaultSortDir: s.defaultSortDir,
    folderSorts: s.folderSorts,
    defaultGroupBy: s.defaultGroupBy,
    folderGroups: s.folderGroups,
    showHidden: s.showHidden,
    foldersFirst: s.foldersFirst,
    columnWidths: s.columnWidths,
    previewOpen: s.previewOpen,
    previewWidth: s.previewWidth,
    previewHeight: s.previewHeight,
    iconSize: s.iconSize,
    dateColumn: s.dateColumn,
    preferredTerminal: s.preferredTerminal,
    agentProfiles: s.agentProfiles,
  };
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(payload));
  } catch {
    // A full or unavailable quota must not break the interaction that
    // triggered the save.
  }
}
