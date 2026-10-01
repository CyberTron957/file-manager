import type { SliceCreator } from '../types';

/**
 * Where a native file drop would land, resolved by hit-testing the cursor
 * position in FileList's drag-drop handler.
 * - `dir`: a folder — a file-list row, sidebar location, or breadcrumb part
 * - `pin`: empty sidebar area → pin the dragged folders
 * - `cwd`: file-list background/header → the current directory
 */
export type DropTarget =
  | { kind: 'dir'; path: string }
  | { kind: 'pin' }
  | { kind: 'cwd' }
  | null;

/**
 * All file dragging goes through OS-level sessions (start_file_drag), so the
 * same drop pipeline serves drags we initiated and drags arriving from other
 * apps. `internalDrag` marks a session this window started — it survives
 * `leave` events so a pointer that exits and re-enters still counts as ours,
 * and it is cleared by the `native-drag-ended` event the backend emits, or by
 * a drop landing inside the window.
 */
export interface DndSlice {
  /** Source paths of the in-flight drag; empty when idle. */
  dragPaths: string[];
  /** True while a session started by start_file_drag is still running. */
  internalDrag: boolean;
  dropTarget: DropTarget;

  beginDrag: (paths: string[], internal: boolean) => void;
  setDropTarget: (target: DropTarget) => void;
  clearDropTarget: () => void;
  endDrag: () => void;
}

function sameTarget(a: DropTarget, b: DropTarget): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind !== b.kind) return false;
  return a.kind !== 'dir' || (b.kind === 'dir' && a.path === b.path);
}

export const createDndSlice: SliceCreator<DndSlice> = set => ({
  dragPaths: [],
  internalDrag: false,
  dropTarget: null,

  beginDrag: (paths, internal) => set({ dragPaths: paths, internalDrag: internal }),

  setDropTarget: target =>
    set(s => (sameTarget(s.dropTarget, target) ? s : { dropTarget: target })),

  clearDropTarget: () => set(s => (s.dropTarget === null ? s : { dropTarget: null })),

  endDrag: () => set({ dragPaths: [], internalDrag: false, dropTarget: null }),
});
