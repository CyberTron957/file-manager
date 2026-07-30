import type { FileEntry } from '../types';
import type { AppState } from './types';

/** The slice of state `previewTarget` needs — kept narrow so tests can pass a literal. */
export type PreviewTargetState = Pick<AppState, 'entries' | 'selected' | 'cursorPath'>;

/**
 * The entry the preview panel should display.
 *
 * The keyboard cursor is preferred over the selection because it tracks the one
 * row the user last touched, which is what should be previewed even when many
 * rows are selected. The single-selection fallback covers the case where the
 * cursor points at a row that no longer exists — a listing refresh can drop it.
 *
 * Resolving against `entries` (rather than trusting `cursorPath`) means a stale
 * path never leaks into the preview after a directory change.
 */
export function previewTarget(s: PreviewTargetState): FileEntry | null {
  const byPath = (p: string | null) =>
    p ? s.entries.find(e => e.path === p) ?? null : null;

  const cursor = byPath(s.cursorPath);
  if (cursor && (s.selected.size === 0 || s.selected.has(cursor.path))) return cursor;
  if (s.selected.size === 1) return byPath([...s.selected][0]);
  return cursor;
}

/** Whether the buffer for `path` holds edits that are not on disk. */
export function isDirty(s: Pick<AppState, 'buffers'>, path: string | null): boolean {
  if (!path) return false;
  const buf = s.buffers[path];
  return Boolean(buf && buf.text !== buf.baseline);
}

/** Paths of every buffer with unsaved edits. */
export function dirtyPaths(s: Pick<AppState, 'buffers'>): string[] {
  return Object.values(s.buffers)
    .filter(b => b.text !== b.baseline)
    .map(b => b.path);
}

export function hasUnsavedChanges(s: Pick<AppState, 'buffers'>): boolean {
  return Object.values(s.buffers).some(b => b.text !== b.baseline);
}
