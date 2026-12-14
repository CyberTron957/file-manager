import type { DateField, Density, FolderSort, GroupBy, SortCol, SortDir, ViewMode, ColumnWidths } from '../../types';
import type { SliceCreator } from '../types';
import {
  loadSettings, persistSettings,
  DEFAULT_COLUMN_WIDTHS, clampPreviewWidth, clampPreviewHeight, clampIconSize,
  folderDefaults, rememberFor,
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
  /** The current folder's grouping (its own, or the default). */
  groupBy: GroupBy;
  defaultGroupBy: GroupBy;
  folderGroups: Record<string, GroupBy>;
  columnWidths: ColumnWidths;
  searchQuery: string;
  previewOpen: boolean;
  previewWidth: number;
  previewHeight: number;
  iconSize: number;
  /** The date column's field while sorting by a non-date column. */
  dateColumn: DateField;

  /**
   * Sorts the current folder by `col` and remembers it for that folder.
   * Without `dir`, the active column flips and a new column starts ascending.
   */
  setSortCol: (col: SortCol, dir?: SortDir) => void;
  /** Re-reads the remembered sort and grouping for the folder now shown. */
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
  /** Groups the current folder and remembers it for that folder. */
  setGroupBy: (groupBy: GroupBy) => void;
  setColumnWidth: (col: keyof ColumnWidths, width: number) => void;
  resetColumnWidths: () => void;
  togglePreview: () => void;
  setPreviewOpen: (open: boolean) => void;
  setPreviewWidth: (width: number) => void;
  commitPreviewWidth: () => void;
  setPreviewHeight: (height: number) => void;
  commitPreviewHeight: () => void;
  setIconSize: (size: number) => void;
}

/**
 * Density is a stylesheet concern (row, sidebar and footer sizes all hang off
 * `data-density` on the root), so it's mirrored onto <html> as it changes.
 */
function applyDensity(density: Density) {
  if (typeof document !== 'undefined') document.documentElement.dataset.density = density;
}

/** The home folder, from the sidebar's places (or the path's own /Users/name). */
function homeFor(path: string, places: { path: string; icon?: string }[]): string {
  return places.find(l => l.icon === 'home')?.path ?? /^\/Users\/[^/]+/.exec(path)?.[0] ?? '';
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
    groupBy: initial.defaultGroupBy,
    defaultGroupBy: initial.defaultGroupBy,
    folderGroups: initial.folderGroups,
    columnWidths: initial.columnWidths,
    searchQuery: '',
    // Quick Look is a window of its own now: like Finder's, it starts closed
    // rather than popping up with every window (and the hidden one) at launch.
    previewOpen: false,
    previewWidth: initial.previewWidth,
    previewHeight: initial.previewHeight,
    iconSize: initial.iconSize,
    dateColumn: initial.dateColumn,

    setSortCol: (col, dir) => {
      const { sortCol, sortDir, currentPath, folderSorts } = get();
      const nextDir: SortDir = dir ?? (sortCol === col ? (sortDir === 'asc' ? 'desc' : 'asc') : 'asc');
      if (!currentPath) {
        set({ sortCol: col, sortDir: nextDir });
        return;
      }
      // Re-inserted so key order tracks recency; the oldest fall off the front.
      const next: Record<string, FolderSort> = rememberFor(folderSorts, currentPath, { col, dir: nextDir });
      set({ sortCol: col, sortDir: nextDir, folderSorts: next });
      persistSettings(get());
    },

    applyFolderSort: () => {
      const s = get();
      const d = folderDefaults(s.currentPath, homeFor(s.currentPath, s.quickLocations ?? []), s);
      const fs = s.folderSorts[s.currentPath];
      const col = fs?.col ?? d.col;
      const dir = fs?.dir ?? d.dir;
      const group = s.folderGroups[s.currentPath] ?? d.group;
      if (col !== s.sortCol || dir !== s.sortDir || group !== s.groupBy) set({ sortCol: col, sortDir: dir, groupBy: group });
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
      const { currentPath, folderGroups } = get();
      if (!currentPath) { set({ groupBy }); return; }
      set({ groupBy, folderGroups: rememberFor(folderGroups, currentPath, groupBy) });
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

    // Same live-vs-commit split as the width — see `setPreviewWidth`.
    setPreviewHeight: (height) => set({ previewHeight: clampPreviewHeight(height) }),

    commitPreviewHeight: () => persistSettings(get()),

    setIconSize: (size) => {
      set({ iconSize: clampIconSize(size) });
      persistSettings(get());
    },
  };
};
