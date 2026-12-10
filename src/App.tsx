import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { allStores, restorePanes, useAppStore } from './store';
import { previewTarget, dirtyPaths } from './store/selectors';
import { useDragResize } from './hooks/useDragResize';
import { useModalFocus } from './hooks/useModalFocus';
import { useMouseHistory } from './hooks/useMouseHistory';
import { useSidebarWidth } from './hooks/useSidebarWidth';
import { rowId } from './components/FileList';
import { PREVIEW_W_MIN, PREVIEW_W_MAX, DEFAULT_PREVIEW_WIDTH, ICON_SIZE_STEP } from './store/settings';
import { Sidebar }          from './components/Sidebar';
import { Toolbar }          from './components/Toolbar';
import { TabBar }           from './components/TabBar';
import { Panes }            from './components/Panes';
import { StatusBar }        from './components/StatusBar';
import { PathBar }          from './components/PathBar';
import { ContextMenu }      from './components/ContextMenu';
import { ToastContainer }   from './components/Toast';
import { PropertiesPanel }  from './components/PropertiesPanel';
import { PreviewPane }      from './components/PreviewPane';
import { TransferPanel }    from './components/TransferPanel';
import { ConflictDialog }   from './components/ConflictDialog';
import { GitPanel }         from './components/GitPanel';
import { ToolModals } from './components/ToolModals';
import { PRINTABLE_EXTS } from './components/tools/PrintModal';
import { useMenuBar } from './menuBar';
import { useSettingsListener } from './settingsSync';
import { newWindowDir } from './prefs';
import './styles/index.css';

/** Sidebar resize bounds, and the width its divider snaps back to. */
const SIDEBAR_W_MIN = 140;
const SIDEBAR_W_MAX = 380;
const SIDEBAR_W_DEFAULT = 220;
/** The compact layout's sidebar: the labels have room to spare at 200. */
const SIDEBAR_W_COMPACT = 200;

/** The file list never shrinks below this, however wide the preview is dragged. */
const LIST_W_FLOOR = 260;

// ── New-item dialog modal ─────────────────────────────────

function NewItemModal({ type, onCommit, onCancel }: {
  type: 'folder' | 'file';
  onCommit: (name: string) => void;
  onCancel: () => void;
}) {
  const defaultName = type === 'folder' ? 'New Folder' : 'New File.txt';
  const [val, setVal] = useState(defaultName);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.focus();
      const extIdx = defaultName.lastIndexOf('.');
      inputRef.current.setSelectionRange(0, extIdx > 0 ? extIdx : defaultName.length);
    }
  }, []);

  const commit = () => { const t = val.trim(); if (t) onCommit(t); else onCancel(); };

  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal" onClick={e => e.stopPropagation()}>
        <div className="modal-title">{type === 'folder' ? 'New Folder' : 'New File'}</div>
        <input
          ref={inputRef}
          className="modal-input"
          value={val}
          onChange={e => setVal(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') onCancel(); }}
          spellCheck={false}
          placeholder={defaultName}
          aria-label="Name"
        />
        <div className="modal-actions">
          <button className="btn btn-ghost" onClick={onCancel}>Cancel</button>
          <button className="btn btn-primary" onClick={commit}>Create</button>
        </div>
      </div>
    </div>
  );
}

// ── App root ─────────────────────────────────────────────

/**
 * Force the window shut, bypassing the close handler below. Wrapped because the
 * Tauri window API is unavailable outside the app shell (tests, `vite preview`).
 */
async function closeWindowNow() {
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await getCurrentWindow().destroy();
  } catch {
    // Nothing to close.
  }
}

/** Last chance to keep unsaved edits when the window is closing. */
function UnsavedChangesModal({ paths, onSaveAll, onDiscard, onCancel }: {
  paths: string[];
  onSaveAll: () => void;
  onDiscard: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal" onClick={e => e.stopPropagation()} role="alertdialog" aria-modal="true">
        <div className="modal-title">Unsaved changes</div>
        <div className="modal-text">
          {paths.length === 1
            ? <>“{paths[0].split('/').pop()}” has unsaved changes.</>
            : <>{paths.length} files have unsaved changes.</>}
        </div>
        <ul className="modal-list">
          {paths.slice(0, 6).map(p => <li key={p} title={p}>{p.split('/').pop()}</li>)}
          {paths.length > 6 && <li>and {paths.length - 6} more…</li>}
        </ul>
        <div className="modal-actions">
          <button className="btn btn-ghost" onClick={onCancel}>Cancel</button>
          <button className="btn btn-ghost" onClick={onDiscard}>Discard</button>
          <button className="btn btn-primary" onClick={onSaveAll}>Save All</button>
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const {
    loadQuickLocations,
    goBack, goForward, goUp, refresh,
    copySelected, cutSelected, paste,
    trashSelected, selectAll,
    openSelected, openProperties, closeProperties,
    setRenaming, selected,
    showHidden, toggleHidden,
    propertiesPath,
    createFolder, createFile,
    setContextMenu,
    previewOpen, previewWidth, togglePreview,
    setPreviewWidth, commitPreviewWidth,
    initTabs, initTransfers, loadLaunchInfo,
  } = useAppStore();

  const density = useAppStore(s => s.density);
  const sidebarDefault = density === 'compact' ? SIDEBAR_W_COMPACT : SIDEBAR_W_DEFAULT;
  // Remembered per layout, so switching layouts lands on that layout's width.
  const [sidebarWidth, setSidebarWidth, commitSidebarWidth] =
    useSidebarWidth(density, sidebarDefault, SIDEBAR_W_MIN, SIDEBAR_W_MAX);
  const [newItemModal, setNewItemModal] = useState<'folder' | 'file' | null>(null);
  const [closePrompt, setClosePrompt] = useState<string[] | null>(null);

  const sidebarResize = useDragResize({
    value: sidebarWidth,
    min: SIDEBAR_W_MIN,
    max: SIDEBAR_W_MAX,
    onChange: setSidebarWidth,
    onCommit: commitSidebarWidth,
    resetTo: sidebarDefault,
    label: 'Resize sidebar',
  });

  const previewResize = useDragResize({
    value: previewWidth,
    min: PREVIEW_W_MIN,
    // Re-read at drag time so the panel can never crowd out the file list,
    // whatever the window has been resized to since startup.
    max: () => Math.min(PREVIEW_W_MAX, window.innerWidth - sidebarWidth - LIST_W_FLOOR),
    onChange: setPreviewWidth,
    onCommit: commitPreviewWidth,
    // The divider is on the panel's left edge, so leftward drags widen it.
    invert: true,
    resetTo: DEFAULT_PREVIEW_WIDTH,
    label: 'Resize preview panel',
  });

  // Boot
  useEffect(() => {
    // Dev-driver hook — lets external tooling steer the app (navigation,
    // view mode, modals) without accessibility permissions.
    if (import.meta.env.DEV) (window as any).__appStore = useAppStore;
    async function boot() {
      await loadQuickLocations();
      const home: string = await invoke('get_home_dir');
      // Spawned windows carry their start dir in ?dir= and skip restore.
      const startDir = new URLSearchParams(window.location.search).get('dir') ?? undefined;
      // Restores persisted tabs (or opens one at home) and navigates.
      await initTabs(home, startDir);
      // …and last session's other panes, unless this window was opened on a folder.
      if (!startDir) await restorePanes();
    }
    boot();
    initTransfers();
    void loadLaunchInfo();
  }, []);

  // Live refresh: the backend watches the current directory and emits
  // fs-changed (bursts arrive batched, at most one every 100 ms); debounce
  // coalesces them (e.g. a transfer writing many files) into one listing
  // refresh. Events for other directories are ignored — only what is
  // visible gets refreshed.
  useEffect(() => {
    // One debounce per folder: split view can show two that change at once.
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    let unlisten: (() => void) | undefined;
    let cancelled = false;

    listen<{ dir: string; paths: string[] }>('fs-changed', ev => {
      const dir = ev.payload.dir;
      // Every pane showing that folder (split view can show it twice).
      if (!allStores().some(st => st.getState().currentPath === dir)) return;
      clearTimeout(timers.get(dir));
      timers.set(dir, setTimeout(() => {
        timers.delete(dir);
        for (const st of allStores()) if (st.getState().currentPath === dir) void st.getState().refresh();
      }, 150));
    }).then(fn => {
      if (cancelled) fn(); else unlisten = fn;
    }).catch(() => {});

    return () => {
      cancelled = true;
      unlisten?.();
      for (const t of timers.values()) clearTimeout(t);
    };
  }, []);

  // WKWebView does not re-resolve `var()`-derived colors on existing nodes when
  // prefers-color-scheme flips — elements keep their old resolved color until a
  // layout-forcing restyle (a system theme switch mid-session shows white text
  // on the light sidebar, invisible). Toggling display on <body> forces a full
  // style recalc within one task, so no intermediate frame is painted.
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const recalc = () => {
      const el = document.body;
      el.style.display = 'none';
      void el.offsetHeight;
      el.style.display = '';
    };
    mq.addEventListener('change', recalc);
    return () => mq.removeEventListener('change', recalc);
  }, []);

  // Intercept the window close while any buffer has unsaved edits. This is the
  // only guard on the edit flow: switching files keeps dirty buffers in memory,
  // so quitting is the one point where work could actually be lost.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;

    (async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const off = await getCurrentWindow().onCloseRequested(event => {
          const paths = dirtyPaths(useAppStore.getState());
          if (!paths.length) return; // nothing to lose; let it close
          event.preventDefault();
          setClosePrompt(paths);
        });
        if (cancelled) off();
        else unlisten = off;
      } catch {
        // Not running inside the app shell, so there is no window to guard.
      }
    })();

    return () => { cancelled = true; unlisten?.(); };
  }, []);

  // Every modal traps focus, closes on Escape and hands focus back.
  useModalFocus();

  // The macOS menu bar acts on this window while it's in front, and
  // changes made in Settings reach it.
  useMenuBar({ newItem: setNewItemModal });
  useSettingsListener();
  useMouseHistory();

  // Global keyboard shortcuts
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      const tag = el.tagName;
      // `isContentEditable` matters for the code editor arriving in a later
      // step — CodeMirror's surface is a contenteditable div, not a textarea.
      const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || el.isContentEditable;

      // '/' or Cmd+F → focus search
      if (!inInput && (e.key === '/' || (e.key === 'f' && (e.metaKey || e.ctrlKey)))) {
        e.preventDefault();
        (window as any).__focusSearch?.();
        return;
      }

      // Escape → close context menu, otherwise drop the selection
      if (e.key === 'Escape') {
        const s = useAppStore.getState();
        if (s.contextMenu) { setContextMenu(null); return; }
        if (s.renamingPath) { setRenaming(null); return; }
        // Escape inside the editor belongs to the editor — it closes the find
        // panel. CodeMirror calls preventDefault but the event still reaches
        // this window listener, and clearing the selection here would swap the
        // previewed file out from under the search the user just dismissed.
        if (inInput) return;
        s.clearSelection();
        return;
      }

      // Tab management — window-level keys, valid even while a field has
      // focus (⌘T/⌘W/⌃⇥ never do anything useful inside a text input).
      // Actions come from getState() so this effect stays stable across
      // tab switches.
      if (e.metaKey && !e.shiftKey && !e.altKey && (e.code === 'KeyT' || e.key === 't')) {
        e.preventDefault();
        void useAppStore.getState().newTab();
        return;
      }
      // ⌘N → new window, at the current directory unless Settings names a folder.
      if (e.metaKey && !e.shiftKey && !e.altKey && (e.code === 'KeyN' || e.key === 'n')) {
        e.preventDefault();
        void newWindowDir(useAppStore.getState().currentPath)
          .then(path => invoke('open_new_window', { path }))
          .catch(() => {});
        return;
      }
      if (e.metaKey && !e.shiftKey && !e.altKey && (e.code === 'KeyW' || e.key === 'w')) {
        e.preventDefault();
        const s = useAppStore.getState();
        void s.closeTab(s.activeTabId);
        return;
      }
      if (e.ctrlKey && e.key === 'Tab') {
        e.preventDefault();
        const s = useAppStore.getState();
        if (e.shiftKey) s.prevTab(); else s.nextTab();
        return;
      }
      if (e.metaKey && e.shiftKey && (e.key === ']' || e.key === '[')) {
        e.preventDefault();
        const s = useAppStore.getState();
        if (e.key === ']') s.nextTab(); else s.prevTab();
        return;
      }

      // ⌘L → type a path (the title turns into an address field).
      if (e.metaKey && !e.shiftKey && !e.altKey && (e.code === 'KeyL' || e.key === 'l')) {
        e.preventDefault();
        (window as any).__editPath?.();
        return;
      }

      if (inInput) return; // Don't trigger below shortcuts while typing

      // ⇧F10, the Menu key or ⌃↵ → the context menu, for whoever can't
      // right-click. It opens on the keyboard cursor's row (or the folder
      // background when nothing is selected) with its first item focused.
      if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu' ||
          (e.ctrlKey && !e.metaKey && e.key === 'Enter')) {
        e.preventDefault();
        const s = useAppStore.getState();
        const target = s.cursorPath ?? [...s.selected][0] ?? null;
        const rowRect = target ? document.getElementById(rowId(target))?.getBoundingClientRect() : null;
        const listRect = document.querySelector('.file-list')?.getBoundingClientRect();
        const x = rowRect ? rowRect.left + 28 : (listRect?.left ?? 0) + 24;
        const y = rowRect ? rowRect.bottom : (listRect?.top ?? 0) + 24;
        setContextMenu({ x, y, targetPath: target, keyboard: true });
        return;
      }

      // Undo/redo — after the inInput guard so text fields keep native undo.
      if (e.metaKey && !e.altKey && (e.code === 'KeyZ' || e.key === 'z')) {
        e.preventDefault();
        const s = useAppStore.getState();
        if (e.shiftKey) void s.redo(); else void s.undo();
        return;
      }

      // Navigation
      if (e.altKey && e.key === 'ArrowLeft')  { e.preventDefault(); goBack(); return; }
      if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); goForward(); return; }
      if (e.altKey && e.key === 'ArrowUp')    { e.preventDefault(); goUp(); return; }
      // ⌘[ / ⌘] — Finder's Back/Forward (advertised in the toolbar tooltips).
      // Matched on `code` too: some layouts report a different `key` for these.
      if (e.metaKey && !e.shiftKey && !e.altKey && !e.ctrlKey) {
        if (e.code === 'BracketLeft' || e.key === '[')  { e.preventDefault(); goBack(); return; }
        if (e.code === 'BracketRight' || e.key === ']') { e.preventDefault(); goForward(); return; }
      }
      // macOS conventions: ⌘↑ goes up a level, ⌘↓ opens the selection.
      if (e.metaKey && e.key === 'ArrowUp')   { e.preventDefault(); goUp(); return; }
      if (e.metaKey && e.key === 'ArrowDown') { e.preventDefault(); openSelected(); return; }
      if ((e.key === 'F5') || (e.metaKey && e.key === 'r')) { e.preventDefault(); refresh({ force: true }); return; }

      // Finder-style icon sizing — icon view only.
      if (e.metaKey && (e.key === '=' || e.key === '+' || e.key === '-')) {
        const s = useAppStore.getState();
        if (s.viewMode === 'icons') {
          e.preventDefault();
          s.setIconSize(s.iconSize + (e.key === '-' ? -ICON_SIZE_STEP : ICON_SIZE_STEP));
        }
        return;
      }

      // Clipboard
      if (e.metaKey && e.key === 'c') {
        // Text selected in the preview (a PDF's words, a document) is what
        // ⌘C copies, not the selected files, while the keyboard is there.
        // (Clicking the file list leaves a selection behind but takes focus.)
        const sel = window.getSelection();
        const focus = document.activeElement;
        if (sel && !sel.isCollapsed && sel.toString().trim() &&
            (!focus || focus === document.body || focus.contains(sel.anchorNode))) return;
        e.preventDefault(); copySelected(); return;
      }
      if (e.metaKey && e.key === 'x') { e.preventDefault(); cutSelected(); return; }
      if (e.metaKey && e.key === 'v') { e.preventDefault(); paste(); return; }

      // Selection
      if (e.metaKey && e.key === 'a') { e.preventDefault(); selectAll(); return; }

      // Open
      if (e.key === 'Enter') { e.preventDefault(); openSelected(); return; }

      // Rename
      if (e.key === 'F2') {
        e.preventDefault();
        const p = [...selected][0];
        if (p) setRenaming(p);
        return;
      }

      // Delete to Trash
      if (e.key === 'Delete' || (e.metaKey && e.key === 'Backspace')) {
        e.preventDefault();
        trashSelected();
        return;
      }

      // New Folder / New File
      if (e.metaKey && e.shiftKey && (e.code === 'KeyN' || e.key === 'N' || e.key === 'n')) { e.preventDefault(); setNewItemModal('folder'); return; }
      if (e.metaKey && e.altKey  && (e.code === 'KeyN' || e.key === 'N' || e.key === 'n'))  { e.preventDefault(); setNewItemModal('file'); return; }

      // Toggle hidden files
      // ⌘. and Finder's ⌘⇧. (the toolbar tooltip's shortcut; with Shift the
      // key reads '>', so match the physical key too).
      if (e.metaKey && (e.key === '.' || e.code === 'Period')) { e.preventDefault(); toggleHidden(); return; }

      // Git panel
      if (e.metaKey && e.shiftKey && (e.code === 'KeyG' || e.key === 'G')) {
        e.preventDefault();
        useAppStore.getState().toggleGitPanel();
        return;
      }

      // Save the previewed buffer. When CodeMirror has focus this never runs —
      // `inInput` catches its contenteditable surface and its own keymap fires.
      if (e.metaKey && (e.code === 'KeyS' || e.key === 's')) {
        e.preventDefault();
        const s = useAppStore.getState();
        const t = previewTarget(s);
        if (t && !t.is_dir) void s.saveBuffer(t.path);
        return;
      }

      // Toggle edit mode, opening the panel if it was closed.
      if (e.metaKey && (e.code === 'KeyE' || e.key === 'e')) {
        e.preventDefault();
        const s = useAppStore.getState();
        if (!s.previewOpen) s.setPreviewOpen(true);
        s.toggleEditing();
        return;
      }

      // Preview panel — Space mirrors Quick Look, ⌘⌥P is the explicit binding.
      if (e.key === ' ' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        // A focused button treats Space as activation; don't do both.
        if (el.closest('button')) return;
        e.preventDefault();
        togglePreview();
        return;
      }
      if (e.metaKey && e.altKey && (e.code === 'KeyP' || e.key === 'p' || e.key === 'P')) {
        e.preventDefault();
        togglePreview();
        return;
      }
      // Print the selected files.
      if (e.metaKey && !e.altKey && !e.shiftKey && !e.ctrlKey && (e.code === 'KeyP' || e.key === 'p')) {
        e.preventDefault();
        const s = useAppStore.getState();
        const files = s.entries.filter(en => s.selected.has(en.path) && !en.is_dir && PRINTABLE_EXTS.has(en.ext));
        if (files.length) s.openToolModal({ kind: 'print', paths: files.map(en => en.path) });
        else s.addToast(s.selected.size ? "These can't be printed" : 'Select the files to print first', 'info');
        return;
      }

      // Properties
      if (e.metaKey && e.key === 'i') {
        e.preventDefault();
        if (propertiesPath) { closeProperties(); return; }
        const p = [...selected][0];
        if (p) openProperties(p);
        return;
      }
    };

    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [selected, propertiesPath, showHidden]);

  return (
    <div className="app-shell">
      <Toolbar />
      <TabBar />

      <div className="main-layout">
        <Sidebar sidebarWidth={sidebarWidth} />
        <div {...sidebarResize.handleProps} />
        <Panes />
        {previewOpen && (
          <>
            <div {...previewResize.handleProps} />
            <div className="preview-slot" style={{ width: previewWidth }}>
              <PreviewPane />
            </div>
          </>
        )}
        <GitPanel />
        <PropertiesPanel />
      </div>

      <StatusBar />
      <PathBar />

      {/* Overlays */}
      <ContextMenu />
      <ToastContainer />
      <TransferPanel />
      <ConflictDialog />
      <ToolModals />

      {/* New item modal */}
      {newItemModal && (
        <NewItemModal
          type={newItemModal}
          onCommit={name => {
            if (newItemModal === 'folder') createFolder(name);
            else createFile(name);
            setNewItemModal(null);
          }}
          onCancel={() => setNewItemModal(null)}
        />
      )}

      {/* Quit guard */}
      {closePrompt && (
        <UnsavedChangesModal
          paths={closePrompt}
          onCancel={() => setClosePrompt(null)}
          onDiscard={() => { setClosePrompt(null); void closeWindowNow(); }}
          onSaveAll={async () => {
            const { saveBuffer } = useAppStore.getState();
            // Sequential so a conflict on one file stops the quit rather than
            // racing several writes and closing over the top of a prompt.
            for (const p of closePrompt) {
              const ok = await saveBuffer(p);
              if (!ok) { setClosePrompt(null); return; }
            }
            setClosePrompt(null);
            void closeWindowNow();
          }}
        />
      )}
    </div>
  );
}
