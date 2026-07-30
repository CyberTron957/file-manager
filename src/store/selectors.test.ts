import { describe, it, expect } from 'vitest';
import type { FileEntry } from '../types';
import { previewTarget, type PreviewTargetState } from './selectors';

function entry(path: string, over: Partial<FileEntry> = {}): FileEntry {
  return {
    name: path.split('/').pop()!,
    path,
    is_dir: false,
    size: 0,
    modified: 0,
    ext: 'txt',
    is_hidden: false,
    is_symlink: false,
    ...over,
  };
}

const a = entry('/dir/a.txt');
const b = entry('/dir/b.txt');
const c = entry('/dir/c.txt');

function state(over: Partial<PreviewTargetState> = {}): PreviewTargetState {
  return {
    entries: [a, b, c],
    selected: new Set<string>(),
    cursorPath: null,
    ...over,
  };
}

describe('previewTarget', () => {
  it('returns null when nothing is selected and there is no cursor', () => {
    expect(previewTarget(state())).toBeNull();
  });

  it('follows the cursor when it is part of the selection', () => {
    const s = state({ cursorPath: b.path, selected: new Set([a.path, b.path]) });
    expect(previewTarget(s)).toBe(b);
  });

  // Arrow-key navigation moves the cursor; the preview should track it even
  // when many rows are selected.
  it('prefers the cursor over a multi-selection', () => {
    const s = state({
      cursorPath: c.path,
      selected: new Set([a.path, b.path, c.path]),
    });
    expect(previewTarget(s)).toBe(c);
  });

  it('uses the cursor when the selection is empty', () => {
    expect(previewTarget(state({ cursorPath: a.path }))).toBe(a);
  });

  // A refresh can drop the cursor's row while a selection survives.
  it('falls back to a lone selection when the cursor is stale', () => {
    const s = state({ cursorPath: '/dir/deleted.txt', selected: new Set([b.path]) });
    expect(previewTarget(s)).toBe(b);
  });

  it('returns null when the cursor is stale and the selection is ambiguous', () => {
    const s = state({
      cursorPath: '/dir/deleted.txt',
      selected: new Set([a.path, b.path]),
    });
    expect(previewTarget(s)).toBeNull();
  });

  // Guards against a path from the previous directory rendering in the panel.
  it('never returns an entry outside the current listing', () => {
    const s = state({ cursorPath: '/other/x.txt', selected: new Set(['/other/x.txt']) });
    expect(previewTarget(s)).toBeNull();
  });

  it('resolves folders as well as files', () => {
    const folder = entry('/dir/sub', { is_dir: true, ext: '' });
    const s = state({
      entries: [a, folder],
      cursorPath: folder.path,
      selected: new Set([folder.path]),
    });
    expect(previewTarget(s)).toBe(folder);
  });
});
