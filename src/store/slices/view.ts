import type { DateField, Density, FolderSort, GroupBy, SortCol, SortDir, ViewMode, ColumnWidths } from '../../types';
import type { SliceCreator } from '../types';
import {
  loadSettings, persistSettings,
  DEFAULT_COLUMN_WIDTHS, clampPreviewWidth, clampIconSize,
  MAX_FOLDER_SORTS,
} from '../settings';

/** Keeps a resized column usable — narrow enough to shrink, wide enough to read. */
const MIN_COL_W = 56;
const MAX_COL_W = 500;

export interface ViewSlice {
  viewMode: ViewMode;
  density: Density;
  /** The current folder's sort (its own, or the default). */
  sortCol: SortCol;
  sortDir: SortDir;
  defaultSortCol: SortCol;
  defaultSortDir: SortDir;
  folderSorts: Record<string, FolderSort>;
  showHidden: boolean;

  foldersFirst: boolean;
  groupBy: GroupBy;
  columnWidths: ColumnWidths;
  searchQuery: string;
  previewOpen: boolean;
  previewWidth: number;
  iconSize: number;
  /** The date column's field while sorting by a non-date column. */
  dateColumn: DateField;

  /**
   * Sorts the current folder by `col` and remembers it for that folder.
   * Without `dir`, the active column flips and a new column starts ascending.
   */
  setSortCol: (col: SortCol, dir?: SortDir) => void;
  /** Re-reads the remembered sort for the folder now shown. */
  applyFolderSort: () => void;
  /**
   * Show `field` in the date column. While a date sort is active the sort
   * follows, so the sorted column is always the one on screen.
   */
  setDateColumn: (field: DateField) => void;
  setViewMode: (mode: ViewMode) => void;
  setDensity: (density: Density) => void;
  setSearchQuery: (q: string) => void;
  toggleHidden: () => Promise<void>;
  toggleFoldersFirst: () => void;
  setGroupBy: (groupBy: GroupBy) => void;
  setColumnWidth: (col: keyof ColumnWidths, width: number) => void;
  resetColumnWidths: () => void;
  togglePreview: () => void;
  setPreviewOpen: (open: boolean) => void;
  setPreviewWidth: (width: number) => void;
  commitPreviewWidth: () => void;
  setIconSize: (size: number) => void;
}

/**
 * Density is a stylesheet concern (row, sidebar and footer sizes all hang off
 * `data-density` on the root), so it's mirrored onto <html> as it changes.
 */
function applyDensity(density: Density) {
  if (typeof document !== 'undefined') document.documentElement.dataset.density = density;
}

export const createViewSlice: SliceCreator<ViewSlice> = (set, get) => {
  const initial = loadSettings();
  applyDensity(initial.density);

  return {
    viewMode: initial.viewMode,
    density: initial.density,
    sortCol: initial.defaultSortCol,
    sortDir: initial.defaultSortDir,
    defaultSortCol: initial.defaultSortCol,
    defaultSortDir: initial.defaultSortDir,
    folderSorts: initial.folderSorts,
    showHidden: initial.showHidden,
    foldersFirst: initial.foldersFirst,
    groupBy: initial.groupBy,
    columnWidths: initial.columnWidths,
    searchQuery: '',
    previewOpen: initial.previewOpen,
    previewWidth: initial.previewWidth,
    iconSize: initial.iconSize,
    dateColumn: initial.dateColumn,

    setSortCol: (col, dir) => {
      const { sortCol, sortDir, currentPath, folderSorts } = get();
      const nextDir: SortDir = dir ?? (sortCol === col ? (sortDir === 'asc' ? 'desc' : 'asc') : 'asc');
      if (!currentPath) {
        set({ sortCol: col, sortDir: nextDir });
        return;
      }
      // Re-insert so key order tracks recency; the oldest fall off the front.
      const { [currentPath]: _, ...rest } = folderSorts;
      const next: Record<string, FolderSort> = { ...rest, [currentPath]: { col, dir: nextDir } };
      const keys = Object.keys(next);
      for (const k of keys.slice(0, Math.max(0, keys.length - MAX_FOLDER_SORTS))) delete next[k];
      set({ sortCol: col, sortDir: nextDir, folderSorts: next });
      persistSettings(get());
    },

    applyFolderSort: () => {
      const { currentPath, folderSorts, defaultSortCol, defaultSortDir, sortCol, sortDir } = get();
      const fs = folderSorts[currentPath];
      const col = fs?.col ?? defaultSortCol;
      const dir = fs?.dir ?? defaultSortDir;
      if (col !== sortCol || dir !== sortDir) set({ sortCol: col, sortDir: dir });
    },

    setDateColumn: (field) => {
      const { sortCol, sortDir } = get();
      set({ dateColumn: field });
      persistSettings(get());
      const dateSort = sortCol === 'modified' || sortCol === 'created' || sortCol === 'opened' || sortCol === 'added';
      if (dateSort && sortCol !== field) get().setSortCol(field, sortDir);
    },

    setViewMode: (mode) => {
      set({ viewMode: mode });
      persistSettings(get());
      // The Size column only exists in details view — loadFolderSizes starts
      // the walk on entry and cancels it (and its bookkeeping) on the way out.
      void get().loadFolderSizes(get().currentPath);
    },

    setDensity: (density) => {
      applyDensity(density);
      set({ density });
      persistSettings(get());
    },

    setSearchQuery: (q) => set({ searchQuery: q }),

    toggleHidden: async () => {
      set({ showHidden: !get().showHidden });
      persistSettings(get());
      // The hidden flag is applied by the Rust listing, so a refetch is required.
      await get().refresh();
    },

    toggleFoldersFirst: () => {
      set({ foldersFirst: !get().foldersFirst });
      persistSettings(get());
    },

    setGroupBy: (groupBy) => {
      set({ groupBy });
      persistSettings(get());
    },

    setColumnWidth: (col, width) => {
      const clamped = Math.max(MIN_COL_W, Math.min(MAX_COL_W, Math.round(width)));
      set({ columnWidths: { ...get().columnWidths, [col]: clamped } });
      persistSettings(get());
    },

    resetColumnWidths: () => {
      set({ columnWidths: DEFAULT_COLUMN_WIDTHS });
      persistSettings(get());
    },

    togglePreview: () => {
      set({ previewOpen: !get().previewOpen });
      persistSettings(get());
    },

    setPreviewOpen: (open) => {
      if (get().previewOpen === open) return;
      set({ previewOpen: open });
      persistSettings(get());
    },

    // Deliberately does not persist: this fires on every pointermove during a
    // resize drag, and a synchronous localStorage write per frame is wasteful.
    // `commitPreviewWidth` saves once the drag ends.
    setPreviewWidth: (width) => set({ previewWidth: clampPreviewWidth(width) }),

    commitPreviewWidth: () => persistSettings(get()),

    setIconSize: (size) => {
      set({ iconSize: clampIconSize(size) });
      persistSettings(get());
    },
  };
};
