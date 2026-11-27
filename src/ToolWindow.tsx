import { useEffect, useRef } from 'react';
import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import { emitTo } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { useAppStore } from './store';
import { uiZoom, usePrefs } from './prefs';
import { ToolModalView } from './components/ToolModals';
import { ToastContainer } from './components/Toast';
import { closeTopDialog } from './components/tools/Modal';
import type { ToolSelect, ToolShow, ToolToast } from './toolWindows';
import './styles/toolwindow.css';

/**
 * The page in a tool window (`tool-N`, see src-tauri/src/toolwin.rs): one
 * tool dialog, filling the window. The window is reused: it waits hidden,
 * is sent a dialog (`tool:show`), lays it out, asks to be fitted to it and
 * shown, and when the dialog closes goes back to waiting.
 *
 * Its store is a copy that starts from what the file window sent. What the
 * dialog does to files goes to the file window (see `startToolWindow`).
 */

/** Dialogs that get the large frame instead of one fitted to them. */
const LARGE = '.tool-modal-xl, .img-editor';

/** The file window of the dialog being shown (or last shown). */
let parent: string | null = null;
/** A dialog is showing (not waiting, not closing). */
let showing = false;
/** Counts openings; each lays its dialog out afresh and reveals the window. */
const useOpening = create<{ n: number }>(() => ({ n: 0 }));

function tell(event: string, payload?: unknown) {
  if (parent) void emitTo(parent, event, payload).catch(() => {});
}

function nextOpening() {
  useOpening.setState(s => ({ n: s.n + 1 }));
}

function show(json: string) {
  let p: ToolShow;
  try { p = JSON.parse(json) as ToolShow; } catch { return; }
  parent = p.parent;
  showing = false; // no echo of this setup back to the file window
  useAppStore.setState({
    currentPath: p.currentPath,
    showHidden: p.showHidden,
    entries: p.entries,
    selected: new Set(p.selected),
    cursorPath: p.cursorPath,
    anchorPath: p.cursorPath,
    toasts: [],
    toolModal: p.modal,
  });
  showing = true;
  nextOpening();
}

/** The dialog closed: messages still up go to the file window, then hide. */
function closed() {
  const left: ToolToast[] = useAppStore.getState().toasts.map(t => ({ message: t.message, type: t.type }));
  if (left.length) tell('tool:toasts', left);
  showing = false;
  useAppStore.setState({ toasts: [] });
  void invoke('tool_window_close').catch(() => {});
}

/** Set up once, before the first render, in a tool window only. */
export function startToolWindow() {
  document.documentElement.classList.add('tool-window');
  if (import.meta.env.DEV) (window as unknown as { __appStore: typeof useAppStore }).__appStore = useAppStore;

  // What the dialog does to files reaches the file window: refreshes (new
  // files, undo), the files it selects or the folder it goes to, and its
  // messages once it has closed.
  const base = useAppStore.getState();
  let refreshQueued = false;
  const queueRefresh = () => {
    if (refreshQueued) return;
    refreshQueued = true;
    setTimeout(() => { refreshQueued = false; tell('tool:refresh'); }, 0);
  };
  useAppStore.setState({
    refresh: async opts => { queueRefresh(); await base.refresh(opts); },
    refreshJournal: async () => { queueRefresh(); await base.refreshJournal(); },
    addToast: (message, type) => {
      if (showing) base.addToast(message, type);
      else tell('tool:toasts', [{ message, type: type ?? 'info' }]);
    },
    navigate: async path => {
      useAppStore.setState({ currentPath: path, entries: [], selected: new Set(), cursorPath: null, anchorPath: null });
      await useAppStore.getState().refresh();
      return true;
    },
    // The file window keeps its own folder sizes and git badges.
    loadFolderSizes: async () => {},
    syncGitFor: async () => {},
  });
  useAppStore.subscribe((s, prev) => {
    if (prev.toolModal && !s.toolModal && showing) { closed(); return; }
    // A dialog that opens another: show that one in this window instead.
    if (prev.toolModal && s.toolModal && s.toolModal !== prev.toolModal && showing) nextOpening();
    if (!showing || (s.currentPath === prev.currentPath && s.selected === prev.selected)) return;
    // Only new files picked (a tool's output), or a new folder; files that
    // merely went away are dropped by the file window's own refresh.
    const added = [...s.selected].some(p => !prev.selected.has(p));
    if (s.currentPath !== prev.currentPath || added) {
      const msg: ToolSelect = { dir: s.currentPath, paths: [...s.selected], cursor: s.cursorPath };
      tell('tool:select', msg);
    }
  });

  const win = getCurrentWebviewWindow();
  // Listening first, then ask for a dialog sent before this page was.
  void win.listen<string>('tool:show', e => show(e.payload)).then(() =>
    invoke<string | null>('tool_window_ready').then(p => { if (p) show(p); }).catch(() => {}));
  // Hidden again: drop what the last dialog left.
  void win.listen('tool:hidden', () => {
    if (showing) return;
    useAppStore.setState({
      toolModal: null, entries: [], selected: new Set(), cursorPath: null, anchorPath: null, toasts: [],
      dupesOpen: false, dupeGroups: [], dupeChecked: new Set(),
    });
  });
  // The red button or ⌘W: closed the way the dialog's own × closes it.
  void win.listen('tool:close-request', () => {
    if (useAppStore.getState().toolModal && closeTopDialog()) return;
    if (useAppStore.getState().toolModal) useAppStore.getState().closeToolModal();
    else void invoke('tool_window_close').catch(() => {});
  });
}

interface Measured { w: number; h: number; large: boolean; title: string }

/**
 * The dialog's natural size, laid out once without the window's size forced
 * on it: width and height, or (once shown) the height at the current width.
 * `free` also lifts the window's width as a limit, for a window that is to
 * be made wider (a larger interface size).
 */
function measure(heightOnly: boolean, free = false): Measured | null {
  const el = document.querySelector<HTMLElement>('.tool-window-root .modal-backdrop > .modal');
  if (!el) return null;
  const cls = heightOnly ? ['tool-measuring-h'] : free ? ['tool-measuring', 'tool-measuring-free'] : ['tool-measuring'];
  // Letting the box grow resets scroll positions: put them back after.
  const scrollers = [el, ...el.querySelectorAll<HTMLElement>('.tool-body')];
  const tops = scrollers.map(s => s.scrollTop);
  document.documentElement.classList.add(...cls);
  const r = el.getBoundingClientRect();
  document.documentElement.classList.remove(...cls);
  scrollers.forEach((s, i) => { s.scrollTop = tops[i]; });
  return {
    w: Math.ceil(r.width),
    h: Math.ceil(r.height),
    large: el.matches(LARGE),
    title: el.getAttribute('aria-label') || 'Files',
  };
}

const INTERACTIVE = 'button, input, select, textarea, a, label, [role="tab"], [role="button"], [contenteditable="true"]';

export function ToolWindow() {
  const modal = useAppStore(s => s.toolModal);
  const closeToolModal = useAppStore(s => s.closeToolModal);
  const opening = useOpening(s => s.n);
  const rootRef = useRef<HTMLDivElement>(null);
  /** Size bookkeeping for the shown dialog. */
  const fit = useRef({ large: false, userSized: false, movedAt: 0, h: 0 });

  // Once the new dialog is on the page, fit the window to it and show it. A
  // timer, not requestAnimationFrame: a hidden window gets no frames.
  useEffect(() => {
    if (!opening) return;
    const t = setTimeout(() => {
      const m = measure(false);
      if (!m) return;
      fit.current = { large: m.large, userSized: false, movedAt: performance.now(), h: m.h };
      // Measured in CSS pixels; the window is sized in points (the page is
      // zoomed by the interface size).
      const z = uiZoom();
      void invoke('tool_window_reveal', { title: m.title, w: Math.ceil(m.w * z), h: Math.ceil(m.h * z), large: m.large }).catch(() => {});
    }, 30);
    return () => clearTimeout(t);
  }, [opening]);

  // A fitted dialog's window follows its content as it grows or shrinks,
  // until the user sizes the window themselves.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let t = 0;
    /** The interface size changed: the dialog's width in points did too. */
    let rezoomed = false;
    const refit = () => {
      const f = fit.current;
      const widen = rezoomed;
      rezoomed = false;
      if (!showing || f.large || f.userSized) return;
      const m = measure(!widen, widen);
      if (!m) return;
      const newWidth = widen && Math.abs(m.w - window.innerWidth) >= 4;
      if (!newWidth && Math.abs(m.h - window.innerHeight) < 4) return;
      f.movedAt = performance.now();
      f.h = m.h;
      const z = uiZoom();
      void invoke('tool_window_fit', { h: Math.ceil(m.h * z), w: newWidth ? Math.ceil(m.w * z) : null }).catch(() => {});
    };
    const later = () => { clearTimeout(t); t = window.setTimeout(refit, 80); };
    const mo = new MutationObserver(later);
    mo.observe(root, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'open', 'hidden'] });
    root.addEventListener('load', later, true);
    // A new interface size changes the dialog's size in points. The page's
    // resize that follows is the zoom's, not the user's.
    const unzoom = usePrefs.subscribe((p, prev) => {
      if (p.uiScale === prev.uiScale) return;
      rezoomed = true;
      fit.current.movedAt = performance.now();
      later();
    });
    // A resize this page didn't ask for is the user's: leave the size to them.
    const onResize = () => {
      if (showing && performance.now() - fit.current.movedAt > 400) fit.current.userSized = true;
    };
    window.addEventListener('resize', onResize);
    return () => {
      clearTimeout(t);
      mo.disconnect();
      unzoom();
      root.removeEventListener('load', later, true);
      window.removeEventListener('resize', onResize);
    };
  }, []);

  // The dialog's header (and the image editor's tool bar) moves the window.
  const onMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const t = e.target as HTMLElement;
    if (!t.closest('.tool-head, .img-editor-bar') || t.closest(INTERACTIVE)) return;
    void getCurrentWebviewWindow().startDragging().catch(() => {});
  };

  return (
    <div ref={rootRef} className="tool-window-root" onMouseDown={onMouseDown}>
      {modal && <ToolModalView key={opening} modal={modal} onClose={closeToolModal} />}
      <ToastContainer />
    </div>
  );
}
