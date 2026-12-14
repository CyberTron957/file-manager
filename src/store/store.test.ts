import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { DirListing, FileEntry } from '../types';

/**
 * The Tauri bridge is unavailable under jsdom, so every command is mocked and
 * each test declares the responses it expects.
 */
const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

/**
 * Event listeners are captured so tests can emit backend events (transfer
 * progress, conflicts, fs-changed) straight into the store.
 */
const listenHandlers = vi.hoisted(() => new Map<string, (ev: { payload: any }) => void>());
vi.mock('@tauri-apps/api/event', () => ({
  listen: (event: string, cb: (ev: { payload: any }) => void) => {
    listenHandlers.set(event, cb);
    return Promise.resolve(() => { listenHandlers.delete(event); });
  },
}));

import { useAppStore } from './index';
import { __resetFsSequencing } from './slices/fs';
import { __resetFolderSizes } from './slices/tools';
import {
  SETTINGS_KEY, loadSettings,
  PREVIEW_W_MIN, PREVIEW_W_MAX, DEFAULT_PREVIEW_WIDTH,
  PREVIEW_H_MIN, PREVIEW_H_MAX, DEFAULT_PREVIEW_HEIGHT,
} from './settings';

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
  __resetFolderSizes();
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

  it('shows a friendly banner and toast when the first listing fails', async () => {
    invoke.mockRejectedValue('Permission denied (os error 13)');

    const ok = await useAppStore.getState().navigate('/root');

    const s = useAppStore.getState();
    expect(ok).toBe(false);
    expect(s.error).toBe("Can't open “root”: you don't have permission to view it.");
    expect(s.entries).toEqual([]);
    expect(s.loading).toBe(false);
    expect(s.toasts.at(-1)).toMatchObject({ type: 'error', message: s.error });
  });

  it('stays in the current folder, selection intact, when a destination fails', async () => {
    useAppStore.setState({
      currentPath: '/dir',
      entries: [entry({ path: '/dir/Locked', name: 'Locked', is_dir: true })],
      history: ['/dir'], historyIndex: 0,
      selected: new Set(['/dir/Locked']), cursorPath: '/dir/Locked', anchorPath: '/dir/Locked',
      searchQuery: 'Lo',
    });
    invoke.mockRejectedValue('Permission denied (os error 13)');

    await useAppStore.getState().navigate('/dir/Locked');

    const s = useAppStore.getState();
    expect(s.currentPath).toBe('/dir');
    expect(s.error).toBeNull();
    expect(s.history).toEqual(['/dir']);
    expect([...s.selected]).toEqual(['/dir/Locked']);
    expect(s.cursorPath).toBe('/dir/Locked');
    expect(s.searchQuery).toBe('Lo');
    expect(s.toasts.at(-1)?.message).toBe("Can't open “Locked”: you don't have permission to view it.");
  });

  it('restores the history position when going back fails', async () => {
    useAppStore.setState({ currentPath: '/b', history: ['/gone', '/b'], historyIndex: 1 });
    invoke.mockRejectedValue('Path does not exist: /gone');

    useAppStore.getState().goBack();
    await vi.waitFor(() => expect(useAppStore.getState().toasts.length).toBeGreaterThan(0));

    expect(useAppStore.getState().historyIndex).toBe(1);
    expect(useAppStore.getState().currentPath).toBe('/b');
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

describe('navigate/refresh interleaving', () => {
  const st = () => useAppStore.getState();
  const listCalls = () => invoke.mock.calls.filter(c => c[0] === 'list_directory');

  function deferred<T>() {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  it('skips a refresh while a navigation is in flight', async () => {
    useAppStore.setState({ currentPath: '/a' });
    const nav = deferred<DirListing>();
    invoke.mockImplementation((cmd: string) =>
      cmd === 'list_directory' ? nav.promise : Promise.resolve(null));

    const pending = st().navigate('/b');
    expect(listCalls()).toHaveLength(1);

    // The refresh must not even hit the backend — its stale listing would
    // race the navigation.
    await st().refresh();
    expect(listCalls()).toHaveLength(1);

    nav.resolve(listing(['/b/x.txt'], '/b'));
    await pending;
    expect(st().currentPath).toBe('/b');
    expect(st().entries.map(e => e.path)).toEqual(['/b/x.txt']);
  });

  it('discards a refresh that lands after a navigation superseded it', async () => {
    useAppStore.setState({ currentPath: '/a' });
    const first = deferred<DirListing>();
    const nav = deferred<DirListing>();
    invoke.mockImplementation((cmd: string, args: any) =>
      cmd !== 'list_directory'
        ? Promise.resolve(null)
        : args.path === '/b'
          ? nav.promise
          : first.promise);

    const refreshing = st().refresh();
    expect(listCalls()).toHaveLength(1);
    expect(listCalls()[0][1].path).toBe('/a');

    const navigating = st().navigate('/b');
    nav.resolve(listing(['/b/x.txt'], '/b'));
    await navigating;
    expect(st().currentPath).toBe('/b');

    // The refresh resolves late with the old folder's listing — it must not
    // overwrite the navigation's result.
    first.resolve(listing(['/a/stale.txt'], '/a'));
    await refreshing;
    expect(st().currentPath).toBe('/b');
    expect(st().entries.map(e => e.path)).toEqual(['/b/x.txt']);
  });

  it('keeps only the newest overlapping refresh', async () => {
    useAppStore.setState({ currentPath: '/a' });
    const walks: ReturnType<typeof deferred<DirListing>>[] = [];
    invoke.mockImplementation((cmd: string) =>
      cmd === 'list_directory' ? (walks.push(deferred<DirListing>()), walks.at(-1)!.promise) : Promise.resolve(null));

    const r1 = st().refresh();
    const r2 = st().refresh();
    expect(walks).toHaveLength(2);

    walks[1].resolve(listing(['/a/newer.txt']));
    await r2;
    walks[0].resolve(listing(['/a/older.txt']));
    await r1;

    expect(st().entries.map(e => e.path)).toEqual(['/a/newer.txt']);
  });

  it('a failed navigation releases refreshes again', async () => {
    useAppStore.setState({ currentPath: '/a' });
    const nav = deferred<DirListing>();
    invoke.mockImplementation((cmd: string) =>
      cmd === 'list_directory' ? nav.promise : Promise.resolve(null));

    const pending = st().navigate('/b');
    await st().refresh();
    expect(listCalls()).toHaveLength(1);

    nav.reject('boom');
    await pending;
    expect(st().currentPath).toBe('/a');

    invoke.mockImplementation((cmd: string, args: any) =>
      cmd === 'list_directory' ? Promise.resolve(listing(['/a/ok.txt'], args.path)) : Promise.resolve(null));
    await st().refresh();
    expect(listCalls()).toHaveLength(2);
    expect(st().entries.map(e => e.path)).toEqual(['/a/ok.txt']);
  });
});

describe('folder sizes', () => {
  const st = () => useAppStore.getState();
  const sizesCalls = () => invoke.mock.calls.filter(c => c[0] === 'folder_sizes');
  const cancelCalls = () => invoke.mock.calls.filter(c => c[0] === 'cancel_folder_sizes');

  function dirListing(dirPath: string, names: string[]): DirListing {
    return {
      path: dirPath,
      entries: names.map(n => entry({
        path: `${dirPath}/${n}`, name: n, is_dir: true, ext: '',
      })),
    };
  }

  it('navigate in icons view cancels the walk instead of computing', async () => {
    useAppStore.setState({ viewMode: 'icons' });
    invoke.mockResolvedValue(listing(['/dir/a.txt']));

    await st().navigate('/dir');

    expect(sizesCalls()).toHaveLength(0);
    expect(cancelCalls().length).toBeGreaterThan(0);
  });

  it('navigate in details view computes all child dirs', async () => {
    useAppStore.setState({ viewMode: 'details' });
    invoke.mockImplementation((cmd: string) =>
      cmd === 'folder_sizes'
        ? Promise.resolve([['/dir/d1', 7]])
        : Promise.resolve(dirListing('/dir', ['d1'])));

    await st().navigate('/dir');
    await vi.waitFor(() => expect(st().folderSizesFor).toBe('/dir'));

    expect(sizesCalls()).toEqual([['folder_sizes', { path: '/dir', only: null }]]);
    expect(st().folderSizes['/dir/d1']).toBe(7);
  });

  it('refresh on the same folder computes only missing dirs', async () => {
    useAppStore.setState({
      viewMode: 'details',
      currentPath: '/dir',
      folderSizesFor: '/dir',
      folderSizes: { '/dir/d1': 5 },
    });
    const list = dirListing('/dir', ['d1', 'new']);
    invoke.mockImplementation((cmd: string) =>
      cmd === 'folder_sizes' ? Promise.resolve([['/dir/new', 9]]) : Promise.resolve(list));

    await st().refresh();
    await vi.waitFor(() => expect(st().folderSizes['/dir/new']).toBe(9));

    expect(sizesCalls()).toEqual([['folder_sizes', { path: '/dir', only: ['/dir/new'] }]]);
    expect(st().folderSizes).toEqual({ '/dir/d1': 5, '/dir/new': 9 });
  });

  it('refresh with nothing new skips the walk and drops vanished dirs', async () => {
    useAppStore.setState({
      viewMode: 'details',
      currentPath: '/dir',
      folderSizesFor: '/dir',
      folderSizes: { '/dir/d1': 5, '/dir/gone': 9 },
    });
    const list = dirListing('/dir', ['d1']);
    invoke.mockImplementation(() => Promise.resolve(list));

    await st().refresh();

    expect(sizesCalls()).toHaveLength(0);
    expect(st().folderSizes).toEqual({ '/dir/d1': 5 });
  });

  it('refresh({force:true}) recomputes the whole folder', async () => {
    useAppStore.setState({
      viewMode: 'details',
      currentPath: '/dir',
      folderSizesFor: '/dir',
      folderSizes: { '/dir/d1': 5 },
    });
    const list = dirListing('/dir', ['d1']);
    invoke.mockImplementation((cmd: string) =>
      cmd === 'folder_sizes' ? Promise.resolve([['/dir/d1', 12]]) : Promise.resolve(list));

    await st().refresh({ force: true });
    await vi.waitFor(() => expect(st().folderSizes['/dir/d1']).toBe(12));

    expect(sizesCalls()).toEqual([['folder_sizes', { path: '/dir', only: null }]]);
  });

  it('setViewMode(details) after an icons-view navigate starts the walk', async () => {
    useAppStore.setState({ viewMode: 'icons' });
    invoke.mockImplementation((cmd: string) =>
      cmd === 'folder_sizes'
        ? Promise.resolve([['/dir/d1', 5]])
        : Promise.resolve(dirListing('/dir', ['d1'])));
    await st().navigate('/dir');
    invoke.mockClear();

    st().setViewMode('details');
    await vi.waitFor(() => expect(st().folderSizes['/dir/d1']).toBe(5));

    expect(sizesCalls()).toEqual([['folder_sizes', { path: '/dir', only: null }]]);
  });

  it('coming back to a folder shows its last sizes while a fresh walk runs', async () => {
    useAppStore.setState({ viewMode: 'details' });
    let walk: Promise<[string, number][]> = Promise.resolve([['/dir/d1', 7], ['/dir/gone', 3]]);
    let dirs = ['d1', 'gone'];
    invoke.mockImplementation((cmd: string, args: any) =>
      cmd === 'folder_sizes' ? walk : Promise.resolve(dirListing(args.path, args.path === '/dir' ? dirs : ['o1'])));
    await st().navigate('/dir');
    await vi.waitFor(() => expect(st().folderSizes['/dir/d1']).toBe(7));

    // Leave for /other and come back before its walk is done.
    let resolveOther!: (v: [string, number][]) => void;
    walk = new Promise(r => { resolveOther = r; });
    await st().navigate('/other');

    let resolveAgain!: (v: [string, number][]) => void;
    walk = new Promise(r => { resolveAgain = r; });
    dirs = ['d1']; // "gone" was deleted meanwhile
    invoke.mockClear();
    await st().navigate('/dir');

    // Straight away: the remembered size, and nothing for the folder that's gone.
    expect(st().folderSizes).toEqual({ '/dir/d1': 7 });
    expect(sizesCalls()).toEqual([['folder_sizes', { path: '/dir', only: null }]]);

    // /other's walk finishing late must not take over the list.
    resolveOther([['/other/o1', 1]]);
    await new Promise(r => setTimeout(r, 10));
    expect(st().folderSizes).toEqual({ '/dir/d1': 7 });

    resolveAgain([['/dir/d1', 9]]);
    await vi.waitFor(() => expect(st().folderSizes['/dir/d1']).toBe(9));
    expect(st().folderSizesFor).toBe('/dir');
  });

  describe('in-flight walks', () => {
    function deferred<T>() {
      let resolve!: (v: T) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    }

    it('refresh does not restart a full walk already in flight', async () => {
      useAppStore.setState({ viewMode: 'details' });
      const first = deferred<[string, number][]>();
      invoke.mockImplementation((cmd: string) =>
        cmd === 'folder_sizes' ? first.promise : Promise.resolve(dirListing('/dir', ['d1'])));

      await st().navigate('/dir');
      expect(sizesCalls()).toHaveLength(1);

      // The watcher refresh sees the walk running and leaves it alone —
      // bumping sizesSeq here would discard its result on landing.
      await st().refresh();
      expect(sizesCalls()).toHaveLength(1);

      first.resolve([['/dir/d1', 5]]);
      await vi.waitFor(() => expect(st().folderSizes['/dir/d1']).toBe(5));
    });

    it('refresh({force:true}) starts a new full walk even with one in flight', async () => {
      useAppStore.setState({ viewMode: 'details' });
      const first = deferred<[string, number][]>();
      invoke.mockImplementation((cmd: string) =>
        cmd === 'folder_sizes' ? first.promise : Promise.resolve(dirListing('/dir', ['d1'])));

      await st().navigate('/dir');
      expect(sizesCalls()).toHaveLength(1);

      const second = deferred<[string, number][]>();
      invoke.mockImplementation((cmd: string) =>
        cmd === 'folder_sizes' ? second.promise : Promise.resolve(dirListing('/dir', ['d1'])));
      await st().refresh({ force: true });

      expect(sizesCalls()).toHaveLength(2);
      expect(sizesCalls()[1][1]).toEqual({ path: '/dir', only: null });
      first.resolve([]);
      second.resolve([]);
    });

    it('coalesces incremental walks and widens the set when new dirs appear', async () => {
      useAppStore.setState({
        viewMode: 'details',
        currentPath: '/dir',
        folderSizesFor: '/dir',
        folderSizes: { '/dir/d1': 5 },
      });
      const first = deferred<[string, number][]>();
      invoke.mockImplementation((cmd: string) =>
        cmd === 'folder_sizes' ? first.promise : Promise.resolve(dirListing('/dir', ['d1', 'x'])));

      await st().refresh();
      expect(sizesCalls()).toEqual([['folder_sizes', { path: '/dir', only: ['/dir/x'] }]]);

      // Same missing set → the in-flight walk already covers it.
      invoke.mockImplementation((cmd: string) =>
        cmd === 'folder_sizes' ? Promise.resolve([]) : Promise.resolve(dirListing('/dir', ['d1', 'x'])));
      await st().refresh();
      expect(sizesCalls()).toHaveLength(1);

      // A new dir widens the walk to cover both missing children.
      const second = deferred<[string, number][]>();
      invoke.mockImplementation((cmd: string) =>
        cmd === 'folder_sizes' ? second.promise : Promise.resolve(dirListing('/dir', ['d1', 'x', 'y'])));
      await st().refresh();
      expect(sizesCalls()).toHaveLength(2);
      expect(sizesCalls()[1][1]).toEqual({
        path: '/dir',
        only: expect.arrayContaining(['/dir/x', '/dir/y']),
      });
      first.resolve([]);
      second.resolve([]);
    });

    it('follows up once on dirs created mid-walk, never looping', async () => {
      useAppStore.setState({ viewMode: 'details' });
      const walks: ReturnType<typeof deferred<[string, number][]>>[] = [];
      invoke.mockImplementation((cmd: string) => {
        if (cmd === 'folder_sizes') {
          const d = deferred<[string, number][]>();
          walks.push(d);
          return d.promise;
        }
        return Promise.resolve(dirListing('/dir', ['d1', 'z']));
      });

      await st().navigate('/dir');
      expect(walks).toHaveLength(1);

      // /dir/z exists in entries but is absent from the full walk's result —
      // it must have appeared mid-walk, so one incremental pass picks it up.
      walks[0].resolve([['/dir/d1', 5]]);
      await vi.waitFor(() => expect(walks).toHaveLength(2));
      expect(sizesCalls()[1][1]).toEqual({ path: '/dir', only: ['/dir/z'] });

      // The follow-up omits Z too — an incremental result never re-triggers.
      walks[1].resolve([]);
      await new Promise(r => setTimeout(r, 10));
      expect(walks).toHaveLength(2);
    });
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
    useAppStore.setState({ currentPath: '/dir' });
    useAppStore.getState().setViewMode('icons');
    useAppStore.getState().setSortCol('modified');

    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY)!);
    expect(saved.viewMode).toBe('icons');
    expect(saved.folderSorts['/dir']).toEqual({ col: 'modified', dir: 'asc' });
  });

  it('remembers each folder\'s sort and restores it on return', () => {
    const st = () => useAppStore.getState();
    useAppStore.setState({ currentPath: '/downloads' });
    st().setSortCol('added');
    st().setSortCol('added'); // newest first
    expect(st()).toMatchObject({ sortCol: 'added', sortDir: 'desc' });

    // A folder never sorted gets the default, not the last folder's sort.
    useAppStore.setState({ currentPath: '/documents' });
    expect(st()).toMatchObject({ sortCol: 'name', sortDir: 'asc' });
    st().setSortCol('size');

    useAppStore.setState({ currentPath: '/downloads' });
    expect(st()).toMatchObject({ sortCol: 'added', sortDir: 'desc' });
    useAppStore.setState({ currentPath: '/documents' });
    expect(st()).toMatchObject({ sortCol: 'size', sortDir: 'asc' });
  });

  it('turns the old global sort into the default for unsorted folders', () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ sortCol: 'modified', sortDir: 'desc' }));
    expect(loadSettings()).toMatchObject({
      defaultSortCol: 'modified', defaultSortDir: 'desc', folderSorts: {},
    });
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

  it('clamps, rounds and persists the height like the width', () => {
    const st = () => useAppStore.getState();

    st().setPreviewHeight(10);
    expect(st().previewHeight).toBe(PREVIEW_H_MIN);
    st().setPreviewHeight(99999);
    expect(st().previewHeight).toBe(PREVIEW_H_MAX);
    st().setPreviewHeight(540.4);
    expect(st().previewHeight).toBe(540);

    st().setPreviewHeight(Number.NaN);
    expect(st().previewHeight).toBe(DEFAULT_PREVIEW_HEIGHT);

    st().commitPreviewHeight();
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY)!).previewHeight).toBe(DEFAULT_PREVIEW_HEIGHT);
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

describe('icon size', () => {
  it('defaults to 64 when the persisted value is absent', () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ viewMode: 'icons' }));
    expect(loadSettings().iconSize).toBe(64);
  });

  it('re-clamps a persisted size outside the bounds, and rejects non-numbers', () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ iconSize: 10 }));
    expect(loadSettings().iconSize).toBe(32);

    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ iconSize: 999 }));
    expect(loadSettings().iconSize).toBe(256);

    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ iconSize: 'abc' }));
    expect(loadSettings().iconSize).toBe(64);
  });

  it('setIconSize clamps to the max and persists', () => {
    useAppStore.getState().setIconSize(1000);

    expect(useAppStore.getState().iconSize).toBe(256);
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY)!).iconSize).toBe(256);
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
      if (cmd === 'start_transfer') return Promise.resolve('job-1');
      return Promise.resolve(listing([], '/dest'));
    });

    useAppStore.getState().copySelected();
    expect(useAppStore.getState().clipboard).toEqual({ op: 'copy', paths: ['/dir/a', '/dir/b'] });

    await useAppStore.getState().paste();
    expect(invoke).toHaveBeenCalledWith('start_transfer', {
      sources: ['/dir/a', '/dir/b'],
      destDir: '/dest',
      copy: true,
    });
    // Copies stay on the clipboard so they can be pasted repeatedly.
    expect(useAppStore.getState().clipboard).not.toBeNull();
  });

  it('consumes a cut once pasted', async () => {
    invoke.mockImplementation((cmd: string) => {
      if (cmd === 'start_transfer') return Promise.resolve('job-1');
      return Promise.resolve(listing([], '/dest'));
    });

    useAppStore.getState().cutSelected();
    await useAppStore.getState().paste();

    expect(invoke).toHaveBeenCalledWith('start_transfer', expect.objectContaining({ copy: false }));
    expect(useAppStore.getState().clipboard).toBeNull();
  });

  it('ignores copy and cut with nothing selected, and paste with an empty clipboard', async () => {
    useAppStore.setState({ selected: new Set() });
    const st = () => useAppStore.getState();

    st().copySelected();
    st().cutSelected();
    expect(st().clipboard).toBeNull();

    await st().paste();
    // paste() may consult the shared backend clipboard, but must not transfer.
    expect(invoke).not.toHaveBeenCalledWith('start_transfer', expect.anything());
  });
});

describe('transfer', () => {
  it('starts a transfer job with sources, destination and the copy flag', async () => {
    invoke.mockResolvedValue('job-1');

    await useAppStore.getState().transfer(['/dir/a', '/dir/b'], '/dest', false);

    expect(invoke).toHaveBeenCalledWith('start_transfer', {
      sources: ['/dir/a', '/dir/b'],
      destDir: '/dest',
      copy: false,
    });
  });

  it('reports an error toast when the job cannot start', async () => {
    invoke.mockRejectedValue('disk full');

    await useAppStore.getState().transfer(['/dir/a'], '/dest', true);

    expect(useAppStore.getState().toasts.some(t => t.message.includes('Copy failed'))).toBe(true);
  });

  it('skips a move into the folder the items are already in', async () => {
    invoke.mockResolvedValue('job-1');
    const st = () => useAppStore.getState();

    // Dropped back where it came from: no job at all.
    await st().transfer(['/dir/a'], '/dir', false);
    await st().transfer(['/a'], '/', false);
    expect(invoke).not.toHaveBeenCalledWith('start_transfer', expect.anything());

    // Mixed: only the item from elsewhere moves.
    await st().transfer(['/dir/a', '/other/b'], '/dir/', false);
    expect(invoke).toHaveBeenCalledWith('start_transfer', {
      sources: ['/other/b'], destDir: '/dir/', copy: false,
    });

    // A copy into the same folder is a duplicate, and still runs.
    invoke.mockClear();
    await st().transfer(['/dir/a'], '/dir', true);
    expect(invoke).toHaveBeenCalledWith('start_transfer', expect.objectContaining({ copy: true }));
  });

  it('does nothing when given no sources', async () => {
    await useAppStore.getState().transfer([], '/dest', false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('selects landed items and reports failures when a job finishes', async () => {
    invoke.mockImplementation((cmd: string) => {
      if (cmd === 'list_directory') return Promise.resolve(listing(['/dest/a'], '/dest'));
      if (cmd === 'journal_state') {
        return Promise.resolve({ canUndo: true, undoLabel: 'Move', canRedo: false, redoLabel: null });
      }
      return Promise.resolve(undefined);
    });
    useAppStore.setState({ currentPath: '/dest' });
    useAppStore.getState().initTransfers();

    listenHandlers.get('transfer-finished')?.({
      payload: {
        jobId: 'job-1', outcome: 'done', copy: false, destDir: '/dest',
        // '/dest/elsewhere' landed but isn't visible — must not be selected.
        moved: ['/dest/a', '/dest/elsewhere'],
        failed: [{ path: '/dir/c', error: 'Cannot move "c" into itself' }],
      },
    });
    // The handler awaits refresh() before selecting.
    await new Promise(r => setTimeout(r, 0));

    const s = useAppStore.getState();
    expect([...s.selected]).toEqual(['/dest/a']);
    expect(s.toasts.some(t => t.message.includes('into itself'))).toBe(true);
    expect(s.canUndo).toBe(true);
    expect(s.undoLabel).toBe('Move');
  });

  it('tracks progress events and queues conflict prompts', () => {
    useAppStore.getState().initTransfers();

    listenHandlers.get('transfer-progress')?.({
      payload: {
        jobId: 'job-9', phase: 'running', label: 'big.iso', copy: true,
        destDir: '/dest', totalItems: 3, totalBytes: 1000,
        doneItems: 1, doneBytes: 500, current: '/dir/big.iso',
        bytesPerSec: 250, movedCount: 0, failedCount: 0,
      },
    });
    listenHandlers.get('transfer-conflict')?.({
      payload: {
        jobId: 'job-9', src: '/dir/big.iso', dst: '/dest/big.iso',
        srcSize: 10, dstSize: 20, srcModified: 1, dstModified: 2, bothDirs: false,
      },
    });

    const s = useAppStore.getState();
    const job = s.jobs.find(j => j.id === 'job-9');
    expect(job?.doneBytes).toBe(500);
    expect(job?.bytesPerSec).toBe(250);
    expect(s.conflicts[0]?.dst).toBe('/dest/big.iso');

    s.resolveConflict('job-9', 'keepBoth', true);
    expect(invoke).toHaveBeenCalledWith('resolve_transfer_conflict', {
      jobId: 'job-9', action: 'keepBoth', applyAll: true,
    });
    expect(useAppStore.getState().conflicts).toHaveLength(0);
  });

  it('cancelling a job drops only that job\'s pending conflicts', () => {
    useAppStore.setState({
      conflicts: [
        { jobId: 'job-a', src: '/s/x', dst: '/d/x', srcSize: 1, dstSize: 1, srcModified: 0, dstModified: 0, bothDirs: false },
        { jobId: 'job-b', src: '/s/y', dst: '/d/y', srcSize: 1, dstSize: 1, srcModified: 0, dstModified: 0, bothDirs: false },
      ],
    });
    useAppStore.getState().cancelJob('job-a');
    expect(invoke).toHaveBeenCalledWith('cancel_transfer', { jobId: 'job-a' });
    expect(useAppStore.getState().conflicts.map(c => c.jobId)).toEqual(['job-b']);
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

describe('drag and drop state', () => {
  it('begins a drag, tracks the drop target, and ends cleanly', () => {
    const st = () => useAppStore.getState();
    st().beginDrag(['/a/one.txt', '/a/two.txt'], true);

    expect(st().dragPaths).toEqual(['/a/one.txt', '/a/two.txt']);
    expect(st().internalDrag).toBe(true);
    expect(st().dropTarget).toBeNull();

    st().setDropTarget({ kind: 'dir', path: '/a/sub' });
    expect(st().dropTarget).toEqual({ kind: 'dir', path: '/a/sub' });

    st().endDrag();
    expect(st().dragPaths).toEqual([]);
    expect(st().internalDrag).toBe(false);
    expect(st().dropTarget).toBeNull();
  });

  it('marks foreign drags as external', () => {
    const st = () => useAppStore.getState();
    st().beginDrag(['/ext/file.txt'], false);
    expect(st().internalDrag).toBe(false);
    st().endDrag();
  });
});

describe('tabs', () => {
  beforeEach(() => {
    localStorage.removeItem('filemanager_tabs');
  });

  it('creates, switches and closes tabs, keeping per-tab history', async () => {
    invoke.mockImplementation((cmd: string, args: any) => {
      if (cmd === 'list_directory') {
        return Promise.resolve(listing([`${args.path}/x`], args.path));
      }
      return Promise.resolve(undefined);
    });

    await useAppStore.getState().initTabs('/home');
    expect(useAppStore.getState().tabs).toHaveLength(1);
    expect(useAppStore.getState().currentPath).toBe('/home');

    await useAppStore.getState().newTab('/work');
    const s1 = useAppStore.getState();
    expect(s1.tabs).toHaveLength(2);
    expect(s1.currentPath).toBe('/work');
    const firstTabId = s1.tabs[0].id;

    // Navigate inside the second tab, then switch back: tab one must still
    // hold its own history, and the live state must restore it.
    await useAppStore.getState().navigate('/work/sub');
    await useAppStore.getState().activateTab(firstTabId);
    const s2 = useAppStore.getState();
    expect(s2.currentPath).toBe('/home');
    expect(s2.history).toEqual(['/home']);

    await useAppStore.getState().closeTab(firstTabId);
    expect(useAppStore.getState().tabs).toHaveLength(1);
    expect(useAppStore.getState().currentPath).toBe('/work/sub');
  });

  it('restores persisted tab paths on boot', async () => {
    localStorage.setItem('filemanager_tabs', JSON.stringify({
      paths: ['/a', '/b'], active: 1,
    }));
    invoke.mockImplementation((cmd: string, args: any) => {
      if (cmd === 'list_directory') return Promise.resolve(listing([], args.path));
      return Promise.resolve(undefined);
    });

    await useAppStore.getState().initTabs('/home');

    const s = useAppStore.getState();
    expect(s.tabs.map(t => t.path)).toEqual(['/a', '/b']);
    expect(s.currentPath).toBe('/b');
  });
});

describe('git status sync', () => {
  it('maps porcelain codes to paths and marks dirty ancestor dirs', async () => {
    invoke.mockImplementation((cmd: string) => {
      if (cmd === 'git_status') {
        return Promise.resolve({
          root: '/repo', branch: 'main', detached: false, ahead: 2, behind: 1,
          files: [
            { path: '/repo/src/a.rs', xy: ' M' },
            { path: '/repo/src/deep/b.rs', xy: 'A ' },
            { path: '/repo/README.md', xy: '??' },
          ],
        });
      }
      return Promise.resolve(undefined);
    });

    await useAppStore.getState().syncGitFor('/repo/src');

    const s = useAppStore.getState();
    expect(s.gitRoot).toBe('/repo');
    expect(s.gitBranch).toBe('main');
    expect(s.gitAhead).toBe(2);
    expect(s.gitBehind).toBe(1);
    expect(s.gitStatus['/repo/src/a.rs']).toBe(' M');
    expect(s.gitStatus['/repo/README.md']).toBe('??');
    expect(s.gitDirtyDirs.has('/repo/src')).toBe(true);
    expect(s.gitDirtyDirs.has('/repo/src/deep')).toBe(true);
    // The root itself is not dot-marked — it's always the context.
    expect(s.gitDirtyDirs.has('/repo')).toBe(false);
  });

  it('clears git state when leaving a repository', async () => {
    useAppStore.setState({
      gitRoot: '/repo', gitBranch: 'main',
      gitStatus: { '/repo/a': ' M' },
      gitDirtyDirs: new Set(['/repo']),
    });
    invoke.mockResolvedValue(null);

    await useAppStore.getState().syncGitFor('/plain/dir');

    const s = useAppStore.getState();
    expect(s.gitRoot).toBeNull();
    expect(s.gitStatus).toEqual({});
    expect(s.gitDirtyDirs.size).toBe(0);
  });

  it('skips git entirely inside archive paths', async () => {
    useAppStore.setState({ gitRoot: '/repo' });
    await useAppStore.getState().syncGitFor('/x/a.zip/inner');
    expect(invoke).not.toHaveBeenCalled();
    expect(useAppStore.getState().gitRoot).toBeNull();
  });

  it('discards a status response superseded by a newer navigation', async () => {
    let release: (v: unknown) => void = () => {};
    const slow = new Promise(res => { release = res; });
    invoke
      .mockReturnValueOnce(slow)
      .mockResolvedValueOnce({ root: '/b', branch: 'dev', detached: false, ahead: 0, behind: 0, files: [] });

    const first = useAppStore.getState().syncGitFor('/a');
    await useAppStore.getState().syncGitFor('/b');
    release({ root: '/a', branch: 'stale', detached: false, ahead: 0, behind: 0, files: [] });
    await first;

    expect(useAppStore.getState().gitRoot).toBe('/b');
    expect(useAppStore.getState().gitBranch).toBe('dev');
  });
});

describe('git history', () => {
  it('loads a page of commits and marks the log done on a short page', async () => {
    useAppStore.setState({ gitRoot: '/repo', gitCommits: [], gitLogLoading: false });
    invoke.mockImplementation((cmd: string) =>
      cmd === 'git_log'
        ? Promise.resolve([
            { hash: 'abc1234', short: 'abc1234', author: 'me', email: 'm@m', time: 100, subject: 'init', refs: '' },
          ])
        : Promise.resolve(undefined)
    );

    await useAppStore.getState().loadGitLog(true);

    const s = useAppStore.getState();
    expect(s.gitCommits).toHaveLength(1);
    expect(s.gitLogDone).toBe(true); // 1 < page size
    expect(invoke).toHaveBeenCalledWith('git_log', { path: '/repo', limit: 100, skip: 0 });
  });

  it('toggles a commit detail open and closed', async () => {
    useAppStore.setState({ gitRoot: '/repo' });
    invoke.mockImplementation((cmd: string) =>
      cmd === 'git_commit_detail'
        ? Promise.resolve({
            hash: 'abc', short: 'abc', author: 'me', email: 'm@m', time: 1,
            body: 'init', files: [{ status: 'A', path: '/repo/f.txt' }],
            patch: '', patch_truncated: false,
          })
        : Promise.resolve(undefined)
    );

    await useAppStore.getState().loadGitDetail('abc');
    expect(useAppStore.getState().gitDetail?.hash).toBe('abc');

    await useAppStore.getState().loadGitDetail('abc');
    expect(useAppStore.getState().gitDetail).toBeNull();
  });
});

describe('agent launch profiles', () => {
  beforeEach(() => {
    useAppStore.setState({
      terminals: [{ id: 'terminal', name: 'Terminal', supports_command: true }],
      agentProfiles: [
        { id: 'claude', name: 'Claude Code', command: 'claude', terminal: 'auto' },
      ],
      preferredTerminal: 'auto',
      currentPath: '/proj',
    });
  });

  it('launches a profile command at the current directory', async () => {
    invoke.mockResolvedValue(undefined);
    await useAppStore.getState().launchAgent('claude');
    expect(invoke).toHaveBeenCalledWith('launch_in_terminal', {
      dir: '/proj', command: 'claude', terminal: 'terminal',
    });
  });

  it('honours the profile terminal but falls back when it cannot run commands', async () => {
    useAppStore.setState({
      terminals: [
        { id: 'warp', name: 'Warp', supports_command: false },
        { id: 'ghostty', name: 'Ghostty', supports_command: true },
      ],
      agentProfiles: [{ id: 'x', name: 'X', command: 'xc', terminal: 'warp' }],
    });
    invoke.mockResolvedValue(undefined);

    await useAppStore.getState().launchAgent('x', '/p');
    // Warp can't run a startup command — falls back to Terminal.app.
    expect(invoke).toHaveBeenCalledWith('launch_in_terminal', {
      dir: '/p', command: 'xc', terminal: 'terminal',
    });
  });

  it('uses the preferred terminal for plain opens', async () => {
    useAppStore.setState({
      terminals: [
        { id: 'terminal', name: 'Terminal', supports_command: true },
        { id: 'ghostty', name: 'Ghostty', supports_command: true },
      ],
      preferredTerminal: 'ghostty',
    });
    invoke.mockResolvedValue(undefined);

    await useAppStore.getState().openTerminalAt('/dir');
    expect(invoke).toHaveBeenCalledWith('launch_in_terminal', {
      dir: '/dir', command: null, terminal: 'ghostty',
    });
  });

  it('adds and removes profiles, persisting them', () => {
    const st = () => useAppStore.getState();
    st().addAgentProfile('Aider', 'aider --model o3');
    expect(st().agentProfiles.at(-1)).toMatchObject({ name: 'Aider', command: 'aider --model o3' });
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY)!);
    expect(saved.agentProfiles.at(-1).command).toBe('aider --model o3');

    const id = st().agentProfiles.at(-1)!.id;
    st().removeAgentProfile(id);
    expect(st().agentProfiles.some(p => p.id === id)).toBe(false);
  });

  it('checks profile availability from the first command word', () => {
    useAppStore.setState({ commandsOnPath: new Set(['claude']) });
    const s = useAppStore.getState();
    expect(s.profileInstalled({ id: 'a', name: '', command: 'claude --x', terminal: 'auto' })).toBe(true);
    expect(s.profileInstalled({ id: 'b', name: '', command: 'codex', terminal: 'auto' })).toBe(false);
  });
});
