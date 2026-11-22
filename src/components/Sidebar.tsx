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
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd">
      <path d="M5 6h14a3 3 0 013 3v6a3 3 0 01-3 3H5a3 3 0 01-3-3V9a3 3 0 013-3zm12 4.5a1.5 1.5 0 100 3 1.5 1.5 0 000-3z"/>
    </svg>
  ),
  folder: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
      <path d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/>
    </svg>
  ),
};

/**
 * Each place keeps its own colour — Tahoe's monochrome sidebar was one of
 * its most-criticised changes, and colour is how the eye finds Downloads
 * without reading. Pins use the accent; volumes stay neutral.
 */
const iconColors: Record<string, string> = {
  home:      'var(--accent)',
  desktop:   '#30B0C7',
  documents: '#5E5CE6',
  downloads: '#34C759',
  pictures:  '#FF5E8A',
  music:     '#FF453A',
  movies:    '#FF9F0A',
  folder:    'var(--accent)',
  drive:     'var(--text-muted)',
};

export function Sidebar({ sidebarWidth }: SidebarProps) {
  const quickLocations = useAppStore(s => s.quickLocations);
  const volumes = useAppStore(s => s.volumes);
  const customLocations = useAppStore(s => s.customLocations);
  const currentPath = useAppStore(s => s.currentPath);
  const navigate = useAppStore(s => s.navigate);
  const unpinFromSidebar = useAppStore(s => s.unpinFromSidebar);
  // Drops are resolved by FileList's native drag handler; data-drop-path
  // marks each item as a drop zone and this only drives the highlight.
  const dropTarget = useAppStore(s => s.dropTarget);
  // Finder's split: user folders under Favorites, the boot volume and any
  // mounted drives under Locations. Pins get their own section.
  const favorites = quickLocations.filter(l => l.icon !== 'drive');
  const locations = [...quickLocations.filter(l => l.icon === 'drive'), ...volumes];

  // One Tab stop for the whole sidebar (the current location, else the first
  // item); arrows move between items, like Finder's sidebar.
  const all = [...favorites, ...customLocations, ...locations];
  const tabStop = all.some(l => l.path === currentPath) ? currentPath : all[0]?.path;

  const onKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    const target = e.target as HTMLElement;
    if (!target.classList.contains('sidebar-link')) return;
    const links = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('.sidebar-link')];
    const i = links.indexOf(target as HTMLButtonElement);
    let next = -1;
    if (e.key === 'ArrowDown') next = Math.min(links.length - 1, i + 1);
    else if (e.key === 'ArrowUp') next = Math.max(0, i - 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = links.length - 1;
    else if (e.metaKey && e.key === 'Backspace' && target.dataset.pinned) {
      // ⌘⌫ removes a pin, the keyboard twin of the hover ×.
      e.preventDefault();
      e.stopPropagation();
      links[i + 1]?.focus() ?? links[i - 1]?.focus();
      unpinFromSidebar(target.dataset.path!);
      return;
    }
    if (next < 0) return;
    e.preventDefault();
    e.stopPropagation();
    links[next]?.focus();
  };

  const renderItem = (loc: { name: string, path: string, icon: string }, isCustom = false) => (
    <div
      key={loc.path}
      className={[
        'sidebar-item',
        currentPath === loc.path && 'active',
        dropTarget?.kind === 'dir' && dropTarget.path === loc.path && 'drop-target',
      ].filter(Boolean).join(' ')}
      data-drop-path={loc.path}
      onClick={() => navigate(loc.path)}
      title={loc.path}
    >
      <button
        type="button"
        className="sidebar-link"
        tabIndex={loc.path === tabStop ? 0 : -1}
        aria-current={currentPath === loc.path ? 'page' : undefined}
        data-path={isCustom ? loc.path : undefined}
        data-pinned={isCustom || undefined}
      >
        <span
          className="sidebar-icon"
          aria-hidden="true"
          style={{ color: iconColors[loc.icon] || 'var(--text-muted)' }}
        >
          {locationIcons[loc.icon] || locationIcons.folder}
        </span>
        <span className="sidebar-name">{loc.name}</span>
      </button>
      {isCustom && (
        <button
          type="button"
          className="sidebar-unpin"
          tabIndex={-1}
          onClick={(e) => { e.stopPropagation(); unpinFromSidebar(loc.path); }}
          title="Remove from Sidebar (⌘⌫)"
          aria-label={`Remove ${loc.name} from Sidebar`}
        >
          ×
        </button>
      )}
    </div>
  );

  const section = (id: string, label: string, items: React.ReactNode) => (
    <div className="sidebar-section" role="group" aria-labelledby={id}>
      <div className="sidebar-label" id={id}>{label}</div>
      {items}
    </div>
  );

  return (
    <nav
      className={`sidebar ${dropTarget?.kind === 'pin' ? 'drag-over' : ''}`}
      style={{ width: sidebarWidth }}
      aria-label="Sidebar"
      onKeyDown={onKeyDown}
    >
      {section('sb-favorites', 'Favorites', favorites.map(loc => renderItem(loc)))}
      {customLocations.length > 0 &&
        section('sb-pinned', 'Pinned', customLocations.map(loc => renderItem(loc, true)))}
      {locations.length > 0 &&
        section('sb-locations', 'Locations', locations.map(loc => renderItem(loc)))}
    </nav>
  );
}
