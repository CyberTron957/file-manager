import { describe, it, expect, beforeEach, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: () => Promise.resolve(() => {}), emit: () => Promise.resolve() }));

import { useAppStore } from './index';
import { SETTINGS_KEY, folderDefaults, loadSettings } from './settings';
import { applySettingsPatch } from '../settingsSync';

const HOME = '/Users/me';
const st = () => useAppStore.getState();
const go = (path: string) => useAppStore.setState({ currentPath: path });

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({
    currentPath: '', folderSorts: {}, folderGroups: {}, groupBy: 'none',
    defaultSortCol: 'modified', defaultSortDir: 'desc', defaultGroupBy: 'kind',
    quickLocations: [{ name: 'Home', path: HOME, icon: 'home' }],
  } as never);
});

describe('folder defaults', () => {
  it('sorts the home folder and two levels inside it by name, without groups', () => {
    const d = { defaultSortCol: 'modified' as const, defaultSortDir: 'desc' as const, defaultGroupBy: 'date' as const };
    const near = { col: 'name', dir: 'asc', group: 'none' };
    const far = { col: 'modified', dir: 'desc', group: 'date' };
    expect(folderDefaults(HOME, HOME, d)).toEqual(near);
    expect(folderDefaults(`${HOME}/Documents`, HOME, d)).toEqual(near);
    expect(folderDefaults(`${HOME}/Documents/Work`, HOME, d)).toEqual(near);
    expect(folderDefaults(`${HOME}/Documents/Work/2026`, HOME, d)).toEqual(far);
    // Not inside home at all, or only sharing its prefix.
    expect(folderDefaults('/Applications', HOME, d)).toEqual(far);
    expect(folderDefaults('/Users/meg/Documents', HOME, d)).toEqual(far);
  });
});

describe('grouping per folder', () => {
  it('remembers each folder\'s grouping and restores it on return', () => {
    go(`${HOME}/Downloads`);
    expect(st()).toMatchObject({ groupBy: 'none', sortCol: 'name', sortDir: 'asc' });
    st().setGroupBy('date');

    // A deep folder gets the defaults from Settings, not the last folder's grouping.
    go(`${HOME}/Movies/renders/shot-1`);
    expect(st()).toMatchObject({ groupBy: 'kind', sortCol: 'modified', sortDir: 'desc' });
    st().setGroupBy('none');

    go(`${HOME}/Downloads`);
    expect(st().groupBy).toBe('date');
    go(`${HOME}/Movies/renders/shot-1`);
    expect(st().groupBy).toBe('none');

    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY)!);
    expect(saved.folderGroups).toEqual({ [`${HOME}/Downloads`]: 'date', [`${HOME}/Movies/renders/shot-1`]: 'none' });
    expect(saved.groupBy).toBeUndefined();
  });

  it('starts every folder ungrouped after the one-for-all setting', () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ groupBy: 'kind' }));
    expect(loadSettings()).toMatchObject({ defaultGroupBy: 'none', folderGroups: {} });
  });

  it('follows a new default from Settings, and Forget All clears folders\' own choices', () => {
    go('/Volumes/Backup/photos');
    st().setGroupBy('size');
    applySettingsPatch({ defaultGroup: 'date' });
    expect(st().groupBy).toBe('size');
    applySettingsPatch({ clearFolderSorts: true });
    expect(st()).toMatchObject({ groupBy: 'date', folderGroups: {}, folderSorts: {} });
  });
});
