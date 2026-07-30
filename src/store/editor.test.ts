import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { SaveOutcome } from '../types';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

import { useAppStore } from './index';
import { __resetFsSequencing } from './slices/fs';
import { isDirty, dirtyPaths, hasUnsavedChanges } from './selectors';

const PATH = '/dir/notes.txt';
const pristine = useAppStore.getState();
const st = () => useAppStore.getState();

beforeEach(() => {
  invoke.mockReset();
  __resetFsSequencing();
  useAppStore.setState(pristine, true);
});

/** Default: any invoke resolves as a successful save. */
function mockSave(outcome: SaveOutcome = { status: 'saved', modified: 200, size: 5 }) {
  invoke.mockImplementation((cmd: string) => {
    if (cmd === 'write_text_file') return Promise.resolve(outcome);
    // `saveBuffer` refreshes the listing afterwards.
    return Promise.resolve({ path: '/dir', entries: [] });
  });
}

describe('openBuffer', () => {
  it('creates a clean buffer', () => {
    st().openBuffer(PATH, 'hello', 100);

    expect(st().buffers[PATH]).toEqual({
      path: PATH, baseline: 'hello', text: 'hello', baselineModified: 100,
    });
    expect(isDirty(st(), PATH)).toBe(false);
  });

  // Arrowing to another file and back must not throw away typing.
  it('does not overwrite a buffer with unsaved edits', () => {
    st().openBuffer(PATH, 'original', 100);
    st().updateBuffer(PATH, 'my edits');

    st().openBuffer(PATH, 'something else from disk', 999);

    expect(st().buffers[PATH].text).toBe('my edits');
    expect(st().buffers[PATH].baseline).toBe('original');
    expect(st().buffers[PATH].baselineModified).toBe(100);
  });

  // A file the user is only looking at should track changes made elsewhere.
  it('re-baselines a clean buffer when the file changed on disk', () => {
    st().openBuffer(PATH, 'v1', 100);
    st().openBuffer(PATH, 'v2', 200);

    expect(st().buffers[PATH].text).toBe('v2');
    expect(st().buffers[PATH].baselineModified).toBe(200);
  });

  it('is a no-op when re-opening identical content', () => {
    st().openBuffer(PATH, 'same', 100);
    const before = st().buffers;
    st().openBuffer(PATH, 'same', 100);
    // Same object identity means no needless re-render of the editor.
    expect(st().buffers).toBe(before);
  });

  it('keeps buffers for several files at once', () => {
    st().openBuffer('/a.txt', 'a', 1);
    st().openBuffer('/b.txt', 'b', 2);
    st().updateBuffer('/a.txt', 'a edited');

    expect(dirtyPaths(st())).toEqual(['/a.txt']);
    expect(st().buffers['/b.txt'].text).toBe('b');
  });
});

describe('updateBuffer', () => {
  it('marks the buffer dirty', () => {
    st().openBuffer(PATH, 'hello', 100);
    st().updateBuffer(PATH, 'hello world');

    expect(isDirty(st(), PATH)).toBe(true);
    expect(hasUnsavedChanges(st())).toBe(true);
  });

  it('becomes clean again when the text is typed back to the original', () => {
    st().openBuffer(PATH, 'hello', 100);
    st().updateBuffer(PATH, 'hello!');
    st().updateBuffer(PATH, 'hello');

    expect(isDirty(st(), PATH)).toBe(false);
  });

  it('ignores an unknown path', () => {
    st().updateBuffer('/nope.txt', 'x');
    expect(st().buffers['/nope.txt']).toBeUndefined();
  });
});

describe('revertBuffer', () => {
  it('restores the on-disk content', () => {
    st().openBuffer(PATH, 'original', 100);
    st().updateBuffer(PATH, 'edited');
    st().revertBuffer(PATH);

    expect(st().buffers[PATH].text).toBe('original');
    expect(isDirty(st(), PATH)).toBe(false);
  });
});

describe('closeBuffer', () => {
  it('drops the buffer and its dirty state', () => {
    st().openBuffer(PATH, 'x', 100);
    st().updateBuffer(PATH, 'y');
    st().closeBuffer(PATH);

    expect(st().buffers[PATH]).toBeUndefined();
    expect(hasUnsavedChanges(st())).toBe(false);
  });
});

describe('saveBuffer', () => {
  it('writes the edited text and sends the mtime it read', async () => {
    mockSave();
    st().openBuffer(PATH, 'old', 100);
    st().updateBuffer(PATH, 'new');

    await st().saveBuffer(PATH);

    expect(invoke).toHaveBeenCalledWith('write_text_file', {
      path: PATH, content: 'new', expectedModified: 100,
    });
  });

  it('re-baselines against what was written and clears the dirty flag', async () => {
    mockSave({ status: 'saved', modified: 555, size: 3 });
    st().openBuffer(PATH, 'old', 100);
    st().updateBuffer(PATH, 'new');

    await st().saveBuffer(PATH);

    expect(isDirty(st(), PATH)).toBe(false);
    expect(st().buffers[PATH].baseline).toBe('new');
    // The returned mtime becomes the token for the next save.
    expect(st().buffers[PATH].baselineModified).toBe(555);
  });

  it('reports success and refreshes the listing', async () => {
    mockSave();
    st().openBuffer(PATH, 'old', 100);
    st().updateBuffer(PATH, 'new');
    useAppStore.setState({ currentPath: '/dir' });

    await st().saveBuffer(PATH);

    expect(st().toasts.some(t => t.type === 'success')).toBe(true);
    // Size and mtime shown in the list are stale until it is re-read.
    expect(invoke).toHaveBeenCalledWith('list_directory', { path: '/dir', showHidden: false });
  });

  it('skips the write when there is nothing to save', async () => {
    mockSave();
    st().openBuffer(PATH, 'same', 100);

    await expect(st().saveBuffer(PATH)).resolves.toBe(true);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('does nothing for an unknown path', async () => {
    await expect(st().saveBuffer('/nope.txt')).resolves.toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  // Typing during a slow write must not be silently reverted.
  it('keeps edits made while the write was in flight', async () => {
    let resolveWrite!: (v: SaveOutcome) => void;
    invoke.mockImplementation((cmd: string) => {
      if (cmd === 'write_text_file') return new Promise(r => { resolveWrite = r; });
      return Promise.resolve({ path: '/dir', entries: [] });
    });

    st().openBuffer(PATH, 'v1', 100);
    st().updateBuffer(PATH, 'v2');
    const pending = st().saveBuffer(PATH);

    // The user keeps typing before the write returns.
    st().updateBuffer(PATH, 'v3');
    resolveWrite({ status: 'saved', modified: 200, size: 2 });
    await pending;

    expect(st().buffers[PATH].text).toBe('v3');
    expect(st().buffers[PATH].baseline).toBe('v2');
    // Still dirty, because v3 was never written.
    expect(isDirty(st(), PATH)).toBe(true);
  });

  describe('conflicts', () => {
    it('records a conflict and leaves the buffer dirty', async () => {
      mockSave({ status: 'conflict', disk_modified: 777 });
      st().openBuffer(PATH, 'old', 100);
      st().updateBuffer(PATH, 'mine');

      await expect(st().saveBuffer(PATH)).resolves.toBe(false);

      expect(st().conflict).toEqual({ path: PATH, diskModified: 777 });
      expect(isDirty(st(), PATH)).toBe(true);
      expect(st().buffers[PATH].text).toBe('mine');
    });

    it('forces the write without an mtime token when told to overwrite', async () => {
      mockSave({ status: 'conflict', disk_modified: 777 });
      st().openBuffer(PATH, 'old', 100);
      st().updateBuffer(PATH, 'mine');
      await st().saveBuffer(PATH);

      mockSave({ status: 'saved', modified: 900, size: 4 });
      await expect(st().saveBuffer(PATH, true)).resolves.toBe(true);

      expect(invoke).toHaveBeenCalledWith('write_text_file', {
        path: PATH, content: 'mine', expectedModified: null,
      });
      expect(st().conflict).toBeNull();
      expect(isDirty(st(), PATH)).toBe(false);
    });

    it('clears a previous conflict when a later save succeeds', async () => {
      mockSave({ status: 'conflict', disk_modified: 777 });
      st().openBuffer(PATH, 'old', 100);
      st().updateBuffer(PATH, 'mine');
      await st().saveBuffer(PATH);
      expect(st().conflict).not.toBeNull();

      mockSave({ status: 'saved', modified: 900, size: 4 });
      await st().saveBuffer(PATH, true);
      expect(st().conflict).toBeNull();
    });

    it('can be dismissed without saving', async () => {
      mockSave({ status: 'conflict', disk_modified: 777 });
      st().openBuffer(PATH, 'old', 100);
      st().updateBuffer(PATH, 'mine');
      await st().saveBuffer(PATH);

      st().dismissConflict();
      expect(st().conflict).toBeNull();
      expect(isDirty(st(), PATH)).toBe(true);
    });
  });

  describe('failures', () => {
    it('surfaces an error and keeps the edits', async () => {
      invoke.mockRejectedValue('Permission denied');
      st().openBuffer(PATH, 'old', 100);
      st().updateBuffer(PATH, 'new');

      await expect(st().saveBuffer(PATH)).resolves.toBe(false);

      expect(st().toasts.some(t => t.type === 'error')).toBe(true);
      expect(isDirty(st(), PATH)).toBe(true);
      expect(st().buffers[PATH].text).toBe('new');
    });

    it('clears the saving flag whether it succeeds or fails', async () => {
      invoke.mockRejectedValue('nope');
      st().openBuffer(PATH, 'old', 100);
      st().updateBuffer(PATH, 'new');

      await st().saveBuffer(PATH);
      expect(st().savingPath).toBeNull();
    });
  });
});

describe('edit mode', () => {
  it('toggles and can be set directly', () => {
    expect(st().editing).toBe(false);
    st().toggleEditing();
    expect(st().editing).toBe(true);
    st().setEditing(false);
    expect(st().editing).toBe(false);
  });
});

describe('dirty selectors', () => {
  it('treat a null path and an unknown path as clean', () => {
    expect(isDirty(st(), null)).toBe(false);
    expect(isDirty(st(), '/nope.txt')).toBe(false);
  });

  it('list every dirty buffer', () => {
    st().openBuffer('/a.txt', 'a', 1);
    st().openBuffer('/b.txt', 'b', 2);
    st().openBuffer('/c.txt', 'c', 3);
    st().updateBuffer('/a.txt', 'a!');
    st().updateBuffer('/c.txt', 'c!');

    expect(dirtyPaths(st()).sort()).toEqual(['/a.txt', '/c.txt']);
  });

  it('report no unsaved changes for a fresh store', () => {
    expect(hasUnsavedChanges(st())).toBe(false);
    expect(dirtyPaths(st())).toEqual([]);
  });
});
