import { invoke } from '@tauri-apps/api/core';
import type { ItemInfo, Toast, ContextMenuState } from '../../types';
import type { SliceCreator } from '../types';

const TOAST_TTL_MS = 3000;

let toastCounter = 0;

export interface UiSlice {
  renamingPath: string | null;
  propertiesPath: string | null;
  propertiesInfo: ItemInfo | null;
  contextMenu: ContextMenuState | null;
  toasts: Toast[];

  setRenaming: (path: string | null) => void;
  openProperties: (path: string) => Promise<void>;
  closeProperties: () => void;
  setContextMenu: (menu: ContextMenuState | null) => void;
  addToast: (message: string, type?: Toast['type']) => void;
  dismissToast: (id: string) => void;
}

export const createUiSlice: SliceCreator<UiSlice> = (set, get) => ({
  renamingPath: null,
  propertiesPath: null,
  propertiesInfo: null,
  contextMenu: null,
  toasts: [],

  setRenaming: (path) => set({ renamingPath: path }),

  openProperties: async (path) => {
    set({ propertiesPath: path, propertiesInfo: null });
    try {
      const info: ItemInfo = await invoke('get_item_info', { path });
      // Directory sizes are computed recursively, so this can return long after
      // the user closed the panel or picked another file.
      if (get().propertiesPath !== path) return;
      set({ propertiesInfo: info });
    } catch (e) {
      get().addToast(`Properties error: ${String(e)}`, 'error');
    }
  },

  closeProperties: () => set({ propertiesPath: null, propertiesInfo: null }),

  setContextMenu: (menu) => set({ contextMenu: menu }),

  addToast: (message, type = 'info') => {
    const id = String(++toastCounter);
    set(s => ({ toasts: [...s.toasts, { id, message, type }] }));
    setTimeout(() => {
      set(s => ({ toasts: s.toasts.filter(t => t.id !== id) }));
    }, TOAST_TTL_MS);
  },

  dismissToast: (id) => set(s => ({ toasts: s.toasts.filter(t => t.id !== id) })),
});
