import type { SortCol, SortDir, ViewMode, ColumnWidths } from '../types';

export const SETTINGS_KEY = 'filemanager_settings';
export const LOCATIONS_KEY = 'filemanager_custom_locations';

/** The subset of store state that survives a restart. */
export interface PersistedSettings {
  viewMode: ViewMode;
  sortCol: SortCol;
  sortDir: SortDir;
  showHidden: boolean;
  foldersFirst: boolean;
  columnWidths: ColumnWidths;
  previewOpen: boolean;
  previewWidth: number;
}

export const DEFAULT_COLUMN_WIDTHS: ColumnWidths = { size: 90, modified: 150 };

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
  sortCol: 'name',
  sortDir: 'asc',
  showHidden: false,
  foldersFirst: true,
  columnWidths: DEFAULT_COLUMN_WIDTHS,
  previewOpen: false,
  previewWidth: DEFAULT_PREVIEW_WIDTH,
};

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
      columnWidths: { ...DEFAULT_COLUMN_WIDTHS, ...(parsed.columnWidths ?? {}) },
      // Re-clamp on read: the window may be narrower than when this was saved,
      // and a hand-edited value should never escape the bounds.
      previewOpen: parsed.previewOpen === true,
      previewWidth: clampPreviewWidth(parsed.previewWidth ?? DEFAULT_PREVIEW_WIDTH),
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

/** Accepts any object carrying the persisted fields, so slices can pass state directly. */
export function persistSettings(s: PersistedSettings): void {
  const payload: PersistedSettings = {
    viewMode: s.viewMode,
    sortCol: s.sortCol,
    sortDir: s.sortDir,
    showHidden: s.showHidden,
    foldersFirst: s.foldersFirst,
    columnWidths: s.columnWidths,
    previewOpen: s.previewOpen,
    previewWidth: s.previewWidth,
  };
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(payload));
  } catch {
    // A full or unavailable quota must not break the interaction that
    // triggered the save.
  }
}
