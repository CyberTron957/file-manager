import React from 'react';
import { useAppStore } from '../store';

interface SidebarProps {
  sidebarWidth: number;
}

const locationIcons: Record<string, React.ReactElement> = {
  home: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
      <path d="M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z"/>
    </svg>
  ),
  desktop: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
      <path d="M21 2H3c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h7l-2 3v1h8v-1l-2-3h7c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm0 12H3V4h18v10z"/>
    </svg>
  ),
  documents: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
      <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6zM6 20V4h7v5h5v11H6z"/>
    </svg>
  ),
  downloads: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
      <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/>
    </svg>
  ),
  pictures: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
      <path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/>
    </svg>
  ),
  music: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
      <path d="M12 3v10.55A4 4 0 1014 17V7h4V3h-6z"/>
    </svg>
  ),
  movies: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
      <path d="M18 4l2 4h-3l-2-4h-2l2 4h-3l-2-4H8l2 4H7L5 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V4h-4z"/>
    </svg>
  ),
  drive: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
      <path d="M2.5 19.5l1.5-4.5h16l1.5 4.5H2.5zM17 9l-5-7-5 7h3v5h4V9h3z"/>
    </svg>
  ),
};

const iconColors: Record<string, string> = {
  home:      '#A49AFB',
  desktop:   '#60A5FA',
  documents: '#34D399',
  downloads: '#F6AD55',
  pictures:  '#F9A8D4',
  music:     '#C084FC',
  movies:    '#FB923C',
  drive:     '#94A3B8',
};

export function Sidebar({ sidebarWidth }: SidebarProps) {
  const quickLocations = useAppStore(s => s.quickLocations);
  const volumes = useAppStore(s => s.volumes);
  const customLocations = useAppStore(s => s.customLocations);
  const currentPath = useAppStore(s => s.currentPath);
  const navigate = useAppStore(s => s.navigate);
  const unpinFromSidebar = useAppStore(s => s.unpinFromSidebar);

  // Path of the sidebar row a drag is hovering, or 'pin' for the empty area.
  const [dropTarget, setDropTarget] = React.useState<string | null>(null);

  const pathsFromDrag = (e: React.DragEvent): string[] => {
    const data = e.dataTransfer.getData('text/plain');
    return data ? data.split('\n').filter(Boolean) : [];
  };

  // ── Dropping on a location moves the files into it ──────
  const handleItemDragOver = (e: React.DragEvent, loc: { path: string }) => {
    if (!e.dataTransfer.types.includes('text/plain')) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = e.altKey ? 'copy' : 'move';
    setDropTarget(loc.path);
  };

  const handleItemDrop = (e: React.DragEvent, loc: { path: string }) => {
    e.preventDefault();
    e.stopPropagation();
    setDropTarget(null);
    const paths = pathsFromDrag(e);
    if (!paths.length) return;
    useAppStore.getState().transfer(paths, loc.path, e.altKey);
  };

  // ── Dropping on empty sidebar space pins folders ────────
  const handleDragOver = (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('text/plain')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'link';
    setDropTarget('pin');
  };

  const handleDragLeave = (e: React.DragEvent) => {
    const related = e.relatedTarget as Node | null;
    if (related && e.currentTarget.contains(related)) return;
    setDropTarget(null);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDropTarget(null);
    const paths = pathsFromDrag(e);
    if (!paths.length) return;

    const store = useAppStore.getState();
    // Only folders make sense as sidebar shortcuts.
    const folders = paths.filter(p => store.entries.find(en => en.path === p)?.is_dir);
    if (!folders.length) {
      store.addToast('Only folders can be pinned to the sidebar', 'error');
      return;
    }
    for (const path of folders) {
      store.pinToSidebar(path, path.split('/').pop() || path);
    }
  };

  const renderItem = (loc: { name: string, path: string, icon: string }, isCustom = false) => (
    <div
      key={loc.path}
      className={[
        'sidebar-item',
        currentPath === loc.path && 'active',
        dropTarget === loc.path && 'drop-target',
      ].filter(Boolean).join(' ')}
      onClick={() => navigate(loc.path)}
      onDragOver={e => handleItemDragOver(e, loc)}
      onDrop={e => handleItemDrop(e, loc)}
      title={loc.path}
    >
      <span
        className="sidebar-icon"
        style={{ color: iconColors[loc.icon] || 'var(--text-muted)' }}
      >
        {locationIcons[loc.icon] || locationIcons.drive}
      </span>
      <span className="sidebar-name">{loc.name}</span>
      {isCustom && (
        <span
          className="sidebar-unpin"
          onClick={(e) => { e.stopPropagation(); unpinFromSidebar(loc.path); }}
          title="Remove from Sidebar"
        >
          ×
        </span>
      )}
    </div>
  );

  return (
    <aside
      className={`sidebar ${dropTarget === 'pin' ? 'drag-over' : ''}`}
      style={{ width: sidebarWidth }}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="sidebar-section">
        <div className="sidebar-label">Quick Access</div>
        {quickLocations.map(loc => renderItem(loc))}
      </div>

      {customLocations.length > 0 && (
        <div className="sidebar-section">
          <div className="sidebar-label">Pinned</div>
          {customLocations.map(loc => renderItem(loc, true))}
        </div>
      )}

      {volumes.length > 0 && (
        <div className="sidebar-section">
          <div className="sidebar-label">Drives</div>
          {volumes.map(loc => renderItem(loc))}
        </div>
      )}
    </aside>
  );
}
