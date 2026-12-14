import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { emitTo } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { useAppStore } from '../store';
import { previewTarget } from '../store/selectors';
import { IN_TAURI } from '../glass';
import type { FileEntry } from '../types';
import { PreviewPane } from './PreviewPane';

/** The smallest sliver of the window that must stay on screen while dragging. */
const DRAG_MARGIN = 60;
/** Gap kept between the panel and the window edges when it has to shrink. */
const EDGE_GAP = 12;

/** Track the window size so the panel re-fits when the window is resized. */
function useViewport() {
  const [vp, setVp] = useState({ w: window.innerWidth, h: window.innerHeight });
  useEffect(() => {
    const onResize = () => setVp({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return vp;
}

/** Keys that step through files — the panel forwards them to the list. */
const NAV_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);

const fileList = () => document.querySelector<HTMLElement>('.file-list');

/** Where typing belongs to the control, not to file navigation. */
function isTextEntry(el: Element | null): boolean {
  return Boolean(el?.closest('input, textarea, select, [contenteditable="true"]'));
}

/** What the file window sends its Quick Look window for each file shown. */
export interface QuickLookShow {
  entry: FileEntry | null;
  showHidden: boolean;
  /** The folder's recursive size, when the file window has measured it. */
  folderSize: number | null;
  /**
   * Which opening this belongs to. A new number means Quick Look was just
   * opened: the window starts the preview fresh and fades itself in once
   * it's drawn (it stays hidden between opens, so it never flashes the last
   * file or an empty frame).
   */
  open: number;
}

/** A key pressed in the Quick Look window that belongs to the file list. */
export interface QuickLookKey {
  key: string;
  code: string;
  shiftKey: boolean;
}

export const quicklookLabel = (parent: string) => `ql-${parent}`;

/**
 * Makes this file window's Quick Look window ahead of time, hidden, so the
 * first Space opens as quickly as every later one (the window's page is
 * already loaded). Skipped for a window nobody can see.
 */
export function prewarmQuickLook() {
  if (!IN_TAURI || document.visibilityState !== 'visible') return;
  let label = 'main';
  try { label = getCurrentWebviewWindow().label; } catch { /* not in the app shell */ }
  void invoke('quicklook_open', { parent: label }).catch(() => {});
}

/** Re-dispatches a navigation key on the file list, as if typed there. */
function forwardToList(k: QuickLookKey) {
  const list = fileList();
  if (!list) return;
  list.focus({ preventScroll: true });
  list.dispatchEvent(new KeyboardEvent('keydown', {
    key: k.key, code: k.code, shiftKey: k.shiftKey, bubbles: true, cancelable: true,
  }));
}

/**
 * Quick Look. In the app it is a window of its own, so it can be dragged
 * or sized past the edges of the file window; under the browser dev shim,
 * where there are no native windows, it floats inside the page.
 */
export function QuickLook() {
  return IN_TAURI ? <QuickLookWindowLink /> : <QuickLookPanel />;
}

/**
 * A close that hasn't run yet, and the number of the current opening. React
 * may unmount and remount the link in the same tick (Strict Mode does it on
 * purpose); deferring the close by a tick lets the remount cancel it, so the
 * window doesn't fade out and straight back in.
 */
let pendingClose: ReturnType<typeof setTimeout> | undefined;
/**
 * Starts from the clock, not 0: the Quick Look window outlives a reload of
 * this page, and a count restarting at 1 could match the opening it last
 * showed, so it would never fade in for the first Space after the reload.
 */
let openSeq = Date.now();

/**
 * The file window's half of the Quick Look window: opens it on mount,
 * closes it on unmount, and sends it each file the selection lands on.
 * Renders nothing — the preview lives in the other window
 * (QuickLookWindow.tsx).
 */
function QuickLookWindowLink() {
  const target = useAppStore(previewTarget);
  const showHidden = useAppStore(s => s.showHidden);
  const folderSize = useAppStore(s => (target ? s.folderSizes[target.path] ?? null : null));
  const open = useRef(0);
  const latest = useRef<QuickLookShow>({ entry: target, showHidden, folderSize, open: open.current });
  latest.current = { entry: target, showHidden, folderSize, open: open.current };

  const me = useRef<string>('');
  if (!me.current) {
    try { me.current = getCurrentWebviewWindow().label; } catch { me.current = 'main'; }
  }
  const ql = quicklookLabel(me.current);

  useEffect(() => {
    const reopened = pendingClose !== undefined;
    clearTimeout(pendingClose);
    pendingClose = undefined;
    // A Strict Mode remount is the same opening, not a new one.
    if (!reopened || !open.current) open.current = ++openSeq;
    latest.current = { ...latest.current, open: open.current };
    const win = getCurrentWebviewWindow();
    const send = () => { void emitTo(ql, 'ql:show', latest.current).catch(() => {}); };
    const closed = () => useAppStore.getState().setPreviewOpen(false);
    const unlisten = [
      win.listen('ql:ready', send),
      win.listen('ql:close', closed),
      win.listen('ql:closed', closed),
      win.listen<QuickLookKey>('ql:key', e => forwardToList(e.payload)),
    ];
    // Rust makes the window the first time (hidden, large, centred on this
    // window's screen) or re-centres the kept one; either way it reveals
    // itself once this file is drawn. The size it remembers on its own.
    invoke('quicklook_open', { parent: me.current }).then(send, closed);
    return () => {
      for (const p of unlisten) void p.then(f => f());
      pendingClose = setTimeout(() => {
        pendingClose = undefined;
        void invoke('quicklook_close', { parent: me.current }).catch(() => {});
      }, 0);
    };
  }, [ql]);

  useEffect(() => {
    void emitTo(ql, 'ql:show', latest.current).catch(() => {});
  }, [ql, target, showHidden, folderSize]);

  return null;
}

/**
 * The Quick Look–style floating preview window. Space opens and closes it;
 * while it's open the file list keeps focus, so arrows keep moving the
 * selection and the preview follows — mirroring Finder.
 *
 * The header drags the window (clamped so it can never be lost off-screen) and
 * the corner grip resizes it; size persists, position resets to centered on
 * each open.
 */
function QuickLookPanel() {
  const previewWidth = useAppStore(s => s.previewWidth);
  const previewHeight = useAppStore(s => s.previewHeight);
  const setPreviewWidth = useAppStore(s => s.setPreviewWidth);
  const setPreviewHeight = useAppStore(s => s.setPreviewHeight);
  const commitPreviewWidth = useAppStore(s => s.commitPreviewWidth);
  const commitPreviewHeight = useAppStore(s => s.commitPreviewHeight);

  const panelRef = useRef<HTMLDivElement>(null);
  // null = centered. Position lives in local state, not settings.
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);

  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const resize = useRef<{ x: number; y: number; w: number; h: number; left: number; top: number } | null>(null);

  // The stored size is the user's *preferred* size; what's shown is clamped
  // to the window so header, close button and grip stay reachable in a small
  // window, and it grows back once the window is large enough again.
  const vp = useViewport();
  const width = Math.min(previewWidth, vp.w - 2 * EDGE_GAP);
  const height = Math.min(previewHeight, vp.h - 2 * EDGE_GAP);

  const clampPos = useCallback((x: number, y: number, w: number) => ({
    x: Math.min(Math.max(x, DRAG_MARGIN - w), window.innerWidth - DRAG_MARGIN),
    y: Math.min(Math.max(y, 0), window.innerHeight - DRAG_MARGIN),
  }), []);
  // Re-clamp a dragged position whenever the window or panel size changes,
  // so shrinking the window can't strand the header off-screen.
  const shown = pos && clampPos(pos.x, Math.min(pos.y, vp.h - height), width);

  /** Header press starts a window drag. Buttons and interactive controls don't. */
  // ── Keyboard: the file list keeps it, as in Finder ──────────
  useLayoutEffect(() => {
    const panel = panelRef.current;
    // Opened from the toolbar button: hand the keys to the list, so the
    // arrows step through files straight away.
    const opener = document.activeElement;
    if (!opener || opener === document.body || opener.closest('.toolbar')) {
      fileList()?.focus({ preventScroll: true });
    }
    return () => {
      // Closing (× button, Space, Escape) must not strand focus on <body>
      // or on a button that's about to disappear — the arrows would stop
      // working until the next click.
      const a = document.activeElement;
      if (!a || a === document.body || panel?.contains(a)) {
        fileList()?.focus({ preventScroll: true });
      }
    };
  }, []);

  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;

    // Arrows pressed while something in the panel has focus (a header button,
    // a video, the read-only source view) still step through files.
    const onKeyDown = (e: KeyboardEvent) => {
      if (!NAV_KEYS.has(e.key) || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement;
      const list = fileList();
      if (!list || list.contains(t)) return;
      if (t !== document.body && !panel.contains(t)) return;
      if (isTextEntry(t)) return;
      e.preventDefault();
      e.stopPropagation();
      list.focus({ preventScroll: true });
      list.dispatchEvent(new KeyboardEvent('keydown', {
        key: e.key, code: e.code, shiftKey: e.shiftKey, bubbles: true, cancelable: true,
      }));
    };

    // A PDF or slide preview is a separate document: once clicked it would
    // swallow every key. Scrolling and zooming work without focus, so hand
    // the keyboard straight back to the list.
    const reclaim = () => setTimeout(() => {
      const a = document.activeElement;
      if (a && panel.contains(a) && (a.tagName === 'IFRAME' || a.tagName === 'EMBED' || a.tagName === 'OBJECT')) {
        fileList()?.focus({ preventScroll: true });
      }
    }, 0);
    const onPointerDown = (e: PointerEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'EMBED' || tag === 'OBJECT') reclaim();
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', reclaim);
    panel.addEventListener('focusin', reclaim);
    panel.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', reclaim);
      panel.removeEventListener('focusin', reclaim);
      panel.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, []);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement;
    if (!t.closest('.preview-header')) return;
    if (t.closest('button, input, a, [contenteditable]')) return;

    const panel = panelRef.current!;
    const rect = panel.getBoundingClientRect();
    // Resolve "centered" into real coordinates the first time a drag starts.
    if (pos === null) setPos({ x: rect.left, y: rect.top });
    drag.current = { x: e.clientX, y: e.clientY, left: rect.left, top: rect.top };
    panel.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (drag.current) {
      const d = drag.current;
      const rect = panelRef.current!.getBoundingClientRect();
      setPos(clampPos(
        d.left + e.clientX - d.x,
        d.top + e.clientY - d.y,
        rect.width,
      ));
    } else if (resize.current) {
      const r = resize.current;
      // Never grow past the window edge — the grip would leave the cursor.
      setPreviewWidth(Math.min(r.w + e.clientX - r.x, window.innerWidth - EDGE_GAP - r.left));
      setPreviewHeight(Math.min(r.h + e.clientY - r.y, window.innerHeight - EDGE_GAP - r.top));
    }
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (resize.current) {
      resize.current = null;
      commitPreviewWidth();
      commitPreviewHeight();
    }
    drag.current = null;
    if (panelRef.current?.hasPointerCapture(e.pointerId)) {
      panelRef.current.releasePointerCapture(e.pointerId);
    }
  };

  const onResizeDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    const rect = panelRef.current!.getBoundingClientRect();
    // Pin the panel where it is, so growing it doesn't re-center it.
    if (pos === null) setPos({ x: rect.left, y: rect.top });
    resize.current = {
      x: e.clientX, y: e.clientY,
      w: panelRef.current!.offsetWidth,
      h: panelRef.current!.offsetHeight,
      left: rect.left, top: rect.top,
    };
    // Route the move/up events through the panel's capture handlers.
    panelRef.current!.setPointerCapture(e.pointerId);
  };

  return (
    <div className="quicklook-layer">
      <div
        ref={panelRef}
        className="quicklook-panel"
        role="dialog"
        aria-label="Quick Look"
        style={{
          width,
          height,
          ...(shown
            ? { left: shown.x, top: shown.y }
            : { left: '50%', top: '50%', transform: 'translate(-50%, -50%)' }),
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        /*
         * A press on the panel's own chrome (header background) must not move
         * focus out of the file list — arrows would stop stepping through
         * files. Buttons and the preview body focus normally.
         */
        onMouseDown={(e) => {
          const t = e.target as HTMLElement;
          if (t.closest('.preview-header') && !t.closest('button, input, a')) {
            e.preventDefault();
          }
        }}
      >
        <PreviewPane />
        <div
          className="quicklook-resize"
          onPointerDown={onResizeDown}
          title="Drag to resize"
        />
      </div>
    </div>
  );
}
