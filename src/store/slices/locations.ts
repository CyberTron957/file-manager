import { invoke } from '@tauri-apps/api/core';
import type { QuickLocation } from '../../types';
import { hostKeyQuestion, type RemoteConnection } from '../../remote';
import type { SliceCreator } from '../types';
import { LOCATIONS_KEY } from '../settings';

export interface LocationsSlice {
  quickLocations: QuickLocation[];
  volumes: QuickLocation[];
  customLocations: QuickLocation[];
  /** iCloud Drive and the cloud apps' folders (~/Library/CloudStorage). */
  cloudLocations: QuickLocation[];
  /** Saved servers (Connect to Server). */
  remotes: RemoteConnection[];
  /** The server being connected to from the sidebar. */
  connectingRemote: string | null;

  loadQuickLocations: () => Promise<void>;
  loadRemotes: () => Promise<void>;
  /** Log in to a saved server (or mount its share) and open its folder. */
  openRemote: (id: string, opts?: { newTab?: boolean }) => Promise<void>;
  /** Forget a saved server and its password. */
  forgetRemote: (id: string) => Promise<void>;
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
  cloudLocations: [],
  remotes: [],
  connectingRemote: null,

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

    try {
      const cloud: QuickLocation[] = await invoke('get_cloud_locations');
      set({ cloudLocations: cloud });
    } catch {}

    await get().loadRemotes();
  },

  loadRemotes: async () => {
    try {
      const remotes = await invoke<RemoteConnection[]>('remote_connections');
      set({ remotes: Array.isArray(remotes) ? remotes : [] });
    } catch {}
  },

  openRemote: async (id, opts) => {
    const conn = get().remotes.find(r => r.id === id);
    if (!conn || get().connectingRemote) return;
    set({ connectingRemote: id });
    try {
      const path = await invoke<string>('remote_connect', { id });
      if (opts?.newTab) await get().newTab(path);
      else await get().navigate(path);
      // A mounted share appears under Locations.
      if (!path.startsWith('/@remote/')) {
        void invoke<QuickLocation[]>('get_volumes').then(volumes => set({ volumes })).catch(() => {});
      }
    } catch (e) {
      const msg = String(e);
      // A host key to confirm, or a login that stopped working: the
      // dialog shows what's wrong and lets it be fixed.
      if (hostKeyQuestion(msg) || /accept|password|key/i.test(msg)) {
        get().openToolModal({ kind: 'connectServer', edit: id, error: msg });
      } else {
        get().addToast(`Couldn't connect to “${conn.name}”: ${msg}`, 'error');
      }
    } finally {
      set({ connectingRemote: null });
    }
  },

  forgetRemote: async (id) => {
    const conn = get().remotes.find(r => r.id === id);
    try {
      await invoke('remote_remove', { id });
      await get().loadRemotes();
      if (conn) get().addToast(`Removed “${conn.name}”`, 'success');
    } catch (e) {
      get().addToast(`Couldn't remove it: ${String(e)}`, 'error');
    }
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
