import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { emitTo } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { useAppStore } from './store';
import { PreviewPane } from './components/PreviewPane';
import type { QuickLookKey, QuickLookShow } from './components/QuickLook';

/** Keys that step through files — they go back to the file window's list. */
const NAV_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);

/** Where typing belongs to the control, not to file navigation. */
function isTextEntry(el: EventTarget | null): boolean {
  return el instanceof Element &&
    Boolean(el.closest('input, textarea, select, [contenteditable="true"]'));
}

/**
 * The Quick Look window (`ql-<parent>`, opened by the file window's
 * QuickLook component). It has its own copy of the store, which only ever
 * holds the one file the parent sent, so the regular PreviewPane renders it
 * unchanged — editing and saving included.
 *
 * Space, Escape and the × close it; arrows go back to the parent's file
 * list, so stepping through files works whichever window has the keyboard.
 */
export function QuickLookWindow({ parent }: { parent: string }) {
  // Each opening starts the preview fresh (zoom, scroll, Source/Website).
  const [opening, setOpening] = useState(0);
  const shown = useRef(0);
  const revealFor = useRef(0);

  useEffect(() => {
    document.documentElement.classList.add('ql-window');
    const win = getCurrentWebviewWindow();
    const tell = (event: string, payload?: unknown) => {
      void emitTo(parent, event, payload).catch(() => {});
    };

    if (import.meta.env.DEV) (window as unknown as { __appStore: typeof useAppStore }).__appStore = useAppStore;

    const unShow = win.listen<QuickLookShow>('ql:show', e => {
      const { entry, showHidden, folderSize, open } = e.payload;
      useAppStore.setState({
        entries: entry ? [entry] : [],
        selected: new Set(entry ? [entry.path] : []),
        cursorPath: entry?.path ?? null,
        showHidden,
        folderSizes: entry && folderSize != null ? { [entry.path]: folderSize } : {},
      });
      void win.setTitle(entry ? entry.name : 'Quick Look').catch(() => {});
      if (open && open !== shown.current) {
        shown.current = open;
        revealFor.current = open;
        setOpening(open);
      }
    });
    // Hidden again (closed): drop the file so a video stops and nothing
    // stale is left to flash up on the next open.
    const unHidden = win.listen('ql:hidden', () => {
      shown.current = 0;
      useAppStore.setState({ entries: [], selected: new Set(), cursorPath: null, editing: false });
    });
    // Ask for the current file once the listener is in place.
    void unShow.then(() => tell('ql:ready'));

    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isTextEntry(e.target)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === ' ' || e.key === 'Escape') {
        e.preventDefault();
        tell('ql:close');
      } else if (NAV_KEYS.has(e.key)) {
        e.preventDefault();
        const k: QuickLookKey = { key: e.key, code: e.code, shiftKey: e.shiftKey };
        tell('ql:key', k);
      }
    };
    window.addEventListener('keydown', onKey);

    return () => {
      window.removeEventListener('keydown', onKey);
      void unShow.then(f => f());
      void unHidden.then(f => f());
    };
  }, [parent]);

  // Once the new opening's file is on the page, fade the window in. A timer
  // rather than requestAnimationFrame: a hidden window gets no frames.
  useEffect(() => {
    if (!opening || revealFor.current !== opening) return;
    revealFor.current = 0;
    const t = setTimeout(() => { void invoke('quicklook_reveal').catch(() => {}); }, 40);
    return () => clearTimeout(t);
  }, [opening]);

  return (
    <div className="ql-window-root">
      <PreviewPane
        key={opening}
        standalone
        onClose={() => { void emitTo(parent, 'ql:close').catch(() => {}); }}
        onHeaderDrag={() => { void getCurrentWebviewWindow().startDragging().catch(() => {}); }}
      />
    </div>
  );
}
