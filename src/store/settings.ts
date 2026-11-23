import type { AgentProfile, Density, GroupBy, SortCol, SortDir, ViewMode, ColumnWidths } from '../types';

export const SETTINGS_KEY = 'filemanager_settings';
export const LOCATIONS_KEY = 'filemanager_custom_locations';

/** The subset of store state that survives a restart. */
export interface PersistedSettings {
  viewMode: ViewMode;
  density: Density;
  sortCol: SortCol;
  sortDir: SortDir;
  showHidden: boolean;
  foldersFirst: boolean;
  groupBy: GroupBy;
  columnWidths: ColumnWidths;
  previewOpen: boolean;
  previewWidth: number;
  /** Icon-view icon size in CSS px. */
  iconSize: number;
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
export const PREVIEW_W_MAX = 1000;
export const DEFAULT_PREVIEW_WIDTH = 420;

export function clampPreviewWidth(w: number): number {
  if (!Number.isFinite(w)) return DEFAULT_PREVIEW_WIDTH;
  return Math.round(Math.min(Math.max(w, PREVIEW_W_MIN), PREVIEW_W_MAX));
}

export const DEFAULT_SETTINGS: PersistedSettings = {
  viewMode: 'details',
  density: 'compact',
  sortCol: 'name',
  sortDir: 'asc',
  showHidden: false,
  foldersFirst: true,
  groupBy: 'none',
  columnWidths: DEFAULT_COLUMN_WIDTHS,
  previewOpen: false,
  previewWidth: DEFAULT_PREVIEW_WIDTH,
  iconSize: DEFAULT_ICON_SIZE,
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
      groupBy: ['none', 'kind', 'date', 'size', 'name'].includes(parsed.groupBy)
        ? parsed.groupBy
        : 'none',
      columnWidths: { ...DEFAULT_COLUMN_WIDTHS, ...(parsed.columnWidths ?? {}) },
      // Re-clamp on read: the window may be narrower than when this was saved,
      // and a hand-edited value should never escape the bounds.
      previewOpen: parsed.previewOpen === true,
      previewWidth: clampPreviewWidth(parsed.previewWidth ?? DEFAULT_PREVIEW_WIDTH),
      iconSize: clampIconSize(parsed.iconSize ?? DEFAULT_ICON_SIZE),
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
    sortCol: s.sortCol,
    sortDir: s.sortDir,
    showHidden: s.showHidden,
    foldersFirst: s.foldersFirst,
    groupBy: s.groupBy,
    columnWidths: s.columnWidths,
    previewOpen: s.previewOpen,
    previewWidth: s.previewWidth,
    iconSize: s.iconSize,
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
