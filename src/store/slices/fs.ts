import { invoke } from '@tauri-apps/api/core';
import type { FileEntry, DirListing, TransferResult } from '../../types';
import type { SliceCreator } from '../types';
import { uniqueName, joinPath } from '../../utils';

/**
 * Bumped on every navigation and refresh. Any listing that resolves with a
 * stale sequence number is discarded, which is what stops fast clicking
 * through folders from landing on the wrong directory.
 */
let listSeq = 0;

/** Delays the spinner so quick directories never flash an empty pane. */
let spinnerTimer: ReturnType<typeof setTimeout> | null = null;
const SPINNER_DELAY_MS = 120;

/** Guards against a stray Cmd+A + Enter launching hundreds of apps. */
const MAX_BULK_OPEN = 10;

function clearSpinner() {
  if (spinnerTimer) {
    clearTimeout(spinnerTimer);
    spinnerTimer = null;
  }
}

/** Test seam: resets module-level sequencing between cases. */
export function __resetFsSequencing() {
  listSeq = 0;
  clearSpinner();
}

export interface FsSlice {
  currentPath: string;
  history: string[];
  historyIndex: number;
  entries: FileEntry[];
  loading: boolean;
  error: string | null;
  /** True while a long write operation (copy/move/trash) is in flight. */
  busy: boolean;

  navigate: (path: string, push?: boolean) => Promise<void>;
  goBack: () => void;
  goForward: () => void;
  goUp: () => void;
  refresh: () => Promise<void>;

  openSelected: () => Promise<void>;
  openPath: (path: string) => Promise<void>;
  openInTerminal: (path: string) => Promise<void>;
  createFolder: (name: string) => Promise<void>;
  createFile: (name: string) => Promise<void>;
  renameItem: (from: string, newName: string) => Promise<void>;
  trashSelected: () => Promise<void>;
  /** Batch copy/move used by paste and drag-and-drop. */
  transfer: (sources: string[], destDir: string, copy: boolean) => Promise<void>;
}

export const createFsSlice: SliceCreator<FsSlice> = (set, get) => ({
  currentPath: '',
  history: [],
  historyIndex: -1,
  entries: [],
  loading: false,
  error: null,
  busy: false,

  navigate: async (path, push = true) => {
    const { history, historyIndex, showHidden } = get();
    const seq = ++listSeq;

    clearSpinner();
    spinnerTimer = setTimeout(() => {
      if (seq === listSeq) set({ loading: true });
    }, SPINNER_DELAY_MS);

    set({
      error: null,
      selected: new Set(),
      anchorPath: null,
      cursorPath: null,
      searchQuery: '',
      contextMenu: null,
      renamingPath: null,
    });

    try {
      const listing: DirListing = await invoke('list_directory', { path, showHidden });
      if (seq !== listSeq) return; // superseded by a newer navigation
      clearSpinner();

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
      if (seq !== listSeq) return;
      clearSpinner();
      set({ loading: false, error: String(e), entries: [] });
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
    const seq = ++listSeq;
    try {
      const listing: DirListing = await invoke('list_directory', { path: currentPath, showHidden });
      if (seq !== listSeq) return;

      // Prune selection, cursor and anchor of anything that vanished, so a
      // later operation can't act on a path that no longer exists.
      const live = new Set(listing.entries.map(e => e.path));
      const { selected, cursorPath, anchorPath } = get();
      set({
        entries: listing.entries,
        loading: false,
        error: null,
        selected: new Set([...selected].filter(p => live.has(p))),
        cursorPath: cursorPath && live.has(cursorPath) ? cursorPath : null,
        anchorPath: anchorPath && live.has(anchorPath) ? anchorPath : null,
      });
    } catch (e) {
      if (seq !== listSeq) return;
      set({ loading: false, error: String(e) });
    }
  },

  openPath: async (path) => {
    const { entries, navigate, addToast } = get();
    const item = entries.find(e => e.path === path);
    if (item?.is_dir) { navigate(path); return; }
    try {
      await invoke('open_file', { path });
    } catch (e) {
      addToast(`Cannot open: ${String(e)}`, 'error');
    }
  },

  openSelected: async () => {
    const { selected, cursorPath, entries, navigate, addToast } = get();
    if (!selected.size) return;

    // Prefer the cursor row so Enter opens what the user last moved to.
    const paths = [...selected];
    const primary = cursorPath && selected.has(cursorPath) ? cursorPath : paths[0];
    if (entries.find(e => e.path === primary)?.is_dir) {
      navigate(primary);
      return;
    }

    const files = paths.filter(p => !entries.find(e => e.path === p)?.is_dir);
    if (files.length > MAX_BULK_OPEN) {
      addToast(`Refusing to open ${files.length} files at once`, 'error');
      return;
    }
    for (const p of files) {
      try {
        await invoke('open_file', { path: p });
      } catch (e) {
        addToast(`Cannot open: ${String(e)}`, 'error');
      }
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
    const { currentPath, refresh, addToast, entries } = get();
    const finalName = uniqueName(name, entries);
    const newPath = joinPath(currentPath, finalName);
    try {
      await invoke('create_folder', { path: newPath });
      await refresh();
      // Drop straight into rename so the placeholder name can be replaced.
      set({
        selected: new Set([newPath]),
        cursorPath: newPath,
        anchorPath: newPath,
        renamingPath: newPath,
      });
      addToast(`Created "${finalName}"`, 'success');
    } catch (e) {
      addToast(`Failed to create folder: ${String(e)}`, 'error');
    }
  },

  createFile: async (name) => {
    const { currentPath, refresh, addToast, entries } = get();
    const finalName = uniqueName(name, entries);
    const newPath = joinPath(currentPath, finalName);
    try {
      await invoke('create_file', { path: newPath });
      await refresh();
      set({
        selected: new Set([newPath]),
        cursorPath: newPath,
        anchorPath: newPath,
        renamingPath: newPath,
      });
      addToast(`Created "${finalName}"`, 'success');
    } catch (e) {
      addToast(`Failed to create file: ${String(e)}`, 'error');
    }
  },

  renameItem: async (from, newName) => {
    const { refresh, addToast } = get();
    const dir = from.split('/').slice(0, -1).join('/') || '/';
    const to = joinPath(dir, newName);
    set({ renamingPath: null });
    if (from === to) return;
    try {
      await invoke('rename_item', { from, to });
      await refresh();
      set({ selected: new Set([to]), cursorPath: to, anchorPath: to });
      addToast(`Renamed to "${newName}"`, 'success');
    } catch (e) {
      addToast(`Rename failed: ${String(e)}`, 'error');
    }
  },

  trashSelected: async () => {
    const { selected, refresh, addToast, clearSelection } = get();
    if (!selected.size) return;
    const paths = [...selected];
    set({ busy: true });
    try {
      await invoke('trash_items', { paths });
      clearSelection();
      await refresh();
      addToast(`Moved ${paths.length} item${paths.length > 1 ? 's' : ''} to Trash`, 'success');
    } catch (e) {
      addToast(`Delete failed: ${String(e)}`, 'error');
    } finally {
      set({ busy: false });
    }
  },

  transfer: async (sources, destDir, copy) => {
    const { refresh, addToast } = get();
    if (!sources.length) return;
    set({ busy: true });
    try {
      const result: TransferResult = await invoke('transfer_items', { sources, destDir, copy });
      await refresh();

      if (result.moved.length) {
        const n = result.moved.length;
        addToast(`${copy ? 'Copied' : 'Moved'} ${n} item${n > 1 ? 's' : ''}`, 'success');

        // Select what landed, but only if it landed in the visible directory.
        const live = new Set(get().entries.map(e => e.path));
        const landed = result.moved.filter(p => live.has(p));
        if (landed.length) {
          set({ selected: new Set(landed), cursorPath: landed[0], anchorPath: landed[0] });
        }
      }

      // Partial failure is normal, so report each one rather than aborting.
      for (const f of result.failed) {
        addToast(f.error, 'error');
      }
    } catch (e) {
      addToast(`${copy ? 'Copy' : 'Move'} failed: ${String(e)}`, 'error');
    } finally {
      set({ busy: false });
    }
  },
});
