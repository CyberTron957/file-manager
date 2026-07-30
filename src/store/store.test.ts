import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { DirListing, FileEntry, TransferResult } from '../types';

/**
 * The Tauri bridge is unavailable under jsdom, so every command is mocked and
 * each test declares the responses it expects.
 */
const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

import { useAppStore } from './index';
import { __resetFsSequencing } from './slices/fs';
import { SETTINGS_KEY, loadSettings, PREVIEW_W_MIN, PREVIEW_W_MAX, DEFAULT_PREVIEW_WIDTH } from './settings';

function entry(over: Partial<FileEntry> = {}): FileEntry {
  return {
    name: 'file.txt',
    path: '/dir/file.txt',
    is_dir: false,
    size: 0,
    modified: 0,
    ext: 'txt',
    is_hidden: false,
    is_symlink: false,
    ...over,
  };
}

function listing(paths: string[], dirPath = '/dir'): DirListing {
  return {
    path: dirPath,
    entries: paths.map(p => entry({ path: p, name: p.split('/').pop()! })),
  };
}

/** Captured before any test mutates it, so state can be fully restored. */
const pristine = useAppStore.getState();

beforeEach(() => {
  invoke.mockReset();
  __resetFsSequencing();
  useAppStore.setState(pristine, true);
});

describe('navigate', () => {
  it('loads a directory and records it in history', async () => {
    invoke.mockResolvedValue(listing(['/dir/a.txt', '/dir/b.txt']));

    await useAppStore.getState().navigate('/dir');

    const s = useAppStore.getState();
    expect(s.currentPath).toBe('/dir');
    expect(s.entries).toHaveLength(2);
    expect(s.history).toEqual(['/dir']);
    expect(s.historyIndex).toBe(0);
    expect(s.loading).toBe(false);
    expect(s.error).toBeNull();
  });

  it('passes the showHidden flag through to the backend', async () => {
    invoke.mockResolvedValue(listing([]));
    useAppStore.setState({ showHidden: true });

    await useAppStore.getState().navigate('/dir');

    expect(invoke).toHaveBeenCalledWith('list_directory', { path: '/dir', showHidden: true });
  });

  it('clears selection and search when entering a directory', async () => {
    invoke.mockResolvedValue(listing(['/dir/a.txt']));
    useAppStore.setState({
      selected: new Set(['/old/x']),
      cursorPath: '/old/x',
      anchorPath: '/old/x',
      searchQuery: 'stale',
      renamingPath: '/old/x',
    });

    await useAppStore.getState().navigate('/dir');

    const s = useAppStore.getState();
    expect([...s.selected]).toEqual([]);
    expect(s.cursorPath).toBeNull();
    expect(s.anchorPath).toBeNull();
    expect(s.searchQuery).toBe('');
    expect(s.renamingPath).toBeNull();
  });

  it('discards a slow listing when a newer navigation has started', async () => {
    // Simulates clicking quickly through folders: the first, slower request
    // must not overwrite the directory the user actually ended up in.
    let releaseSlow: (v: DirListing) => void = () => {};
    const slow = new Promise<DirListing>(res => { releaseSlow = res; });

    invoke
      .mockReturnValueOnce(slow)
      .mockResolvedValueOnce(listing(['/fast/f.txt'], '/fast'));

    const first = useAppStore.getState().navigate('/slow');
    const second = useAppStore.getState().navigate('/fast');
    await second;

    releaseSlow(listing(['/slow/s.txt'], '/slow'));
    await first;

    const s = useAppStore.getState();
    expect(s.currentPath).toBe('/fast');
    expect(s.entries.map(e => e.path)).toEqual(['/fast/f.txt']);
  });

  it('records an error and raises a toast when the listing fails', async () => {
    invoke.mockRejectedValue('Permission denied');

    await useAppStore.getState().navigate('/root');

    const s = useAppStore.getState();
    expect(s.error).toContain('Permission denied');
    expect(s.entries).toEqual([]);
    expect(s.loading).toBe(false);
    expect(s.toasts.at(-1)).toMatchObject({ type: 'error' });
  });

  it('truncates forward history when navigating after going back', async () => {
    invoke.mockImplementation((_cmd, args: any) => Promise.resolve(listing([], args.path)));
    const st = () => useAppStore.getState();

    await st().navigate('/one');
    await st().navigate('/two');
    await st().navigate('/three');
    expect(st().history).toEqual(['/one', '/two', '/three']);

    st().goBack();
    await vi.waitFor(() => expect(st().currentPath).toBe('/two'));

    await st().navigate('/branch');
    // '/three' is no longer reachable forward.
    expect(st().history).toEqual(['/one', '/two', '/branch']);
    expect(st().historyIndex).toBe(2);
  });
});

describe('history navigation', () => {
  beforeEach(() => {
    invoke.mockImplementation((_cmd, args: any) => Promise.resolve(listing([], args.path)));
  });

  it('moves back and forward without pushing new entries', async () => {
    const st = () => useAppStore.getState();
    await st().navigate('/a');
    await st().navigate('/b');

    st().goBack();
    await vi.waitFor(() => expect(st().currentPath).toBe('/a'));
    expect(st().history).toEqual(['/a', '/b']);

    st().goForward();
    await vi.waitFor(() => expect(st().currentPath).toBe('/b'));
    expect(st().history).toEqual(['/a', '/b']);
  });

  it('ignores back at the start and forward at the end', async () => {
    const st = () => useAppStore.getState();
    await st().navigate('/only');

    st().goBack();
    st().goForward();
    expect(st().historyIndex).toBe(0);
    expect(st().currentPath).toBe('/only');
  });
});

describe('goUp', () => {
  beforeEach(() => {
    invoke.mockImplementation((_cmd, args: any) => Promise.resolve(listing([], args.path)));
  });

  it('navigates to the parent directory', async () => {
    const st = () => useAppStore.getState();
    useAppStore.setState({ currentPath: '/Users/me/Documents' });

    st().goUp();
    await vi.waitFor(() => expect(st().currentPath).toBe('/Users/me'));
  });

  it('stops at the filesystem root', async () => {
    const st = () => useAppStore.getState();
    useAppStore.setState({ currentPath: '/Users' });
    st().goUp();
    await vi.waitFor(() => expect(st().currentPath).toBe('/'));

    invoke.mockClear();
    useAppStore.setState({ currentPath: '/' });
    st().goUp();
    // Root has no parent, so no further listing should be requested.
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('refresh', () => {
  it('prunes selection, cursor and anchor of entries that vanished', async () => {
    useAppStore.setState({
      currentPath: '/dir',
      selected: new Set(['/dir/keep.txt', '/dir/gone.txt']),
      cursorPath: '/dir/gone.txt',
      anchorPath: '/dir/keep.txt',
    });
    invoke.mockResolvedValue(listing(['/dir/keep.txt']));

    await useAppStore.getState().refresh();

    const s = useAppStore.getState();
    expect([...s.selected]).toEqual(['/dir/keep.txt']);
    // The cursor pointed at a deleted file, so it must be dropped.
    expect(s.cursorPath).toBeNull();
    expect(s.anchorPath).toBe('/dir/keep.txt');
  });

  it('does nothing when no directory is open', async () => {
    await useAppStore.getState().refresh();
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('selection', () => {
  beforeEach(() => {
    useAppStore.setState({
      entries: ['a', 'b', 'c'].map(n => entry({ path: `/dir/${n}`, name: n })),
    });
  });

  it('replaces the selection and sets both anchor and cursor on a plain select', () => {
    useAppStore.getState().select('/dir/b');
    const s = useAppStore.getState();
    expect([...s.selected]).toEqual(['/dir/b']);
    expect(s.anchorPath).toBe('/dir/b');
    expect(s.cursorPath).toBe('/dir/b');
  });

  it('toggles membership when selecting with the multi flag', () => {
    const st = () => useAppStore.getState();
    st().select('/dir/a');
    st().select('/dir/b', true);
    expect([...st().selected].sort()).toEqual(['/dir/a', '/dir/b']);

    st().select('/dir/a', true);
    expect([...st().selected]).toEqual(['/dir/b']);
  });

  it('preserves the anchor across a range selection so shift-click keeps extending', () => {
    const st = () => useAppStore.getState();
    st().select('/dir/a');
    st().selectTo(['/dir/a', '/dir/b'], '/dir/b');

    expect(st().anchorPath).toBe('/dir/a');
    expect(st().cursorPath).toBe('/dir/b');

    // Extending again from the same origin should widen, not restart.
    st().selectTo(['/dir/a', '/dir/b', '/dir/c'], '/dir/c');
    expect(st().anchorPath).toBe('/dir/a');
    expect([...st().selected]).toHaveLength(3);
  });

  it('defaults setSelected cursor to the last path but honours an explicit value', () => {
    const st = () => useAppStore.getState();
    st().setSelected(['/dir/a', '/dir/b']);
    expect(st().cursorPath).toBe('/dir/b');
    expect(st().anchorPath).toBe('/dir/b');

    st().setSelected(['/dir/a', '/dir/b'], null);
    expect(st().cursorPath).toBeNull();
  });

  it('selects every entry and clears back to empty', () => {
    const st = () => useAppStore.getState();
    st().selectAll();
    expect(st().selected.size).toBe(3);

    st().clearSelection();
    expect(st().selected.size).toBe(0);
    expect(st().cursorPath).toBeNull();
    expect(st().anchorPath).toBeNull();
  });
});

describe('view settings', () => {
  it('flips direction on the active column and resets when switching column', () => {
    const st = () => useAppStore.getState();
    expect(st().sortCol).toBe('name');
    expect(st().sortDir).toBe('asc');

    st().setSortCol('name');
    expect(st().sortDir).toBe('desc');

    st().setSortCol('size');
    expect(st().sortCol).toBe('size');
    expect(st().sortDir).toBe('asc');
  });

  it('persists view changes to localStorage', () => {
    useAppStore.getState().setViewMode('icons');
    useAppStore.getState().setSortCol('modified');

    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY)!);
    expect(saved.viewMode).toBe('icons');
    expect(saved.sortCol).toBe('modified');
  });

  it('clamps column widths into a usable range', () => {
    const st = () => useAppStore.getState();
    st().setColumnWidth('size', 5);
    expect(st().columnWidths.size).toBe(56);

    st().setColumnWidth('size', 9999);
    expect(st().columnWidths.size).toBe(500);

    st().setColumnWidth('size', 120.6);
    expect(st().columnWidths.size).toBe(121);
  });

  it('restores default widths and keeps the other column intact', () => {
    const st = () => useAppStore.getState();
    st().setColumnWidth('size', 200);
    st().setColumnWidth('modified', 300);
    st().resetColumnWidths();
    expect(st().columnWidths).toEqual({ size: 90, modified: 150 });
  });

  it('refetches the listing when toggling hidden files', async () => {
    useAppStore.setState({ currentPath: '/dir' });
    invoke.mockResolvedValue(listing(['/dir/.hidden']));

    await useAppStore.getState().toggleHidden();

    expect(useAppStore.getState().showHidden).toBe(true);
    expect(invoke).toHaveBeenCalledWith('list_directory', { path: '/dir', showHidden: true });
  });
});

describe('preview panel', () => {
  it('toggles open state and persists it', () => {
    const st = () => useAppStore.getState();
    expect(st().previewOpen).toBe(false);

    st().togglePreview();
    expect(st().previewOpen).toBe(true);
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY)!).previewOpen).toBe(true);

    st().togglePreview();
    expect(st().previewOpen).toBe(false);
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY)!).previewOpen).toBe(false);
  });

  it('skips the write when setPreviewOpen matches the current state', () => {
    const write = vi.spyOn(localStorage, 'setItem');

    useAppStore.getState().setPreviewOpen(false); // already closed
    expect(write).not.toHaveBeenCalled();

    useAppStore.getState().setPreviewOpen(true);
    expect(write).toHaveBeenCalledOnce();
    write.mockRestore();
  });

  it('clamps and rounds the width', () => {
    const st = () => useAppStore.getState();

    st().setPreviewWidth(10);
    expect(st().previewWidth).toBe(PREVIEW_W_MIN);

    st().setPreviewWidth(99999);
    expect(st().previewWidth).toBe(PREVIEW_W_MAX);

    st().setPreviewWidth(432.7);
    expect(st().previewWidth).toBe(433);
  });

  it('falls back to the default width when handed a non-finite value', () => {
    useAppStore.getState().setPreviewWidth(Number.NaN);
    expect(useAppStore.getState().previewWidth).toBe(DEFAULT_PREVIEW_WIDTH);
  });

  // Resizing fires per pointer frame, so only the commit at drag end writes.
  it('defers persistence until the width is committed', () => {
    const st = () => useAppStore.getState();

    st().setPreviewWidth(600);
    expect(st().previewWidth).toBe(600);
    expect(localStorage.getItem(SETTINGS_KEY)).toBeNull();

    st().commitPreviewWidth();
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY)!).previewWidth).toBe(600);
  });

  it('restores a committed width on reload', () => {
    const st = () => useAppStore.getState();
    st().setPreviewWidth(512);
    st().commitPreviewWidth();
    st().togglePreview();

    expect(loadSettings()).toMatchObject({ previewWidth: 512, previewOpen: true });
  });

  it('re-clamps a persisted width that is out of bounds', () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ previewWidth: 5000 }));
    expect(loadSettings().previewWidth).toBe(PREVIEW_W_MAX);

    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ previewWidth: 'wide' }));
    expect(loadSettings().previewWidth).toBe(DEFAULT_PREVIEW_WIDTH);
  });

  it('treats a missing or non-boolean previewOpen as closed', () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ viewMode: 'icons' }));
    expect(loadSettings().previewOpen).toBe(false);

    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ previewOpen: 'yes' }));
    expect(loadSettings().previewOpen).toBe(false);
  });
});

describe('clipboard', () => {
  beforeEach(() => {
    useAppStore.setState({
      currentPath: '/dest',
      selected: new Set(['/dir/a', '/dir/b']),
    });
  });

  it('records a copy and keeps it available after pasting', async () => {
    invoke.mockImplementation((cmd: string) => {
      if (cmd === 'transfer_items') {
        return Promise.resolve({ moved: [], failed: [] } as TransferResult);
      }
      return Promise.resolve(listing([], '/dest'));
    });

    useAppStore.getState().copySelected();
    expect(useAppStore.getState().clipboard).toEqual({ op: 'copy', paths: ['/dir/a', '/dir/b'] });

    await useAppStore.getState().paste();
    expect(invoke).toHaveBeenCalledWith('transfer_items', {
      sources: ['/dir/a', '/dir/b'],
      destDir: '/dest',
      copy: true,
    });
    // Copies stay on the clipboard so they can be pasted repeatedly.
    expect(useAppStore.getState().clipboard).not.toBeNull();
  });

  it('consumes a cut once pasted', async () => {
    invoke.mockImplementation((cmd: string) => {
      if (cmd === 'transfer_items') {
        return Promise.resolve({ moved: [], failed: [] } as TransferResult);
      }
      return Promise.resolve(listing([], '/dest'));
    });

    useAppStore.getState().cutSelected();
    await useAppStore.getState().paste();

    expect(invoke).toHaveBeenCalledWith('transfer_items', expect.objectContaining({ copy: false }));
    expect(useAppStore.getState().clipboard).toBeNull();
  });

  it('ignores copy and cut with nothing selected, and paste with an empty clipboard', async () => {
    useAppStore.setState({ selected: new Set() });
    const st = () => useAppStore.getState();

    st().copySelected();
    st().cutSelected();
    expect(st().clipboard).toBeNull();

    await st().paste();
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('transfer', () => {
  it('selects the landed items and reports each failure', async () => {
    invoke.mockImplementation((cmd: string) => {
      if (cmd === 'transfer_items') {
        return Promise.resolve({
          moved: ['/dest/a', '/dest/elsewhere'],
          failed: [{ path: '/dir/c', error: 'Cannot move "c" into itself' }],
        } as TransferResult);
      }
      // Only '/dest/a' exists in the directory currently on screen.
      return Promise.resolve(listing(['/dest/a'], '/dest'));
    });
    useAppStore.setState({ currentPath: '/dest' });

    await useAppStore.getState().transfer(['/dir/a', '/dir/c'], '/dest', false);

    const s = useAppStore.getState();
    expect([...s.selected]).toEqual(['/dest/a']);
    expect(s.busy).toBe(false);
    expect(s.toasts.some(t => t.type === 'error' && t.message.includes('into itself'))).toBe(true);
  });

  it('clears the busy flag even when the command throws', async () => {
    invoke.mockRejectedValue('disk full');

    await useAppStore.getState().transfer(['/dir/a'], '/dest', true);

    const s = useAppStore.getState();
    expect(s.busy).toBe(false);
    expect(s.toasts.some(t => t.message.includes('Copy failed'))).toBe(true);
  });

  it('does nothing when given no sources', async () => {
    await useAppStore.getState().transfer([], '/dest', false);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('createFolder', () => {
  it('avoids a name collision and opens the new folder for rename', async () => {
    useAppStore.setState({
      currentPath: '/dir',
      entries: [entry({ path: '/dir/New Folder', name: 'New Folder', is_dir: true })],
    });
    invoke.mockImplementation((cmd: string) => {
      if (cmd === 'create_folder') return Promise.resolve();
      return Promise.resolve(listing(['/dir/New Folder', '/dir/New Folder 2']));
    });

    await useAppStore.getState().createFolder('New Folder');

    expect(invoke).toHaveBeenCalledWith('create_folder', { path: '/dir/New Folder 2' });
    expect(useAppStore.getState().renamingPath).toBe('/dir/New Folder 2');
  });

  it('joins onto root without doubling the separator', async () => {
    useAppStore.setState({ currentPath: '/', entries: [] });
    invoke.mockImplementation((cmd: string) =>
      cmd === 'create_folder' ? Promise.resolve() : Promise.resolve(listing([], '/'))
    );

    await useAppStore.getState().createFolder('Stuff');
    expect(invoke).toHaveBeenCalledWith('create_folder', { path: '/Stuff' });
  });
});

describe('renameItem', () => {
  it('renames within the same directory and reselects the new path', async () => {
    invoke.mockImplementation((cmd: string) => {
      if (cmd === 'rename_item') return Promise.resolve();
      return Promise.resolve(listing(['/dir/new.txt']));
    });
    useAppStore.setState({ currentPath: '/dir', renamingPath: '/dir/old.txt' });

    await useAppStore.getState().renameItem('/dir/old.txt', 'new.txt');

    expect(invoke).toHaveBeenCalledWith('rename_item', {
      from: '/dir/old.txt',
      to: '/dir/new.txt',
    });
    const s = useAppStore.getState();
    expect([...s.selected]).toEqual(['/dir/new.txt']);
    expect(s.renamingPath).toBeNull();
  });

  it('skips the command when the name is unchanged', async () => {
    useAppStore.setState({ renamingPath: '/dir/same.txt' });
    await useAppStore.getState().renameItem('/dir/same.txt', 'same.txt');
    expect(invoke).not.toHaveBeenCalled();
    expect(useAppStore.getState().renamingPath).toBeNull();
  });

  it('surfaces a rename failure as an error toast', async () => {
    invoke.mockRejectedValue('"new.txt" already exists');
    await useAppStore.getState().renameItem('/dir/old.txt', 'new.txt');

    const s = useAppStore.getState();
    expect(s.toasts.some(t => t.type === 'error' && t.message.includes('already exists'))).toBe(true);
  });
});

describe('openSelected', () => {
  it('navigates when the cursor sits on a directory', async () => {
    invoke.mockResolvedValue(listing([], '/dir/sub'));
    useAppStore.setState({
      entries: [entry({ path: '/dir/sub', name: 'sub', is_dir: true })],
      selected: new Set(['/dir/sub']),
      cursorPath: '/dir/sub',
    });

    await useAppStore.getState().openSelected();
    expect(invoke).toHaveBeenCalledWith('list_directory', expect.objectContaining({ path: '/dir/sub' }));
  });

  it('refuses to open more than ten files at once', async () => {
    const many = Array.from({ length: 11 }, (_, i) => entry({ path: `/dir/f${i}.txt`, name: `f${i}.txt` }));
    useAppStore.setState({ entries: many, selected: new Set(many.map(e => e.path)) });

    await useAppStore.getState().openSelected();

    expect(invoke).not.toHaveBeenCalled();
    expect(useAppStore.getState().toasts.some(t => t.message.includes('Refusing to open 11'))).toBe(true);
  });

  it('does nothing with an empty selection', async () => {
    await useAppStore.getState().openSelected();
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('sidebar pins', () => {
  it('pins a folder once and persists it', () => {
    const st = () => useAppStore.getState();
    st().pinToSidebar('/Users/me/code', 'code');
    expect(st().customLocations).toHaveLength(1);

    // Pinning the same path again must not duplicate it.
    st().pinToSidebar('/Users/me/code', 'code');
    expect(st().customLocations).toHaveLength(1);

    st().unpinFromSidebar('/Users/me/code');
    expect(st().customLocations).toHaveLength(0);
  });
});

describe('toasts', () => {
  it('assigns unique ids and dismisses by id', () => {
    const st = () => useAppStore.getState();
    st().addToast('first', 'info');
    st().addToast('second', 'error');

    const ids = st().toasts.map(t => t.id);
    expect(new Set(ids).size).toBe(2);

    st().dismissToast(ids[0]);
    expect(st().toasts.map(t => t.message)).toEqual(['second']);
  });

  it('expires a toast automatically', () => {
    vi.useFakeTimers();
    try {
      useAppStore.getState().addToast('temporary');
      expect(useAppStore.getState().toasts).toHaveLength(1);

      vi.advanceTimersByTime(3000);
      expect(useAppStore.getState().toasts).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
