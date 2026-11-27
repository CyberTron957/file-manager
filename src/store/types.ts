import type { StateCreator } from 'zustand';
import type { FsSlice } from './slices/fs';
import type { SelectionSlice } from './slices/selection';
import type { ViewSlice } from './slices/view';
import type { ClipboardSlice } from './slices/clipboard';
import type { LocationsSlice } from './slices/locations';
import type { UiSlice } from './slices/ui';
import type { EditorSlice } from './slices/editor';
import type { DndSlice } from './slices/dnd';
import type { TransfersSlice } from './slices/transfers';
import type { TabsSlice } from './slices/tabs';
import type { GitSlice } from './slices/git';
import type { AgentsSlice } from './slices/agents';
import type { ToolsSlice } from './slices/tools';

/** Which pane of the window this store drives (0 = the first; see panes.ts). */
export interface PaneInfo {
  paneId: number;
}

/**
 * The full store shape. Slices are intersected rather than nested so the
 * public API stays flat — every existing `useAppStore(s => s.field)` selector
 * keeps working unchanged.
 */
export type AppState =
  & PaneInfo
  & FsSlice
  & SelectionSlice
  & ViewSlice
  & ClipboardSlice
  & LocationsSlice
  & UiSlice
  & EditorSlice
  & DndSlice
  & TransfersSlice
  & TabsSlice
  & GitSlice
  & AgentsSlice
  & ToolsSlice;

/**
 * Slice creators receive the whole `AppState` for `get`/`set`, which is what
 * lets one slice call another's actions (fs calling addToast, for instance).
 */
export type SliceCreator<T> = StateCreator<AppState, [], [], T>;
