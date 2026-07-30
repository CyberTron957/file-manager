import type { SliceCreator } from '../types';

export interface SelectionSlice {
  selected: Set<string>;
  /** Anchor for shift-range selection. */
  anchorPath: string | null;
  /** Keyboard cursor — the row arrows move from and that scrolls into view. */
  cursorPath: string | null;

  select: (path: string, multi?: boolean) => void;
  selectTo: (paths: string[], cursor: string | null) => void;
  setSelected: (paths: string[], cursor?: string | null) => void;
  setCursor: (path: string | null) => void;
  selectAll: () => void;
  clearSelection: () => void;
}

export const createSelectionSlice: SliceCreator<SelectionSlice> = (set, get) => ({
  selected: new Set(),
  anchorPath: null,
  cursorPath: null,

  select: (path, multi = false) => {
    const { selected } = get();
    if (multi) {
      const next = new Set(selected);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      set({ selected: next, anchorPath: path, cursorPath: path });
    } else {
      set({ selected: new Set([path]), anchorPath: path, cursorPath: path });
    }
  },

  // Range selection deliberately leaves the anchor untouched, so successive
  // shift-clicks keep extending from the original origin.
  selectTo: (paths, cursor) => {
    set({ selected: new Set(paths), cursorPath: cursor });
  },

  setSelected: (paths, cursor) => {
    const fallback = paths[paths.length - 1] ?? null;
    const next = cursor === undefined ? fallback : cursor;
    set({ selected: new Set(paths), cursorPath: next, anchorPath: next });
  },

  setCursor: (path) => set({ cursorPath: path, anchorPath: path }),

  selectAll: () => {
    const { entries } = get();
    set({ selected: new Set(entries.map(e => e.path)) });
  },

  clearSelection: () => set({ selected: new Set(), anchorPath: null, cursorPath: null }),
});
