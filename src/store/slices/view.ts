import type { Density, GroupBy, SortCol, ViewMode, ColumnWidths } from '../../types';
import type { SliceCreator } from '../types';
import {
  loadSettings, persistSettings,
  DEFAULT_COLUMN_WIDTHS, clampPreviewWidth, clampIconSize,
} from '../settings';

/** Keeps a resized column usable — narrow enough to shrink, wide enough to read. */
const MIN_COL_W = 56;
const MAX_COL_W = 500;

export interface ViewSlice {
  viewMode: ViewMode;
  density: Density;
  sortCol: SortCol;
  sortDir: 'asc' | 'desc';
  showHidden: boolean;
  foldersFirst: boolean;
  groupBy: GroupBy;
  columnWidths: ColumnWidths;
  searchQuery: string;
  previewOpen: boolean;
  previewWidth: number;
  iconSize: number;

  setSortCol: (col: SortCol) => void;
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
    sortCol: initial.sortCol,
    sortDir: initial.sortDir,
    showHidden: initial.showHidden,
    foldersFirst: initial.foldersFirst,
    groupBy: initial.groupBy,
    columnWidths: initial.columnWidths,
    searchQuery: '',
    previewOpen: initial.previewOpen,
    previewWidth: initial.previewWidth,
    iconSize: initial.iconSize,

    // Clicking the active column flips direction; a new column starts ascending.
    setSortCol: (col) => {
      const { sortCol, sortDir } = get();
      set(sortCol === col
        ? { sortDir: sortDir === 'asc' ? 'desc' : 'asc' }
        : { sortCol: col, sortDir: 'asc' }
      );
      persistSettings(get());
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
