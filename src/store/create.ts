import { createStore, type StoreApi } from 'zustand';
import type { AppState } from './types';
import { createFsSlice } from './slices/fs';
import { createSelectionSlice } from './slices/selection';
import { createViewSlice } from './slices/view';
import { createClipboardSlice } from './slices/clipboard';
import { createLocationsSlice } from './slices/locations';
import { createUiSlice } from './slices/ui';
import { createEditorSlice } from './slices/editor';
import { createDndSlice } from './slices/dnd';
import { createTransfersSlice } from './slices/transfers';
import { createTabsSlice } from './slices/tabs';
import { createGitSlice } from './slices/git';
import { createAgentsSlice } from './slices/agents';
import { createToolsSlice } from './slices/tools';

export type AppStoreApi = StoreApi<AppState>;

/**
 * One complete store: everything one pane of a window shows and does. A
 * window starts with one; split view adds more (see panes.ts), which share
 * the window-wide parts between them.
 */
export function createAppStore(paneId = 0): AppStoreApi {
  const store = createStore<AppState>()((...a) => ({
    paneId,
    ...createFsSlice(...a),
    ...createSelectionSlice(...a),
    ...createViewSlice(...a),
    ...createClipboardSlice(...a),
    ...createLocationsSlice(...a),
    ...createUiSlice(...a),
    ...createEditorSlice(...a),
    ...createDndSlice(...a),
    ...createTransfersSlice(...a),
    ...createTabsSlice(...a),
    ...createGitSlice(...a),
    ...createAgentsSlice(...a),
    ...createToolsSlice(...a),
  }));
  // Sorts belong to folders: whenever the shown folder changes (navigation,
  // back/forward, switching tabs), its remembered sort comes back.
  store.subscribe((s, prev) => {
    if (s.currentPath !== prev.currentPath) s.applyFolderSort();
  });
  return store;
}
