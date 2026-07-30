import { invoke } from '@tauri-apps/api/core';
import type { QuickLocation } from '../../types';
import type { SliceCreator } from '../types';
import { LOCATIONS_KEY } from '../settings';

export interface LocationsSlice {
  quickLocations: QuickLocation[];
  volumes: QuickLocation[];
  customLocations: QuickLocation[];

  loadQuickLocations: () => Promise<void>;
  pinToSidebar: (path: string, name: string) => void;
  unpinFromSidebar: (path: string) => void;
}

function persistCustom(locations: QuickLocation[]): void {
  try {
    localStorage.setItem(LOCATIONS_KEY, JSON.stringify(locations));
  } catch {
    // Non-fatal: the pin still applies for this session.
  }
}

export const createLocationsSlice: SliceCreator<LocationsSlice> = (set, get) => ({
  quickLocations: [],
  volumes: [],
  customLocations: [],

  loadQuickLocations: async () => {
    try {
      const stored = localStorage.getItem(LOCATIONS_KEY);
      if (stored) set({ customLocations: JSON.parse(stored) });
    } catch {
      // Corrupt pin list shouldn't prevent the standard locations from loading.
    }

    // Each source is independent: a hung volume scan must not stop Quick Access
    // from appearing.
    try {
      const locations: QuickLocation[] = await invoke('get_quick_locations');
      set({ quickLocations: locations });
    } catch {}

    try {
      const vols: QuickLocation[] = await invoke('get_volumes');
      set({ volumes: vols });
    } catch {}
  },

  pinToSidebar: (path, name) => {
    const { customLocations, addToast } = get();
    if (customLocations.some(l => l.path === path)) return;
    const next = [...customLocations, { name, path, icon: 'folder' }];
    set({ customLocations: next });
    persistCustom(next);
    addToast(`Pinned "${name}" to sidebar`, 'success');
  },

  unpinFromSidebar: (path) => {
    const next = get().customLocations.filter(l => l.path !== path);
    set({ customLocations: next });
    persistCustom(next);
  },
});
