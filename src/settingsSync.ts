/**
 * Settings changes that reach every window.
 *
 * Each window (and the Settings window, a tool window) keeps its own copy of
 * the store, loaded from localStorage when it starts. A change made in
 * Settings is applied to the Settings window's store (which saves it) and
 * broadcast as `settings:apply`; every file window applies the same patch
 * to its own store, so open windows follow at once instead of at their next
 * launch.
 */
import { emit, listen } from '@tauri-apps/api/event';
import { useEffect } from 'react';
import { allStores, useAppStore } from './store';
import { stampSync, type Stamped } from './prefs';
import { LOCATIONS_KEY, loadSettings, persistSettings } from './store/settings';
import type { AgentProfile, GroupBy, QuickLocation, SortCol, SortDir } from './types';

/**
 * What Settings can change in the store. Only what has no control of its
 * own in a file window: everything there (hidden files, view, grouping,
 * column widths) is changed where it's shown. Every field is optional;
 * absent means "leave it". (The look and behaviour preferences live in
 * prefs.ts.)
 */
export interface SettingsPatch {
  defaultSort?: { col: SortCol; dir: SortDir };
  defaultGroup?: GroupBy;
  /** Forget every folder's own sort and grouping, so all folders use the defaults. */
  clearFolderSorts?: true;
  preferredTerminal?: string;
  agentProfiles?: AgentProfile[];
  /** The pinned folders, in sidebar order. */
  customLocations?: QuickLocation[];
}

/** Apply `p` to this window's store, saving as the store's own setters do. */
export function applySettingsPatch(p: SettingsPatch): void {
  const s = useAppStore.getState();
  if (p.preferredTerminal !== undefined && p.preferredTerminal !== s.preferredTerminal) s.setPreferredTerminal(p.preferredTerminal);

  // No setters for these in the store: set, save, and re-sort the folder shown.
  if (p.defaultSort || p.defaultGroup || p.clearFolderSorts || p.agentProfiles) {
    useAppStore.setState({
      ...(p.defaultSort ? { defaultSortCol: p.defaultSort.col, defaultSortDir: p.defaultSort.dir } : {}),
      ...(p.defaultGroup ? { defaultGroupBy: p.defaultGroup } : {}),
      ...(p.clearFolderSorts ? { folderSorts: {}, folderGroups: {} } : {}),
      ...(p.agentProfiles ? { agentProfiles: p.agentProfiles } : {}),
    });
    persistSettings(useAppStore.getState());
    // Every pane: the defaults are shared, each pane re-sorts what it shows.
    if (p.defaultSort || p.defaultGroup || p.clearFolderSorts) for (const st of allStores()) st.getState().applyFolderSort();
  }
  if (p.customLocations) {
    useAppStore.setState({ customLocations: p.customLocations });
    try { localStorage.setItem(LOCATIONS_KEY, JSON.stringify(p.customLocations)); } catch { /* still applies for this session */ }
  }
}

// Stamped so an echo or a late, older broadcast can't undo a newer change.
const sync = stampSync<SettingsPatch>();

/** Apply `p` here and in every other window. */
export function changeSettings(p: SettingsPatch): void {
  applySettingsPatch(p);
  void emit<Stamped<SettingsPatch>>('settings:apply', sync.stamp(p)).catch(() => {});
}

/**
 * Re-read what's saved into this window's store: the Settings window does
 * so each time it's shown, since its store was loaded when it was made and
 * file windows may have changed things since (a folder's sort, a pin).
 */
export function reloadSettingsIntoStore(): void {
  const saved = loadSettings();
  let customLocations: QuickLocation[] | undefined;
  try {
    const raw = localStorage.getItem(LOCATIONS_KEY);
    if (raw) customLocations = JSON.parse(raw) as QuickLocation[];
  } catch { /* keep what the store has */ }
  useAppStore.setState({
    defaultSortCol: saved.defaultSortCol,
    defaultSortDir: saved.defaultSortDir,
    folderSorts: saved.folderSorts,
    defaultGroupBy: saved.defaultGroupBy,
    folderGroups: saved.folderGroups,
    preferredTerminal: saved.preferredTerminal,
    agentProfiles: saved.agentProfiles,
    ...(customLocations ? { customLocations } : {}),
  });
}

/** File windows: follow changes made in Settings. */
export function useSettingsListener(): void {
  useEffect(() => {
    let off: (() => void) | undefined;
    let cancelled = false;
    listen<Stamped<SettingsPatch>>('settings:apply', ({ payload }) => {
      const p = sync.fresh(payload);
      if (p) applySettingsPatch(p);
    })
      .then(fn => { if (cancelled) fn(); else off = fn; })
      .catch(() => {});
    return () => { cancelled = true; off?.(); };
  }, []);
}
