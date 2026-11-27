/**
 * The macOS menu bar, from a file window's side.
 *
 * The menu itself is native (src-tauri/src/appmenu.rs). Choosing an item
 * sends its id to the file window in front (`menu` event), which carries it
 * out here with the same store actions as the toolbar and the keyboard. The
 * front window also keeps the menu's ticks, greyed-out items and labels in
 * step with what it shows (`menu_sync`).
 *
 * Keyboard shortcuts reach the page before the menu: App.tsx's key handler
 * takes the ones it knows and stops them, so the menu only acts on a key
 * when the page let it through (⌘1, ⌘Y, ⇧⌘H …, or ⌘C inside a text field).
 */
import { useEffect, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { IN_TAURI } from './glass';
import { newWindowDir } from './prefs';
import { closePane, focusNextPane, MAX_PANES, openPane, toggleSplit, transferToOtherPane, useAppStore, usePanes, type AppState } from './store';
import { focusPaneList } from './components/Panes';
import { previewTarget } from './store/selectors';
import { ICON_SIZE_MAX, ICON_SIZE_MIN, ICON_SIZE_STEP } from './store/settings';
import type { GroupBy, SortCol } from './types';
import { archiveSplit } from './utils';
import { isRemote } from './remote';
import { copyPaths } from './components/tools/FileTools';
import { PRINTABLE_EXTS } from './components/tools/PrintModal';

export const SORT_IDS: SortCol[] = ['name', 'kind', 'added', 'modified', 'created', 'opened', 'size'];
export const GROUP_IDS: GroupBy[] = ['none', 'kind', 'date', 'size', 'name'];

/** What the menu bar should show for this window. */
export interface MenuSync {
  checks: Record<string, boolean>;
  enabled: Record<string, boolean>;
  labels: Record<string, string>;
}

const name = (p: string) => p.split('/').filter(Boolean).pop() ?? p;

export function menuStateFor(s: AppState): MenuSync {
  const sel = s.selected.size;
  const icons = s.viewMode === 'icons';
  const inArchive = archiveSplit(s.currentPath) !== null;
  // On a server: files can be opened, renamed, copied, moved and deleted;
  // the tools that read or rewrite files on this Mac's disk can't run there.
  const onServer = isRemote(s.currentPath);
  const selFiles = s.entries.filter(e => s.selected.has(e.path) && !e.is_dir);
  const first = [...s.selected][0];

  const panes = usePanes.getState().order.length;
  const checks: Record<string, boolean> = {
    split_view: panes > 1,
    view_list: !icons,
    view_icons: icons,
    hidden: s.showHidden,
    folders_first: s.foldersFirst,
    compact: s.density === 'compact',
    git_panel: s.gitPanelOpen,
    sort_asc: s.sortDir === 'asc',
    sort_desc: s.sortDir === 'desc',
  };
  for (const c of SORT_IDS) checks[`sort_${c}`] = s.sortCol === c;
  for (const g of GROUP_IDS) checks[`group_${g}`] = s.groupBy === g;

  const folderTools = !inArchive && !onServer && !!s.currentPath;
  const fileTools = !inArchive && !onServer;
  const enabled: Record<string, boolean> = {
    back: s.historyIndex > 0,
    forward: s.historyIndex < s.history.length - 1,
    up: !!s.currentPath && s.currentPath !== '/' && !/^\/@remote\/[^/]+$/.test(s.currentPath),
    open: sel > 0,
    open_terminal: !onServer,
    quick_look: s.previewOpen || !!previewTarget(s),
    get_info: sel > 0 || !!s.propertiesPath,
    rename: sel === 1 && !inArchive,
    compress: sel > 0 && fileTools,
    zip_submit: folderTools,
    print: !onServer && selFiles.some(f => PRINTABLE_EXTS.has(f.ext)),
    trash: sel > 0 && !inArchive,
    new_folder: !inArchive,
    new_file: !inArchive,
    icons_bigger: icons && s.iconSize < ICON_SIZE_MAX,
    icons_smaller: icons && s.iconSize > ICON_SIZE_MIN,
    next_tab: s.tabs.length > 1,
    prev_tab: s.tabs.length > 1,
    add_pane: panes < MAX_PANES,
    next_pane: panes > 1,
    close_pane: panes > 1,
    copy_to_pane: panes > 1 && sel > 0,
    move_to_pane: panes > 1 && sel > 0 && !inArchive,
    tool_space: folderTools,
    tool_large_old: folderTools,
    tool_dupes: folderTools,
    tool_tidy: folderTools,
    tool_flatten: folderTools,
    tool_compare_folders: folderTools,
    tool_find: folderTools,
    tool_meaning: folderTools,
    tool_replace: folderTools,
    tool_ask: folderTools,
    tool_explain: folderTools,
    tool_rules: folderTools,
    tool_rename_batch: sel > 0 && fileTools,
    tool_smart_rename: sel > 0 && fileTools,
    tool_auto_tag: selFiles.length > 0 && fileTools,
  };

  const labels: Record<string, string> = {
    undo: s.undoLabel ? `Undo ${s.undoLabel}` : 'Undo',
    redo: s.redoLabel ? `Redo ${s.redoLabel}` : 'Redo',
    quick_look: s.previewOpen ? 'Close Quick Look' : 'Quick Look',
    get_info: s.propertiesPath ? 'Hide Info' : 'Get Info',
    compress: sel > 1 ? `Compress ${sel} Items…` : sel === 1 && first ? `Compress “${name(first)}”…` : 'Compress…',
  };
  return { checks, enabled, labels };
}

/** A text field (or the code editor) has the keyboard. */
function editing(): boolean {
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable;
}

/** Text is selected where the keyboard is (a PDF's words in the preview). Mirrors App.tsx's ⌘C. */
function textSelected(): boolean {
  const sel = window.getSelection();
  const focus = document.activeElement;
  return !!sel && !sel.isCollapsed && !!sel.toString().trim() &&
    (!focus || focus === document.body || focus.contains(sel.anchorNode));
}

/** Let macOS do Cut, Copy, Paste, Undo… on the text that has the keyboard. */
function nativeEdit(action: string) {
  void invoke('menu_native_edit', { action }).catch(() => {});
}

let homeDir: string | null = null;
async function home(): Promise<string> {
  homeDir ??= await invoke<string>('get_home_dir');
  return homeDir;
}

export interface MenuHost {
  /** Open the New Folder / New File dialog. */
  newItem: (type: 'folder' | 'file') => void;
}

/** Carry out menu item `id` in this window. */
export function runMenu(id: string, host: MenuHost): void {
  const s = useAppStore.getState();
  const selected = [...s.selected];
  const dir = s.currentPath;
  const global = window as unknown as { __focusSearch?: () => void; __editPath?: () => void };

  if (id.startsWith('sort_') && id !== 'sort_asc' && id !== 'sort_desc') {
    const col = id.slice(5) as SortCol;
    if (SORT_IDS.includes(col)) s.setSortCol(col, s.sortCol === col ? s.sortDir : undefined);
    return;
  }
  if (id.startsWith('group_')) {
    const g = id.slice(6) as GroupBy;
    if (GROUP_IDS.includes(g)) s.setGroupBy(g);
    return;
  }

  switch (id) {
    // ── Files (app) ──
    case 'settings': s.openToolModal({ kind: 'settings' }); return;
    case 'shortcuts': s.openToolModal({ kind: 'settings', tab: 'shortcuts' }); return;

    // ── File ──
    case 'new_window': void newWindowDir(dir).then(path => invoke('open_new_window', { path })).catch(() => {}); return;
    case 'new_tab': void s.newTab(); return;
    case 'new_folder': host.newItem('folder'); return;
    case 'new_file': host.newItem('file'); return;
    case 'open': s.openSelected(); return;
    case 'open_terminal': {
      const one = selected.length === 1 ? s.entries.find(e => e.path === selected[0] && e.is_dir) : undefined;
      void s.openInTerminal(one?.path ?? dir);
      return;
    }
    case 'quick_look':
      if (s.previewOpen) s.setPreviewOpen(false);
      else if (previewTarget(s)) s.togglePreview();
      return;
    case 'get_info':
      if (s.propertiesPath) s.closeProperties();
      else if (selected[0]) s.openProperties(selected[0]);
      return;
    case 'rename': if (selected[0]) s.setRenaming(selected[0]); return;
    case 'compress': if (selected.length) s.openToolModal({ kind: 'compress', paths: selected }); return;
    case 'zip_submit': s.openToolModal({ kind: 'compress', paths: selected.length ? selected : [dir], submit: true }); return;
    case 'print': {
      const files = s.entries.filter(e => s.selected.has(e.path) && !e.is_dir && PRINTABLE_EXTS.has(e.ext));
      if (files.length) s.openToolModal({ kind: 'print', paths: files.map(e => e.path) });
      return;
    }
    case 'trash': void s.trashSelected(); return;
    case 'close_tab': void s.closeTab(s.activeTabId); return;
    case 'copy_to_pane': case 'move_to_pane':
      if (!transferToOtherPane(id === 'copy_to_pane')) {
        s.addToast(usePanes.getState().order.length < 2 ? 'Turn on Split View (⌘\\) to copy between panes' : 'Select what to copy first', 'info');
      }
      return;

    // ── Edit: text first, files otherwise ──
    case 'undo': if (editing()) nativeEdit('undo'); else void s.undo(); return;
    case 'redo': if (editing()) nativeEdit('redo'); else void s.redo(); return;
    case 'cut': if (editing()) nativeEdit('cut'); else s.cutSelected(); return;
    case 'copy': if (editing() || textSelected()) nativeEdit('copy'); else s.copySelected(); return;
    case 'paste': if (editing()) nativeEdit('paste'); else void s.paste(); return;
    case 'select_all': if (editing()) nativeEdit('select_all'); else s.selectAll(); return;
    case 'copy_path': void copyPaths(selected.length ? selected : [dir]); return;
    case 'find': global.__focusSearch?.(); return;
    case 'find_file': s.openToolModal({ kind: 'find', dir, mode: 'file' }); return;

    // ── View ──
    case 'view_list': s.setViewMode('details'); return;
    case 'view_icons': s.setViewMode('icons'); return;
    case 'sort_asc': s.setSortCol(s.sortCol, 'asc'); return;
    case 'sort_desc': s.setSortCol(s.sortCol, 'desc'); return;
    case 'folders_first': s.toggleFoldersFirst(); return;
    case 'hidden': void s.toggleHidden(); return;
    case 'compact': s.setDensity(s.density === 'compact' ? 'comfortable' : 'compact'); return;
    case 'git_panel': s.toggleGitPanel(); return;
    case 'split_view': toggleSplit(); return;
    case 'add_pane': void openPane(); return;
    case 'next_pane': focusNextPane(); focusPaneList(usePanes.getState().active); return;
    case 'close_pane': closePane(usePanes.getState().active); return;
    case 'icons_bigger': if (s.viewMode === 'icons') s.setIconSize(s.iconSize + ICON_SIZE_STEP); return;
    case 'icons_smaller': if (s.viewMode === 'icons') s.setIconSize(s.iconSize - ICON_SIZE_STEP); return;
    case 'refresh': void s.refresh({ force: true }); return;

    // ── Go ──
    case 'back': s.goBack(); return;
    case 'forward': s.goForward(); return;
    case 'up': s.goUp(); return;
    case 'go_home': void home().then(h => s.navigate(h)); return;
    case 'go_desktop': void home().then(h => s.navigate(`${h}/Desktop`)); return;
    case 'go_documents': void home().then(h => s.navigate(`${h}/Documents`)); return;
    case 'go_downloads': void home().then(h => s.navigate(`${h}/Downloads`)); return;
    case 'go_applications': void s.navigate('/Applications'); return;
    case 'go_to_folder': global.__editPath?.(); return;
    case 'connect_server': s.openToolModal({ kind: 'connectServer' }); return;

    // ── Tools ──
    case 'tool_space': s.openToolModal({ kind: 'spaceUsage', dir }); return;
    case 'tool_large_old': s.openToolModal({ kind: 'largeOld', dir }); return;
    case 'tool_dupes': s.openToolModal({ kind: 'dupes', dir }); return;
    case 'tool_tidy': s.openToolModal({ kind: 'organize', dir }); return;
    case 'tool_flatten': s.openToolModal({ kind: 'organize', dir, mode: 'flatten' }); return;
    case 'tool_compare_folders': s.openToolModal({ kind: 'compareFolders', left: dir }); return;
    case 'tool_find': s.openToolModal({ kind: 'find', dir }); return;
    case 'tool_meaning': s.openToolModal({ kind: 'find', dir, mode: 'meaning' }); return;
    case 'tool_replace': s.openToolModal({ kind: 'replace', paths: selected.length ? selected : [dir] }); return;
    case 'tool_ask': void s.ensureAiAgents(); s.openToolModal({ kind: 'askFolder', dir }); return;
    case 'tool_explain': void s.ensureAiAgents(); s.openToolModal({ kind: 'askFolder', dir, project: true }); return;
    case 'tool_rules': s.openToolModal({ kind: 'folderRules', dir }); return;
    case 'tool_rename_batch': if (selected.length) s.openToolModal({ kind: 'rename', paths: selected }); return;
    case 'tool_smart_rename':
      if (selected.length) { void s.ensureAiAgents(); s.openToolModal({ kind: 'rename', paths: selected, mode: 'ai' }); }
      return;
    case 'tool_auto_tag': {
      const files = s.entries.filter(e => s.selected.has(e.path) && !e.is_dir).map(e => e.path);
      if (files.length) { void s.ensureAiAgents(); s.openToolModal({ kind: 'autoTag', paths: files }); }
      return;
    }

    // ── Window ──
    case 'next_tab': s.nextTab(); return;
    case 'prev_tab': s.prevTab(); return;
  }
}

/**
 * File windows: carry out menu items, and keep the menu bar in step while
 * this window is in front.
 */
export function useMenuBar(host: MenuHost): void {
  const hostRef = useRef(host);
  hostRef.current = host;

  useEffect(() => {
    if (!IN_TAURI) return;
    const win = getCurrentWebviewWindow();
    let last = '';
    const sync = (force: boolean) => {
      if (!document.hasFocus()) return;
      const state = menuStateFor(useAppStore.getState());
      const json = JSON.stringify(state);
      if (json === last && !force) return;
      last = json;
      void invoke('menu_sync', { sync: state }).catch(() => {});
    };
    let timer = 0;
    const later = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => sync(false), 60);
    };
    const unsubscribe = useAppStore.subscribe(later);
    // Panes opening and closing change the View menu too.
    const unsubscribePanes = usePanes.subscribe(later);
    // Coming to the front: this window's state replaces the last one's.
    const onFocus = () => sync(true);
    window.addEventListener('focus', onFocus);
    sync(true);
    const unlisten = win.listen<string>('menu', e => runMenu(e.payload, hostRef.current));
    return () => {
      unsubscribe();
      unsubscribePanes();
      window.clearTimeout(timer);
      window.removeEventListener('focus', onFocus);
      void unlisten.then(f => f());
    };
  }, []);
}
