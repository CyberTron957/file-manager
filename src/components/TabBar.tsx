import { useEffect, useRef } from 'react';
import { useAppStore } from '../store';
import { displayName } from '../remote';

/**
 * Explorer-style tab strip. Each tab owns its path + history; the fs slice's
 * live navigation state always belongs to whichever tab is active.
 */
export function TabBar() {
  const tabs = useAppStore(s => s.tabs);
  const remotes = useAppStore(s => s.remotes);
  const activeTabId = useAppStore(s => s.activeTabId);
  const activateTab = useAppStore(s => s.activateTab);
  const closeTab = useAppStore(s => s.closeTab);
  const newTab = useAppStore(s => s.newTab);
  const barRef = useRef<HTMLDivElement>(null);

  // When the strip has to scroll, keep the active tab in view (a new tab
  // opens at the end, past the edge of a narrow window).
  useEffect(() => {
    const bar = barRef.current;
    const el = bar?.querySelector<HTMLElement>('.tab-item.active');
    if (!bar || !el) return;
    const b = bar.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (r.left < b.left) bar.scrollLeft -= b.left - r.left + 12;
    else if (r.right > b.right) bar.scrollLeft += r.right - b.right + 12;
  }, [activeTabId, tabs.length]);

  // Like Finder, the strip only appears once there's a second tab (⌘T) —
  // a lone tab just repeats the window title and costs a row.
  if (tabs.length < 2) return null;

  const labelFor = (path: string) => {
    if (path === '/' || !path) return '/';
    return displayName(path, remotes);
  };

  // Tabs are one Tab stop; ←/→ (and Home/End) switch between them, Delete
  // closes the focused one — the ARIA tablist pattern.
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const i = tabs.findIndex(t => t.id === activeTabId);
    let next = -1;
    if (e.key === 'ArrowRight') next = (i + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') next = (i - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      void closeTab(activeTabId);
      return;
    }
    if (next < 0) return;
    e.preventDefault();
    e.stopPropagation();
    const list = e.currentTarget;
    void activateTab(tabs[next].id).then(() => {
      list.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    });
  };

  return (
    <div
      ref={barRef}
      className="tab-bar"
      // Double-click empty strip space opens a new tab, like Explorer.
      onDoubleClick={e => {
        if ((e.target as HTMLElement).closest('.tab-item, .tab-new')) return;
        void newTab();
      }}
    >
      <div className="tab-list" role="tablist" aria-label="Tabs" onKeyDown={onKeyDown}>
      {tabs.map((t, i) => (
        <div
          key={t.id}
          className={`tab-item${t.id === activeTabId ? ' active' : ''}`}
          role="tab"
          aria-selected={t.id === activeTabId}
          aria-label={labelFor(t.path)}
          tabIndex={t.id === activeTabId ? 0 : -1}
          title={`${t.path}${i < 9 ? `\n⌘⇧] / ⌘⇧[ to switch` : ''}`}
          onClick={() => void activateTab(t.id)}
          onAuxClick={e => {
            // Middle-click closes.
            if (e.button === 1) { e.preventDefault(); void closeTab(t.id); }
          }}
        >
          <span className="tab-icon" aria-hidden="true">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor">
              <path d="M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2z" />
            </svg>
          </span>
          <span className="tab-label">{labelFor(t.path)}</span>
          <button
            className="tab-close"
            title="Close tab (⌘W)"
            aria-label={`Close ${labelFor(t.path)} tab`}
            tabIndex={-1}
            onClick={e => { e.stopPropagation(); void closeTab(t.id); }}
          >
            <svg width="9" height="9" viewBox="0 0 24 24" fill="currentColor">
              <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" />
            </svg>
          </button>
        </div>
      ))}
      </div>
      <button className="tab-new" title="New tab (⌘T)" aria-label="New tab" onClick={() => void newTab()}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
          <path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z" />
        </svg>
      </button>
    </div>
  );
}
