import type { TabInfo } from '../../types';
import type { SliceCreator } from '../types';

/**
 * Tabs own a path + navigation history snapshot; the live `currentPath`,
 * `history` and `historyIndex` fields in the fs slice always belong to the
 * active tab. Switching stashes the live values into the outgoing tab and
 * restores the incoming one — entries are re-fetched rather than cached.
 */
export interface TabsSlice {
  tabs: TabInfo[];
  activeTabId: string;

  /** `startDir` (from `?dir=` on a spawned window) skips session restore. */
  initTabs: (home: string, startDir?: string) => Promise<void>;
  newTab: (path?: string) => Promise<void>;
  duplicateTab: () => Promise<void>;
  closeTab: (id: string) => Promise<void>;
  activateTab: (id: string) => Promise<void>;
  nextTab: () => void;
  prevTab: () => void;
  /** fs.navigate calls this after landing so the active tab mirrors state. */
  syncActiveTab: () => void;
}

let tabCounter = 0;
const nextId = () => `tab-${Date.now().toString(36)}-${++tabCounter}`;

const TABS_KEY = 'filemanager_tabs';
/** Each pane remembers its own tabs; the first pane keeps the original key. */
export const tabsKey = (paneId: number) => (paneId ? `${TABS_KEY}_pane${paneId}` : TABS_KEY);

interface PersistedTabs {
  paths: string[];
  active: number;
}

function persistTabs(paneId: number, tabs: TabInfo[], activeTabId: string): void {
  try {
    const payload: PersistedTabs = {
      paths: tabs.map(t => t.path),
      active: Math.max(0, tabs.findIndex(t => t.id === activeTabId)),
    };
    localStorage.setItem(tabsKey(paneId), JSON.stringify(payload));
  } catch {
    // Session restore is a nicety, not worth breaking navigation over.
  }
}

function loadTabs(paneId: number): PersistedTabs | null {
  try {
    const raw = localStorage.getItem(tabsKey(paneId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed.paths) || !parsed.paths.length) return null;
    return parsed;
  } catch {
    return null;
  }
}

export const createTabsSlice: SliceCreator<TabsSlice> = (set, get) => ({
  tabs: [],
  activeTabId: '',

  initTabs: async (home, startDir) => {
    const saved = startDir ? null : loadTabs(get().paneId ?? 0);
    const tabs: TabInfo[] = (saved?.paths ?? [startDir ?? home]).map(path => ({
      id: nextId(),
      path,
      history: [path],
      historyIndex: 0,
    }));
    const activeIdx = Math.min(saved?.active ?? 0, tabs.length - 1);
    const active = tabs[activeIdx];

    set({ tabs, activeTabId: active.id });
    // Live fs state starts as the active tab's snapshot.
    set({ history: active.history, historyIndex: active.historyIndex });
    await get().navigate(active.path, false);
  },

  newTab: async (path) => {
    const s = get();
    const target = path ?? s.currentPath ?? '/';
    const tab: TabInfo = { id: nextId(), path: target, history: [target], historyIndex: 0 };
    set({ tabs: [...s.tabs, tab] });
    persistTabs(get().paneId ?? 0, get().tabs, get().activeTabId);
    await s.activateTab(tab.id);
  },

  duplicateTab: async () => {
    await get().newTab(get().currentPath);
  },

  closeTab: async (id) => {
    const s = get();
    const idx = s.tabs.findIndex(t => t.id === id);
    if (idx < 0) return;

    // Last tab closes the window — Explorer behaviour. close() (not
    // destroy()) so the unsaved-changes guard still runs.
    if (s.tabs.length <= 1) {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        await getCurrentWindow().close();
      } catch {
        // Outside the app shell there is no window; leave the tab alone.
      }
      return;
    }

    const tabs = s.tabs.filter(t => t.id !== id);
    let nextActive = s.activeTabId;
    if (id === s.activeTabId) {
      // Activate the right neighbour, falling back to the new last tab.
      nextActive = tabs[Math.min(idx, tabs.length - 1)].id;
    }
    set({ tabs });
    persistTabs(get().paneId ?? 0, tabs, nextActive);
    if (nextActive !== s.activeTabId) {
      await s.activateTab(nextActive);
    }
  },

  activateTab: async (id) => {
    const s = get();
    if (id === s.activeTabId) return;
    const target = s.tabs.find(t => t.id === id);
    if (!target) return;

    // Stash the outgoing tab's live navigation state.
    const tabs = s.tabs.map(t =>
      t.id === s.activeTabId
        ? { ...t, path: s.currentPath, history: s.history, historyIndex: s.historyIndex }
        : t
    );
    set({
      tabs,
      activeTabId: id,
      history: target.history,
      historyIndex: target.historyIndex,
    });
    persistTabs(get().paneId ?? 0, get().tabs, id);
    // push=false: the restored history is already correct.
    await s.navigate(target.path, false);
  },

  nextTab: () => {
    const { tabs, activeTabId } = get();
    if (tabs.length < 2) return;
    const i = tabs.findIndex(t => t.id === activeTabId);
    void get().activateTab(tabs[(i + 1) % tabs.length].id);
  },

  prevTab: () => {
    const { tabs, activeTabId } = get();
    if (tabs.length < 2) return;
    const i = tabs.findIndex(t => t.id === activeTabId);
    void get().activateTab(tabs[(i - 1 + tabs.length) % tabs.length].id);
  },

  syncActiveTab: () => {
    const s = get();
    if (!s.activeTabId) return;
    set({
      tabs: s.tabs.map(t =>
        t.id === s.activeTabId
          ? { ...t, path: s.currentPath, history: s.history, historyIndex: s.historyIndex }
          : t
      ),
    });
    persistTabs(get().paneId ?? 0, get().tabs, s.activeTabId);
  },
});
