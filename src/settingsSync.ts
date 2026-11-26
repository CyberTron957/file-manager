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
import { useAppStore } from './store';
import { DEFAULT_COLUMN_WIDTHS, LOCATIONS_KEY, loadSettings, persistSettings } from './store/settings';
import type { AgentProfile, DateField, Density, GroupBy, QuickLocation, SortCol, SortDir, ViewMode } from './types';

/** What Settings can change. Every field is optional; absent means "leave it". */
export interface SettingsPatch {
  showHidden?: boolean;
  foldersFirst?: boolean;
  density?: Density;
  viewMode?: ViewMode;
  iconSize?: number;
  defaultSort?: { col: SortCol; dir: SortDir };
  groupBy?: GroupBy;
  dateColumn?: DateField;
  resetColumnWidths?: true;
  /** Forget every folder's own sort, so all folders use the default. */
  clearFolderSorts?: true;
  preferredTerminal?: string;
  agentProfiles?: AgentProfile[];
  /** The pinned folders, in sidebar order. */
  customLocations?: QuickLocation[];
  /** Put the sidebar back to its default width. */
  resetSidebarWidth?: true;
}

/** Window event the sidebar width hook listens for (useSidebarWidth.ts). */
export const SIDEBAR_RESET_EVENT = 'fm:sidebar-reset';

/** Apply `p` to this window's store, saving as the store's own setters do. */
export function applySettingsPatch(p: SettingsPatch): void {
  const s = useAppStore.getState();
  if (p.showHidden !== undefined && p.showHidden !== s.showHidden) void s.toggleHidden();
  if (p.foldersFirst !== undefined && p.foldersFirst !== s.foldersFirst) s.toggleFoldersFirst();
  if (p.density && p.density !== s.density) s.setDensity(p.density);
  if (p.viewMode && p.viewMode !== s.viewMode) s.setViewMode(p.viewMode);
  if (p.iconSize !== undefined && p.iconSize !== s.iconSize) s.setIconSize(p.iconSize);
  if (p.groupBy && p.groupBy !== s.groupBy) s.setGroupBy(p.groupBy);
  if (p.dateColumn && p.dateColumn !== s.dateColumn) s.setDateColumn(p.dateColumn);
  if (p.resetColumnWidths) s.resetColumnWidths();
  if (p.preferredTerminal !== undefined && p.preferredTerminal !== s.preferredTerminal) s.setPreferredTerminal(p.preferredTerminal);

  // No setters for these in the store: set, save, and re-sort the folder shown.
  if (p.defaultSort || p.clearFolderSorts || p.agentProfiles) {
    useAppStore.setState({
      ...(p.defaultSort ? { defaultSortCol: p.defaultSort.col, defaultSortDir: p.defaultSort.dir } : {}),
      ...(p.clearFolderSorts ? { folderSorts: {} } : {}),
      ...(p.agentProfiles ? { agentProfiles: p.agentProfiles } : {}),
    });
    persistSettings(useAppStore.getState());
    if (p.defaultSort || p.clearFolderSorts) useAppStore.getState().applyFolderSort();
  }
  if (p.customLocations) {
    useAppStore.setState({ customLocations: p.customLocations });
    try { localStorage.setItem(LOCATIONS_KEY, JSON.stringify(p.customLocations)); } catch { /* still applies for this session */ }
  }
  if (p.resetSidebarWidth) window.dispatchEvent(new Event(SIDEBAR_RESET_EVENT));
}

/** Apply `p` here and in every other window. */
export function changeSettings(p: SettingsPatch): void {
  applySettingsPatch(p);
  void emit('settings:apply', p).catch(() => {});
}

/**
 * Re-read what's saved into this window's store: the Settings window does
 * so each time it's shown, since its store was loaded when it was made and
 * file windows may have changed things since (⌘. for hidden files, a pin).
 */
export function reloadSettingsIntoStore(): void {
  const saved = loadSettings();
  let customLocations: QuickLocation[] | undefined;
  try {
    const raw = localStorage.getItem(LOCATIONS_KEY);
    if (raw) customLocations = JSON.parse(raw) as QuickLocation[];
  } catch { /* keep what the store has */ }
  useAppStore.setState({
    viewMode: saved.viewMode,
    density: saved.density,
    defaultSortCol: saved.defaultSortCol,
    defaultSortDir: saved.defaultSortDir,
    folderSorts: saved.folderSorts,
    showHidden: saved.showHidden,
    foldersFirst: saved.foldersFirst,
    groupBy: saved.groupBy,
    columnWidths: saved.columnWidths,
    iconSize: saved.iconSize,
    dateColumn: saved.dateColumn,
    preferredTerminal: saved.preferredTerminal,
    agentProfiles: saved.agentProfiles,
    ...(customLocations ? { customLocations } : {}),
  });
}

/** Whether the column widths differ from the defaults (Reset is greyed if not). */
export function columnWidthsChanged(w: { size: number; modified: number }): boolean {
  return w.size !== DEFAULT_COLUMN_WIDTHS.size || w.modified !== DEFAULT_COLUMN_WIDTHS.modified;
}

/** File windows: follow changes made in Settings. */
export function useSettingsListener(): void {
  useEffect(() => {
    let off: (() => void) | undefined;
    let cancelled = false;
    listen<SettingsPatch>('settings:apply', e => applySettingsPatch(e.payload))
      .then(fn => { if (cancelled) fn(); else off = fn; })
      .catch(() => {});
    return () => { cancelled = true; off?.(); };
  }, []);
}
