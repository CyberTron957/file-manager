import { useAppStore } from '../store';

/**
 * Explorer-style tab strip. Each tab owns its path + history; the fs slice's
 * live navigation state always belongs to whichever tab is active.
 */
export function TabBar() {
  const tabs = useAppStore(s => s.tabs);
  const activeTabId = useAppStore(s => s.activeTabId);
  const activateTab = useAppStore(s => s.activateTab);
  const closeTab = useAppStore(s => s.closeTab);
  const newTab = useAppStore(s => s.newTab);

  if (!tabs.length) return null;

  const labelFor = (path: string) => {
    if (path === '/' || !path) return '/';
    const parts = path.split('/').filter(Boolean);
    return parts[parts.length - 1] ?? path;
  };

  return (
    <div
      className="tab-bar"
      // Double-click empty strip space opens a new tab, like Explorer.
      onDoubleClick={e => {
        if ((e.target as HTMLElement).closest('.tab-item, .tab-new')) return;
        void newTab();
      }}
    >
      {tabs.map((t, i) => (
        <div
          key={t.id}
          className={`tab-item${t.id === activeTabId ? ' active' : ''}`}
          title={`${t.path}\n⌃${i + 1 < 10 ? `⇥` : ''}`}
          onClick={() => void activateTab(t.id)}
          onAuxClick={e => {
            // Middle-click closes.
            if (e.button === 1) { e.preventDefault(); void closeTab(t.id); }
          }}
        >
          <span className="tab-icon">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor">
              <path d="M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2z" />
            </svg>
          </span>
          <span className="tab-label">{labelFor(t.path)}</span>
          <button
            className="tab-close"
            title="Close tab (⌘W)"
            onClick={e => { e.stopPropagation(); void closeTab(t.id); }}
          >
            <svg width="9" height="9" viewBox="0 0 24 24" fill="currentColor">
              <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" />
            </svg>
          </button>
        </div>
      ))}
      <button className="tab-new" title="New tab (⌘T)" onClick={() => void newTab()}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
          <path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z" />
        </svg>
      </button>
    </div>
  );
}
