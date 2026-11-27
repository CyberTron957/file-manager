import { createContext } from 'react';
import { create } from 'zustand';
import { createAppStore, type AppStoreApi } from './create';
import type { AppState } from './types';
import { tabsKey } from './slices/tabs';
import { setTransferLandedHook } from './slices/transfers';

/**
 * Split view: a window shows one to four panes side by side, each a folder
 * of its own with its own tabs, history, selection, sort and view. Each pane
 * is a complete store (create.ts); what belongs to the window as a whole —
 * the clipboard, transfers, toasts, dialogs, places, AI accounts, folder
 * sorts — is copied to every pane's store whenever it changes in one.
 *
 * The active pane is the one last clicked or focused. The toolbar, sidebar,
 * menus and keyboard shortcuts act on it (`useAppStore.getState()` is its
 * state); components inside a pane read their own pane's store through
 * `PaneStoreContext`.
 */

export const MAX_PANES = 4;
const PANES_KEY = 'filemanager_panes';

/** Window-wide state, kept the same in every pane's store. */
export const SHARED_KEYS = [
  'toasts', 'contextMenu', 'propertiesPath', 'propertiesInfo',
  'clipboard', 'dragPaths', 'internalDrag', 'dropTarget',
  'quickLocations', 'volumes', 'customLocations', 'cloudLocations', 'remotes', 'connectingRemote',
  'terminals', 'commandsOnPath', 'agentProfiles', 'preferredTerminal', 'agentMenuOpen',
  'toolModal', 'dupesOpen', 'dupesScanning', 'dupesTrashing', 'dupeGroups', 'dupeChecked',
  'mediaTools', 'aiAgents', 'chatgpt',
  'jobs', 'conflicts', 'canUndo', 'canRedo', 'undoLabel', 'redoLabel',
  'buffers', 'editing', 'savingPath', 'conflict',
  'gitPanelOpen', 'previewOpen', 'previewWidth', 'density',
  'folderSorts', 'folderGroups', 'defaultSortCol', 'defaultSortDir', 'defaultGroupBy', 'columnWidths',
] as const satisfies readonly (keyof AppState)[];

interface PanesState {
  /** Pane ids, left to right. */
  order: number[];
  /** The pane the toolbar and commands act on. */
  active: number;
  stores: Record<number, AppStoreApi>;
  /** Each pane's share of the width (flex-grow), by id. */
  sizes: Record<number, number>;
}

/** The first pane's store: made with the window, never thrown away. */
const first = createAppStore(0);

export const usePanes = create<PanesState>()(() => ({
  order: [0],
  active: 0,
  stores: { 0: first },
  sizes: { 0: 1 },
}));

/** The store of the pane a component sits in (null outside any pane). */
export const PaneStoreContext = createContext<AppStoreApi | null>(null);

export function activeStore(): AppStoreApi {
  const p = usePanes.getState();
  return p.stores[p.active] ?? first;
}

/** Every pane's store, left to right. */
export function allStores(): AppStoreApi[] {
  const p = usePanes.getState();
  return p.order.map(id => p.stores[id]).filter(Boolean);
}

// ── Sharing window-wide state ──────────────────────────────

let mirroring = false;
const unlink = new Map<number, () => void>();

function pickShared(s: AppState): Partial<AppState> {
  const out: Record<string, unknown> = {};
  for (const k of SHARED_KEYS) out[k] = s[k];
  return out as Partial<AppState>;
}

function link(id: number, store: AppStoreApi): void {
  unlink.set(id, store.subscribe((s, prev) => {
    if (mirroring) return;
    let patch: Record<string, unknown> | null = null;
    for (const k of SHARED_KEYS) if (s[k] !== prev[k]) (patch ??= {})[k] = s[k];
    if (!patch) return;
    mirroring = true;
    try {
      for (const other of allStores()) if (other !== store) other.setState(patch as Partial<AppState>);
    } finally {
      mirroring = false;
    }
  }));
}
link(0, first);

// Files a transfer landed in a folder another pane shows: refresh that pane
// and select them there too (the first pane's store does its own).
setTransferLandedHook(async (destDir, moved, ownerPane) => {
  const live = new Set(moved);
  for (const store of allStores()) {
    const s = store.getState();
    if (s.paneId === ownerPane || s.currentPath !== destDir) continue;
    await s.refresh();
    const landed = store.getState().entries.map(e => e.path).filter(p => live.has(p));
    if (landed.length) store.setState({ selected: new Set(landed), cursorPath: landed[0], anchorPath: landed[0] });
  }
});

// ── Layout ─────────────────────────────────────────────────

interface SavedPanes { order: number[]; active: number; sizes: Record<number, number> }

function persist(): void {
  const { order, active, sizes } = usePanes.getState();
  try {
    localStorage.setItem(PANES_KEY, JSON.stringify({ order, active, sizes } satisfies SavedPanes));
  } catch { /* the layout just won't come back next time */ }
}

export function setActivePane(id: number): void {
  const p = usePanes.getState();
  if (p.active === id || !p.stores[id]) return;
  usePanes.setState({ active: id });
  persist();
}

/** Make the next pane to the right active (wrapping round). */
export function focusNextPane(step = 1): void {
  const { order, active } = usePanes.getState();
  if (order.length < 2) return;
  const i = order.indexOf(active);
  setActivePane(order[(i + step + order.length) % order.length]);
}

/**
 * Open a pane to the right of the active one and make it active. It starts
 * in `startDir` (by default the active pane's folder); with `restore`, it
 * reopens the tabs that pane id had last time instead.
 */
export async function openPane(opts: { startDir?: string; restore?: boolean; id?: number } = {}): Promise<number | null> {
  const p = usePanes.getState();
  if (p.order.length >= MAX_PANES) return null;
  const id = opts.id ?? [0, 1, 2, 3].find(i => !p.order.includes(i));
  if (id === undefined || p.stores[id]) return null;
  const from = activeStore().getState();
  const store = createAppStore(id);
  store.setState(pickShared(from));
  // A new pane looks like the one it was opened from.
  store.setState({
    viewMode: from.viewMode, showHidden: from.showHidden, foldersFirst: from.foldersFirst,
    iconSize: from.iconSize, dateColumn: from.dateColumn,
  });
  link(id, store);
  const at = p.order.indexOf(p.active) + 1;
  usePanes.setState({
    order: [...p.order.slice(0, at), id, ...p.order.slice(at)],
    stores: { ...p.stores, [id]: store },
    sizes: { ...p.sizes, [id]: 1 },
    active: id,
  });
  persist();
  const start = opts.startDir ?? from.currentPath;
  await store.getState().initTabs(start, opts.restore ? undefined : start);
  return id;
}

/**
 * Close a pane. The first pane's store also holds the window's transfer
 * listeners, so it is never thrown away: closing it takes on the next pane's
 * tabs and folder instead, and that pane goes.
 */
export function closePane(id: number): void {
  const p = usePanes.getState();
  if (p.order.length <= 1 || !p.stores[id]) return;
  let gone = id;
  if (id === 0) {
    gone = p.order.find(i => i !== 0)!;
    const f = p.stores[gone].getState();
    first.setState({
      tabs: f.tabs, activeTabId: f.activeTabId, history: f.history, historyIndex: f.historyIndex,
      viewMode: f.viewMode, showHidden: f.showHidden, iconSize: f.iconSize,
    });
    void first.getState().navigate(f.currentPath, false);
  }
  unlink.get(gone)?.();
  unlink.delete(gone);
  const order = p.order.filter(i => i !== gone);
  const { [gone]: _s, ...stores } = p.stores;
  const { [gone]: _w, ...sizes } = p.sizes;
  const was = p.order.indexOf(gone);
  const active = id === 0 ? 0 : order.includes(p.active) ? p.active : order[Math.max(0, was - 1)];
  usePanes.setState({ order, stores, sizes, active });
  try { localStorage.removeItem(tabsKey(gone)); } catch { /* nothing to forget */ }
  persist();
}

/** Split view on (a second pane, at the same folder) or off (back to one). */
export function toggleSplit(): void {
  const { order, active } = usePanes.getState();
  if (order.length > 1) {
    // Keep the pane being worked in.
    for (const id of order) if (id !== active) closePane(id);
  } else {
    void openPane();
  }
}

/** Set the widths of the panes either side of the divider after `leftId`. */
export function setPaneSizes(next: Record<number, number>): void {
  usePanes.setState(s => ({ sizes: { ...s.sizes, ...next } }));
}
export const commitPaneSizes = persist;

/** The pane after the active one, as "the other pane" for copy and move. */
export function otherStore(): AppStoreApi | null {
  const { order, active, stores } = usePanes.getState();
  if (order.length < 2) return null;
  return stores[order[(order.indexOf(active) + 1) % order.length]] ?? null;
}

/**
 * Copy (or move) the active pane's selection into the other pane's folder.
 * Returns false when there's nothing to do.
 */
export function transferToOtherPane(copy: boolean): boolean {
  const to = otherStore()?.getState();
  const from = activeStore().getState();
  if (!to?.currentPath) return false;
  const dest = to.currentPath;
  const paths = [...from.selected].filter(p => p !== dest && !dest.startsWith(`${p}/`));
  if (!paths.length) return false;
  void from.transfer(paths, dest, copy);
  return true;
}

/**
 * Bring back last session's panes (the first is already open). Spawned
 * windows open on one folder and skip this.
 */
export async function restorePanes(): Promise<void> {
  let saved: SavedPanes | null = null;
  try {
    const raw = localStorage.getItem(PANES_KEY);
    if (raw) saved = JSON.parse(raw) as SavedPanes;
  } catch { /* start with one pane */ }
  const ids = (saved?.order ?? []).filter(id => Number.isInteger(id) && id > 0 && id < MAX_PANES);
  if (!saved || !ids.length) return;
  for (const id of ids) await openPane({ id, restore: true });
  const p = usePanes.getState();
  const order = saved.order.filter(id => p.stores[id]);
  const sizes: Record<number, number> = {};
  for (const id of order) sizes[id] = Number(saved.sizes?.[id]) > 0 ? Number(saved.sizes[id]) : 1;
  usePanes.setState({ order, sizes, active: p.stores[saved.active] ? saved.active : 0 });
}

/** Tests: back to one pane. */
export function __resetPanes(): void {
  for (const id of usePanes.getState().order) if (id !== 0) { unlink.get(id)?.(); unlink.delete(id); }
  usePanes.setState({ order: [0], active: 0, stores: { 0: first }, sizes: { 0: 1 } });
}
