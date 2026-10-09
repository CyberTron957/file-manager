import { invoke } from '@tauri-apps/api/core';
import type { SliceCreator } from '../types';

export interface ClipboardEntry {
  op: 'copy' | 'cut';
  paths: string[];
}

export interface ClipboardSlice {
  clipboard: ClipboardEntry | null;

  copySelected: () => void;
  cutSelected: () => void;
  paste: () => Promise<void>;
}

export const createClipboardSlice: SliceCreator<ClipboardSlice> = (set, get) => ({
  clipboard: null,

  copySelected: () => {
    const { selected, addToast } = get();
    if (!selected.size) return;
    const paths = [...selected];
    const entry: ClipboardEntry = { op: 'copy', paths };
    set({ clipboard: entry });
    // Mirror to the backend so other windows can paste it.
    void invoke('clipboard_set', { entry }).catch(() => {});
    addToast(`Copied ${paths.length} item${paths.length > 1 ? 's' : ''}`, 'info');
  },

  cutSelected: () => {
    const { selected, addToast } = get();
    if (!selected.size) return;
    const paths = [...selected];
    const entry: ClipboardEntry = { op: 'cut', paths };
    set({ clipboard: entry });
    void invoke('clipboard_set', { entry }).catch(() => {});
    addToast(`Cut ${paths.length} item${paths.length > 1 ? 's' : ''}`, 'info');
  },

  paste: async () => {
    const { clipboard, currentPath, transfer } = get();
    // A copy in another window should paste here — the backend clipboard
    // wins over the per-window cache when it has an entry.
    const remote = await Promise.resolve(invoke<ClipboardEntry | null>('clipboard_get')).catch(() => null);
    const effective = remote && Array.isArray(remote.paths) ? remote : clipboard;
    if (!effective) return;
    if (effective === remote && remote) set({ clipboard: remote }); // keep menu state in sync
    const copy = effective.op === 'copy';
    await transfer(effective.paths, currentPath, copy);
    // A cut is consumed by pasting; a copy stays available for repeat pastes.
    if (!copy) {
      set({ clipboard: null });
      void invoke('clipboard_set', { entry: null }).catch(() => {});
    }
  },
});
