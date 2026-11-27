import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, act } from '@testing-library/react';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke, convertFileSrc: (p: string) => p }));
vi.mock('@tauri-apps/api/event', () => ({ listen: () => Promise.resolve(() => {}), emit: () => Promise.resolve() }));

import {
  useAppStore, usePanes, allStores, openPane, closePane, toggleSplit, setActivePane, transferToOtherPane,
  PaneStoreContext, restorePanes,
} from './index';
import { __resetPanes } from './panes';
import type { DirListing } from '../types';

const listing = (path: string, names: string[] = []): DirListing => ({
  path,
  entries: names.map(n => ({ name: n, path: `${path}/${n}`, is_dir: false, size: 1, modified: 0, ext: 'txt', is_hidden: false, is_symlink: false })),
});

beforeEach(() => {
  __resetPanes();
  localStorage.clear();
  invoke.mockReset();
  invoke.mockImplementation((cmd: string, args: { path?: string } = {}) =>
    Promise.resolve(cmd === 'list_directory' ? listing(args.path ?? '/', ['a.txt', 'b.txt']) : null));
  useAppStore.setState({ currentPath: '/left', selected: new Set(), clipboard: null, toasts: [] } as never);
});

const pane = (i: number) => allStores()[i].getState();

describe('split view', () => {
  it('opens a second pane at the same folder, and makes it active', async () => {
    await openPane();
    expect(usePanes.getState().order).toEqual([0, 1]);
    expect(usePanes.getState().active).toBe(1);
    expect(pane(1).currentPath).toBe('/left');
    expect(pane(1).paneId).toBe(1);
    // The window's store calls now reach the new pane.
    expect(useAppStore.getState().paneId).toBe(1);
  });

  it('keeps each pane\'s folder and selection apart, but shares the clipboard and toasts', async () => {
    await openPane({ startDir: '/right' });
    await pane(1).navigate('/right');
    pane(1).selectTo(['/right/a.txt'], null);
    expect(pane(0).currentPath).toBe('/left');
    expect(pane(0).selected.size).toBe(0);

    pane(1).copySelected();
    expect(pane(0).clipboard?.paths).toEqual(['/right/a.txt']);
    pane(0).addToast('hello', 'info');
    expect(pane(1).toasts.map(t => t.message)).toContain('hello');
  });

  it('lets two panes load folders at the same time', async () => {
    await openPane({ startDir: '/right' });
    await Promise.all([pane(0).navigate('/one'), pane(1).navigate('/two')]);
    expect(pane(0).entries.map(e => e.path)).toEqual(['/one/a.txt', '/one/b.txt']);
    expect(pane(1).entries.map(e => e.path)).toEqual(['/two/a.txt', '/two/b.txt']);
  });

  it('copies the active pane\'s selection into the other pane\'s folder', async () => {
    await openPane({ startDir: '/right' });
    setActivePane(0);
    const transfer = vi.fn();
    allStores()[0].setState({ transfer, selected: new Set(['/left/a.txt', '/right']) } as never);
    expect(transferToOtherPane(true)).toBe(true);
    // The other pane's own folder can't go into itself.
    expect(transfer).toHaveBeenCalledWith(['/left/a.txt'], '/right', true);
    allStores()[0].setState({ selected: new Set() } as never);
    expect(transferToOtherPane(false)).toBe(false);
  });

  it('closing the first pane keeps its store, showing what the other pane showed', async () => {
    const first = allStores()[0];
    await openPane({ startDir: '/right' });
    closePane(0);
    expect(usePanes.getState().order).toEqual([0]);
    expect(allStores()[0]).toBe(first);
    await vi.waitFor(() => expect(first.getState().currentPath).toBe('/right'));
  });

  it('toggles back to the pane being worked in', async () => {
    await openPane({ startDir: '/right' });
    setActivePane(1);
    toggleSplit();
    expect(usePanes.getState().order).toEqual([0]);
    await vi.waitFor(() => expect(pane(0).currentPath).toBe('/right'));
  });

  it('remembers the panes and each one\'s tabs for next time', async () => {
    await openPane({ startDir: '/right' });
    expect(JSON.parse(localStorage.getItem('filemanager_panes')!)).toMatchObject({ order: [0, 1], active: 1 });
    expect(JSON.parse(localStorage.getItem('filemanager_tabs_pane1')!).paths).toEqual(['/right']);

    __resetPanes();
    localStorage.setItem('filemanager_panes', JSON.stringify({ order: [0, 1], active: 1, sizes: { 0: 1, 1: 2 } }));
    await restorePanes();
    expect(usePanes.getState()).toMatchObject({ order: [0, 1], active: 1, sizes: { 0: 1, 1: 2 } });
    expect(pane(1).currentPath).toBe('/right');
  });

  it('gives components inside a pane that pane\'s store', async () => {
    await openPane({ startDir: '/right' });
    await pane(1).navigate('/right');
    setActivePane(0);
    function Where() { return <span>{useAppStore(s => s.currentPath)}</span>; }
    render(
      <>
        <PaneStoreContext.Provider value={allStores()[1]}><Where /></PaneStoreContext.Provider>
        <div data-testid="outside"><Where /></div>
      </>,
    );
    expect(screen.getByText('/right')).toBeInTheDocument();
    // Outside any pane: the active one.
    expect(screen.getByTestId('outside').textContent).toBe('/left');
    act(() => setActivePane(1));
    expect(screen.getByTestId('outside').textContent).toBe('/right');
  });
});
