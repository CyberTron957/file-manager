import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import type { FileEntry, DirListing, QuickLocation, SortCol, SortDir } from './types';

interface AppState {
  // Navigation
  currentPath: string;
  history: string[];
  historyIndex: number;

  // Directory contents
  entries: FileEntry[];
  loading: boolean;
  error: string | null;

  // Selection
  selected: Set<string>;

  // Quick locations
  quickLocations: QuickLocation[];

  // Sorting
  sortCol: SortCol;
  sortDir: SortDir;

  // Settings
  showHidden: boolean;

  // Actions
  navigate: (path: string, push?: boolean) => Promise<void>;
  goBack: () => void;
  goForward: () => void;
  goUp: () => void;
  refresh: () => Promise<void>;

  select: (path: string, multi?: boolean, range?: boolean) => void;
  selectAll: () => void;
  clearSelection: () => void;

  setSortCol: (col: SortCol) => void;
  toggleHidden: () => void;

  loadQuickLocations: () => Promise<void>;
}

export const useAppStore = create<AppState>((set, get) => ({
  currentPath: '',
  history: [],
  historyIndex: -1,
  entries: [],
  loading: false,
  error: null,
  selected: new Set(),
  quickLocations: [],
  sortCol: 'name',
  sortDir: 'asc',
  showHidden: false,

  navigate: async (path: string, push = true) => {
    const { history, historyIndex, showHidden } = get();

    set({ loading: true, error: null, selected: new Set() });

    try {
      const listing: DirListing = await invoke('list_directory', {
        path,
        showHidden,
      });

      const newHistory = push
        ? [...history.slice(0, historyIndex + 1), path]
        : history;
      const newIndex = push ? newHistory.length - 1 : historyIndex;

      set({
        currentPath: listing.path,
        entries: listing.entries,
        loading: false,
        history: newHistory,
        historyIndex: newIndex,
      });
    } catch (e) {
      set({ loading: false, error: String(e) });
    }
  },

  goBack: () => {
    const { history, historyIndex, navigate } = get();
    if (historyIndex > 0) {
      const path = history[historyIndex - 1];
      set({ historyIndex: historyIndex - 1 });
      navigate(path, false);
    }
  },

  goForward: () => {
    const { history, historyIndex, navigate } = get();
    if (historyIndex < history.length - 1) {
      const path = history[historyIndex + 1];
      set({ historyIndex: historyIndex + 1 });
      navigate(path, false);
    }
  },

  goUp: () => {
    const { currentPath, navigate } = get();
    if (!currentPath || currentPath === '/') return;
    const parts = currentPath.split('/').filter(Boolean);
    if (parts.length === 0) return;
    parts.pop();
    const parent = parts.length === 0 ? '/' : '/' + parts.join('/');
    navigate(parent);
  },

  refresh: async () => {
    const { currentPath, navigate } = get();
    if (currentPath) {
      // re-navigate without pushing history
      const { history, historyIndex, showHidden } = get();
      set({ loading: true, error: null });
      try {
        const listing: DirListing = await invoke('list_directory', {
          path: currentPath,
          showHidden,
        });
        set({ entries: listing.entries, loading: false });
      } catch (e) {
        set({ loading: false, error: String(e) });
      }
    }
  },

  select: (path: string, multi = false, _range = false) => {
    const { selected } = get();
    if (multi) {
      const next = new Set(selected);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      set({ selected: next });
    } else {
      set({ selected: new Set([path]) });
    }
  },

  selectAll: () => {
    const { entries } = get();
    set({ selected: new Set(entries.map((e) => e.path)) });
  },

  clearSelection: () => set({ selected: new Set() }),

  setSortCol: (col: SortCol) => {
    const { sortCol, sortDir } = get();
    if (sortCol === col) {
      set({ sortDir: sortDir === 'asc' ? 'desc' : 'asc' });
    } else {
      set({ sortCol: col, sortDir: 'asc' });
    }
  },

  toggleHidden: async () => {
    const { showHidden, currentPath } = get();
    set({ showHidden: !showHidden });
    // Re-load with new hidden setting
    const listing: DirListing = await invoke('list_directory', {
      path: currentPath,
      showHidden: !showHidden,
    });
    set({ entries: listing.entries });
  },

  loadQuickLocations: async () => {
    try {
      const locations: QuickLocation[] = await invoke('get_quick_locations');
      set({ quickLocations: locations });
    } catch (e) {
      console.error('Failed to load quick locations:', e);
    }
  },
}));
