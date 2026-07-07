import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import type {
  FileEntry, DirListing, QuickLocation, ItemInfo,
  SortCol, SortDir, ViewMode, Toast, ContextMenuState,
} from './types';

let toastCounter = 0;

interface AppState {
  // Navigation
  currentPath: string;
  history: string[];
  historyIndex: number;

  // Contents
  entries: FileEntry[];
  loading: boolean;
  error: string | null;

  // Selection
  selected: Set<string>;
  lastSelectedPath: string | null;

  // View
  viewMode: ViewMode;
  sortCol: SortCol;
  sortDir: SortDir;
  showHidden: boolean;
  searchQuery: string;

  // Clipboard
  clipboard: { op: 'copy' | 'cut'; paths: string[] } | null;

  // UI state
  renamingPath: string | null;
  propertiesPath: string | null;
  propertiesInfo: ItemInfo | null;
  contextMenu: ContextMenuState | null;

  // Toasts
  toasts: Toast[];

  // Quick locations
  quickLocations: QuickLocation[];
  volumes: QuickLocation[];
  customLocations: QuickLocation[];

  // ── Navigation ──
  navigate: (path: string, push?: boolean) => Promise<void>;
  goBack: () => void;
  goForward: () => void;
  goUp: () => void;
  refresh: () => Promise<void>;

  // ── Selection ──
  select: (path: string, multi?: boolean) => void;
  selectRange: (paths: string[]) => void;
  setSelected: (paths: string[]) => void;
  selectAll: () => void;
  clearSelection: () => void;

  // ── Sorting / view ──
  setSortCol: (col: SortCol) => void;
  setViewMode: (mode: ViewMode) => void;
  setSearchQuery: (q: string) => void;
  toggleHidden: () => Promise<void>;

  // ── File operations ──
  openSelected: () => Promise<void>;
  openInTerminal: (path: string) => Promise<void>;
  createFolder: (name: string) => Promise<void>;
  createFile: (name: string) => Promise<void>;
  renameItem: (from: string, newName: string) => Promise<void>;
  trashSelected: () => Promise<void>;
  copySelected: () => void;
  cutSelected: () => void;
  paste: () => Promise<void>;

  // ── UI state setters ──
  setRenaming: (path: string | null) => void;
  openProperties: (path: string) => Promise<void>;
  closeProperties: () => void;
  setContextMenu: (menu: ContextMenuState | null) => void;

  // ── Toasts ──
  addToast: (message: string, type?: Toast['type']) => void;
  dismissToast: (id: string) => void;

  // ── Quick locations ──
  loadQuickLocations: () => Promise<void>;
  pinToSidebar: (path: string, name: string) => void;
  unpinFromSidebar: (path: string) => void;
}

export const useAppStore = create<AppState>((set, get) => ({
  currentPath: '',
  history: [],
  historyIndex: -1,
  entries: [],
  loading: false,
  error: null,
  selected: new Set(),
  lastSelectedPath: null,
  viewMode: 'details',
  sortCol: 'name',
  sortDir: 'asc',
  showHidden: false,
  searchQuery: '',
  clipboard: null,
  renamingPath: null,
  propertiesPath: null,
  propertiesInfo: null,
  contextMenu: null,
  toasts: [],
  quickLocations: [],
  volumes: [],
  customLocations: [],

  // ── Navigation ──────────────────────────────────────────
  navigate: async (path, push = true) => {
    const { history, historyIndex, showHidden } = get();
    set({ loading: true, error: null, selected: new Set(), searchQuery: '', contextMenu: null });
    try {
      const listing: DirListing = await invoke('list_directory', { path, showHidden });
      const newHistory = push
        ? [...history.slice(0, historyIndex + 1), listing.path]
        : history;
      set({
        currentPath: listing.path,
        entries: listing.entries,
        loading: false,
        history: newHistory,
        historyIndex: push ? newHistory.length - 1 : historyIndex,
      });
    } catch (e) {
      set({ loading: false, error: String(e) });
      get().addToast(String(e), 'error');
    }
  },

  goBack: () => {
    const { history, historyIndex, navigate } = get();
    if (historyIndex > 0) {
      set({ historyIndex: historyIndex - 1 });
      navigate(history[historyIndex - 1], false);
    }
  },

  goForward: () => {
    const { history, historyIndex, navigate } = get();
    if (historyIndex < history.length - 1) {
      set({ historyIndex: historyIndex + 1 });
      navigate(history[historyIndex + 1], false);
    }
  },

  goUp: () => {
    const { currentPath, navigate } = get();
    if (!currentPath || currentPath === '/') return;
    const parts = currentPath.split('/').filter(Boolean);
    if (!parts.length) return;
    parts.pop();
    navigate(parts.length ? '/' + parts.join('/') : '/');
  },

  refresh: async () => {
    const { currentPath, showHidden } = get();
    if (!currentPath) return;
    set({ loading: true, error: null });
    try {
      const listing: DirListing = await invoke('list_directory', { path: currentPath, showHidden });
      set({ entries: listing.entries, loading: false });
    } catch (e) {
      set({ loading: false, error: String(e) });
    }
  },

  // ── Selection ───────────────────────────────────────────
  select: (path, multi = false) => {
    const { selected } = get();
    if (multi) {
      const next = new Set(selected);
      if (next.has(path)) next.delete(path); else next.add(path);
      set({ selected: next, lastSelectedPath: path });
    } else {
      set({ selected: new Set([path]), lastSelectedPath: path });
    }
  },

  selectRange: (paths) => {
    set({ selected: new Set(paths), lastSelectedPath: paths[paths.length - 1] ?? null });
  },

  setSelected: (paths) => {
    set({ selected: new Set(paths) });
  },

  selectAll: () => {
    const { entries } = get();
    set({ selected: new Set(entries.map(e => e.path)) });
  },

  clearSelection: () => set({ selected: new Set(), lastSelectedPath: null }),

  // ── Sorting / view ──────────────────────────────────────
  setSortCol: (col) => {
    const { sortCol, sortDir } = get();
    set(sortCol === col
      ? { sortDir: sortDir === 'asc' ? 'desc' : 'asc' }
      : { sortCol: col, sortDir: 'asc' }
    );
  },

  setViewMode: (mode) => set({ viewMode: mode }),
  setSearchQuery: (q) => set({ searchQuery: q }),

  toggleHidden: async () => {
    const { showHidden, currentPath } = get();
    const next = !showHidden;
    set({ showHidden: next });
    try {
      const listing: DirListing = await invoke('list_directory', { path: currentPath, showHidden: next });
      set({ entries: listing.entries });
    } catch {}
  },

  // ── File operations ─────────────────────────────────────
  openSelected: async () => {
    const { selected, entries, navigate, addToast } = get();
    if (!selected.size) return;
    const path = [...selected][0];
    const item = entries.find(e => e.path === path);
    if (!item) return;
    if (item.is_dir) { navigate(path); return; }
    try {
      await invoke('open_file', { path });
    } catch (e) {
      addToast(`Cannot open: ${String(e)}`, 'error');
    }
  },

  openInTerminal: async (path) => {
    try {
      await invoke('open_in_terminal', { path });
    } catch (e) {
      get().addToast(`Cannot open terminal: ${String(e)}`, 'error');
    }
  },

  createFolder: async (name) => {
    const { currentPath, refresh, addToast } = get();
    const newPath = currentPath === '/' ? `/${name}` : `${currentPath}/${name}`;
    try {
      await invoke('create_folder', { path: newPath });
      await refresh();
      // Start renaming the new folder immediately
      set({ selected: new Set([newPath]) });
      addToast(`📁 Created "${name}"`, 'success');
    } catch (e) {
      addToast(`Failed to create folder: ${String(e)}`, 'error');
    }
  },

  createFile: async (name) => {
    const { currentPath, refresh, addToast } = get();
    const newPath = currentPath === '/' ? `/${name}` : `${currentPath}/${name}`;
    try {
      await invoke('create_file', { path: newPath });
      await refresh();
      set({ selected: new Set([newPath]) });
      addToast(`📄 Created "${name}"`, 'success');
    } catch (e) {
      addToast(`Failed to create file: ${String(e)}`, 'error');
    }
  },

  renameItem: async (from, newName) => {
    const { refresh, addToast } = get();
    const dir = from.split('/').slice(0, -1).join('/') || '/';
    const to = dir === '/' ? `/${newName}` : `${dir}/${newName}`;
    set({ renamingPath: null });
    if (from === to) return;
    try {
      await invoke('rename_item', { from, to });
      await refresh();
      set({ selected: new Set([to]) });
      addToast(`✏️ Renamed to "${newName}"`, 'success');
    } catch (e) {
      addToast(`Rename failed: ${String(e)}`, 'error');
    }
  },

  trashSelected: async () => {
    const { selected, refresh, addToast, clearSelection } = get();
    if (!selected.size) return;
    const paths = [...selected];
    try {
      await invoke('trash_items', { paths });
      clearSelection();
      await refresh();
      addToast(`🗑️ Moved ${paths.length} item${paths.length > 1 ? 's' : ''} to Trash`, 'success');
    } catch (e) {
      addToast(`Delete failed: ${String(e)}`, 'error');
    }
  },

  copySelected: () => {
    const { selected, addToast } = get();
    if (!selected.size) return;
    const paths = [...selected];
    set({ clipboard: { op: 'copy', paths } });
    addToast(`📋 Copied ${paths.length} item${paths.length > 1 ? 's' : ''}`, 'info');
  },

  cutSelected: () => {
    const { selected, addToast } = get();
    if (!selected.size) return;
    const paths = [...selected];
    set({ clipboard: { op: 'cut', paths } });
    addToast(`✂️ Cut ${paths.length} item${paths.length > 1 ? 's' : ''}`, 'info');
  },

  paste: async () => {
    const { clipboard, currentPath, entries, refresh, addToast } = get();
    if (!clipboard) return;

    const existingNames = new Set(entries.map(e => e.name));

    const getDestPath = (srcPath: string): string => {
      const srcName = srcPath.split('/').pop() ?? srcPath;
      let destName = srcName;
      // Resolve conflicts
      if (existingNames.has(destName) && clipboard.op === 'copy') {
        const extIdx = srcName.lastIndexOf('.');
        const base = extIdx > 0 ? srcName.slice(0, extIdx) : srcName;
        const ext  = extIdx > 0 ? srcName.slice(extIdx) : '';
        let n = 2;
        while (existingNames.has(`${base} copy${n > 2 ? ' ' + n : ''}${ext}`)) n++;
        destName = `${base} copy${n > 2 ? ' ' + n : ''}${ext}`;
      }
      return currentPath === '/' ? `/${destName}` : `${currentPath}/${destName}`;
    };

    try {
      for (const src of clipboard.paths) {
        const dst = getDestPath(src);
        if (src === dst) continue;
        if (clipboard.op === 'copy') {
          await invoke('copy_item', { from: src, to: dst });
        } else {
          await invoke('move_item', { from: src, to: dst });
        }
      }
      if (clipboard.op === 'cut') set({ clipboard: null });
      await refresh();
      addToast(`📋 Pasted ${clipboard.paths.length} item${clipboard.paths.length > 1 ? 's' : ''}`, 'success');
    } catch (e) {
      addToast(`Paste failed: ${String(e)}`, 'error');
    }
  },

  // ── UI state ────────────────────────────────────────────
  setRenaming: (path) => set({ renamingPath: path }),

  openProperties: async (path) => {
    set({ propertiesPath: path, propertiesInfo: null });
    try {
      const info: ItemInfo = await invoke('get_item_info', { path });
      set({ propertiesInfo: info });
    } catch (e) {
      get().addToast(`Properties error: ${String(e)}`, 'error');
    }
  },

  closeProperties: () => set({ propertiesPath: null, propertiesInfo: null }),

  setContextMenu: (menu) => set({ contextMenu: menu }),

  // ── Toasts ──────────────────────────────────────────────
  addToast: (message, type = 'info') => {
    const id = String(++toastCounter);
    set(s => ({ toasts: [...s.toasts, { id, message, type }] }));
    setTimeout(() => {
      set(s => ({ toasts: s.toasts.filter(t => t.id !== id) }));
    }, 3000);
  },

  dismissToast: (id) => set(s => ({ toasts: s.toasts.filter(t => t.id !== id) })),

  // ── Quick locations ─────────────────────────────────────
  loadQuickLocations: async () => {
    // Load custom locations from local storage
    try {
      const stored = localStorage.getItem('filemanager_custom_locations');
      if (stored) {
        set({ customLocations: JSON.parse(stored) });
      }
    } catch {}

    try {
      const locations: QuickLocation[] = await invoke('get_quick_locations');
      set({ quickLocations: locations });
    } catch {}

    try {
      const vols: QuickLocation[] = await invoke('get_volumes');
      set({ volumes: vols });
    } catch {}
  },

  pinToSidebar: (path: string, name: string) => {
    const { customLocations, addToast } = get();
    if (customLocations.some(l => l.path === path)) return; // Already pinned
    const newLocations = [...customLocations, { name, path, icon: 'folder' }];
    set({ customLocations: newLocations });
    localStorage.setItem('filemanager_custom_locations', JSON.stringify(newLocations));
    addToast(`Pinned "${name}" to sidebar`, 'success');
  },

  unpinFromSidebar: (path: string) => {
    const { customLocations } = get();
    const newLocations = customLocations.filter(l => l.path !== path);
    set({ customLocations: newLocations });
    localStorage.setItem('filemanager_custom_locations', JSON.stringify(newLocations));
  },
}));
