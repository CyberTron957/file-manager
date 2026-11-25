/**
 * Tool dialogs (Print, the image and PDF editors, Compress, …) open in
 * windows of their own: centred on the screen, sized to the dialog (large
 * for the editors), and free to sit past the file window's edges. The
 * windows are made and kept by src-tauri/src/toolwin.rs; ToolWindow.tsx is
 * the page that runs in one.
 *
 * A tool window has its own copy of the store. The file window sends it
 * the dialog and what of its own state the dialog reads; the tool window
 * sends back what the dialog changes there: refresh after files were
 * written, select the new files (or go to a folder), and messages to show.
 *
 * Tests and the plain-browser shim have no windows to open: there the
 * dialogs stay inside the page, as before.
 */
import { IN_TAURI } from './glass';
import { useAppStore } from './store';
import type { FileEntry, Toast, ToolModal } from './types';

/** Whether tool dialogs open in windows of their own. */
export const TOOL_WINDOWS = IN_TAURI;

/** What a tool window is sent: the dialog, and the file window's state it reads. */
export interface ToolShow {
  modal: ToolModal;
  /** The file window's label. */
  parent: string;
  currentPath: string;
  showHidden: boolean;
  /** The listing's entries for the dialog's own files (sizes, kinds, tags). */
  entries: FileEntry[];
  selected: string[];
  cursorPath: string | null;
}

/** "Select these files (in this folder)", from a tool window. */
export interface ToolSelect {
  dir: string;
  paths: string[];
  cursor: string | null;
}

/** A message a tool window hands to its file window. */
export type ToolToast = Pick<Toast, 'message' | 'type'>;

/** The files and folders a dialog is about. */
export function modalPaths(m: ToolModal): string[] {
  const o = m as { path?: string; paths?: string[]; dir?: string; left?: string; right?: string };
  return [o.path, ...(o.paths ?? []), o.dir, o.left, o.right].filter((p): p is string => !!p);
}

/** The message that opens `modal` in a tool window for the file window `parent`. */
export function toolShowFor(modal: ToolModal, parent: string): ToolShow {
  const s = useAppStore.getState();
  const mine = new Set(modalPaths(modal));
  return {
    modal,
    parent,
    currentPath: s.currentPath,
    showHidden: s.showHidden,
    entries: s.entries.filter(e => mine.has(e.path)),
    selected: [...s.selected],
    cursorPath: s.cursorPath,
  };
}
