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
    set({ clipboard: { op: 'copy', paths } });
    addToast(`Copied ${paths.length} item${paths.length > 1 ? 's' : ''}`, 'info');
  },

  cutSelected: () => {
    const { selected, addToast } = get();
    if (!selected.size) return;
    const paths = [...selected];
    set({ clipboard: { op: 'cut', paths } });
    addToast(`Cut ${paths.length} item${paths.length > 1 ? 's' : ''}`, 'info');
  },

  paste: async () => {
    const { clipboard, currentPath, transfer } = get();
    if (!clipboard) return;
    const copy = clipboard.op === 'copy';
    await transfer(clipboard.paths, currentPath, copy);
    // A cut is consumed by pasting; a copy stays available for repeat pastes.
    if (!copy) set({ clipboard: null });
  },
});
