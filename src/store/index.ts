import { useContext } from 'react';
import { useStore, type UseBoundStore } from 'zustand';
import type { AppState } from './types';
import type { AppStoreApi } from './create';
import { PaneStoreContext, activeStore, usePanes } from './panes';

/**
 * The store of the pane this component sits in, or of the active pane for
 * window-level components (toolbar, sidebar, status bar).
 */
export function usePaneStore(): AppStoreApi {
  const fromPane = useContext(PaneStoreContext);
  const active = usePanes(p => p.stores[p.active]);
  return fromPane ?? active;
}

function useAppStoreHook<T>(selector?: (s: AppState) => T): T {
  return useStore(usePaneStore(), selector as (s: AppState) => T);
}

/** Like `store.subscribe`, but for whichever pane is active as that changes. */
function subscribeActive(listener: (s: AppState, prev: AppState) => void): () => void {
  let cur = activeStore();
  let off = cur.subscribe(listener);
  const offPanes = usePanes.subscribe(() => {
    const next = activeStore();
    if (next === cur) return;
    off();
    const prev = cur.getState();
    cur = next;
    off = cur.subscribe(listener);
    listener(cur.getState(), prev);
  });
  return () => { off(); offPanes(); };
}

/**
 * The app's store, as one hook. Inside a pane it is that pane's store; the
 * `getState`/`setState`/`subscribe` calls (from handlers, menus, other
 * modules) reach the active pane — the one last clicked or focused. With a
 * single pane, that is simply the window's store.
 */
export const useAppStore = Object.assign(useAppStoreHook, {
  getState: () => activeStore().getState(),
  setState: ((partial, replace) => activeStore().setState(partial as AppState, replace as false)) as AppStoreApi['setState'],
  subscribe: subscribeActive,
  getInitialState: () => activeStore().getInitialState(),
}) as unknown as UseBoundStore<AppStoreApi>;

export {
  PaneStoreContext, usePanes, activeStore, allStores, openPane, closePane, toggleSplit, setActivePane,
  focusNextPane, transferToOtherPane, otherStore, restorePanes, setPaneSizes, commitPaneSizes, MAX_PANES,
} from './panes';
export type { AppStoreApi } from './create';

export type { AppState } from './types';
export type { ClipboardEntry } from './slices/clipboard';
export type { DropTarget } from './slices/dnd';
export type { GitPanelTab } from './slices/git';
export { profileBin } from './slices/agents';
export type { EditorBuffer } from './slices/editor';
export { DEFAULT_COLUMN_WIDTHS } from './settings';
