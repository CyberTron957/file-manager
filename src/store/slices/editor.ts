import { invoke } from '@tauri-apps/api/core';
import type { SaveOutcome } from '../../types';
import type { SliceCreator } from '../types';

export interface EditorBuffer {
  path: string;
  /** Content as last read from — or written to — disk. */
  baseline: string;
  /** Current text, which may differ from `baseline`. */
  text: string;
  /** The mtime `baseline` corresponds to; the save conflict token. */
  baselineModified: number;
}

export interface ConflictState {
  path: string;
  /** The mtime found on disk, which did not match what we last read. */
  diskModified: number;
}

export interface EditorSlice {
  /**
   * Open buffers keyed by path. Buffers outlive the preview selection on
   * purpose: arrowing to another file and back must not discard typing, and
   * prompting on every cursor move would be unusable.
   */
  buffers: Record<string, EditorBuffer>;
  /** Whether the preview panel is in edit mode. A single global toggle. */
  editing: boolean;
  /** Path currently being written, for disabling the save affordance. */
  savingPath: string | null;
  /** Set when a save was refused because the file changed underneath us. */
  conflict: ConflictState | null;

  /**
   * Registers freshly read content for `path`. Never called for truncated or
   * binary previews, so a buffer's existence means the file is safe to edit and
   * safe to write back in full.
   */
  openBuffer: (path: string, content: string, modified: number) => void;
  updateBuffer: (path: string, text: string) => void;
  /** Throws away edits, returning the buffer to its on-disk content. */
  revertBuffer: (path: string) => void;
  /** Drops the buffer entirely. */
  closeBuffer: (path: string) => void;
  /** Resolves true when the file is on disk in its edited form. */
  saveBuffer: (path: string, force?: boolean) => Promise<boolean>;
  setEditing: (on: boolean) => void;
  toggleEditing: () => void;
  dismissConflict: () => void;
}

export const createEditorSlice: SliceCreator<EditorSlice> = (set, get) => ({
  buffers: {},
  editing: false,
  savingPath: null,
  conflict: null,

  openBuffer: (path, content, modified) => {
    const existing = get().buffers[path];
    // Returning to a file with unsaved edits must keep them, not reload over
    // the top. A clean buffer is safe to re-baseline, which is what picks up
    // an external change to a file the user is only looking at.
    if (existing && existing.text !== existing.baseline) return;
    if (existing && existing.baseline === content && existing.baselineModified === modified) return;

    set({
      buffers: {
        ...get().buffers,
        [path]: { path, baseline: content, text: content, baselineModified: modified },
      },
    });
  },

  updateBuffer: (path, text) => {
    const buf = get().buffers[path];
    if (!buf || buf.text === text) return;
    set({ buffers: { ...get().buffers, [path]: { ...buf, text } } });
  },

  revertBuffer: (path) => {
    const buf = get().buffers[path];
    if (!buf) return;
    set({ buffers: { ...get().buffers, [path]: { ...buf, text: buf.baseline } } });
  },

  closeBuffer: (path) => {
    const next = { ...get().buffers };
    delete next[path];
    set({ buffers: next });
  },

  saveBuffer: async (path, force = false) => {
    const buf = get().buffers[path];
    if (!buf) return false;
    if (buf.text === buf.baseline && !force) return true; // nothing to write

    // Captured before the await: this is the exact text being written, which is
    // what the new baseline has to be even if the user keeps typing meanwhile.
    const written = buf.text;

    set({ savingPath: path, conflict: null });
    try {
      const outcome: SaveOutcome = await invoke('write_text_file', {
        path,
        content: written,
        expectedModified: force ? null : buf.baselineModified,
      });

      if (outcome.status === 'conflict') {
        set({ conflict: { path, diskModified: outcome.disk_modified } });
        return false;
      }

      // Re-read rather than reusing `buf`: the user may have typed during the
      // write, and clobbering `text` would silently undo those keystrokes.
      const current = get().buffers[path];
      if (current) {
        set({
          buffers: {
            ...get().buffers,
            [path]: { ...current, baseline: written, baselineModified: outcome.modified },
          },
        });
      }

      get().addToast(`Saved "${path.split('/').pop()}"`, 'success');
      // Size and mtime in the listing are now stale.
      await get().refresh();
      return true;
    } catch (e) {
      get().addToast(`Save failed: ${String(e)}`, 'error');
      return false;
    } finally {
      set({ savingPath: null });
    }
  },

  setEditing: (on) => set({ editing: on }),
  toggleEditing: () => set({ editing: !get().editing }),
  dismissConflict: () => set({ conflict: null }),
});
