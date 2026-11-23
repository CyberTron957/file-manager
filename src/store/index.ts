import { create } from 'zustand';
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

export const useAppStore = create<AppState>()((...a) => ({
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
useAppStore.subscribe((s, prev) => {
  if (s.currentPath !== prev.currentPath) s.applyFolderSort();
});

export type { AppState } from './types';
export type { ClipboardEntry } from './slices/clipboard';
export type { DropTarget } from './slices/dnd';
export type { GitPanelTab } from './slices/git';
export { profileBin } from './slices/agents';
export type { EditorBuffer } from './slices/editor';
export { DEFAULT_COLUMN_WIDTHS } from './settings';
