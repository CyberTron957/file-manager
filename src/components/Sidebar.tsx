import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useAppStore } from '../store';
import { KIND_LABELS, MOUNTED_KINDS, REMOTE_ROOT, type RemoteConnection } from '../remote';
import '../styles/remote.css';
import { useMenuKeyboard } from '../hooks/useMenuKeyboard';
import { copyPaths } from './tools/FileTools';
import { setPrefs, usePrefs } from '../prefs';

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
  cloud: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
      <path d="M19.35 10.04A7.49 7.49 0 0012 4C9.11 4 6.6 5.64 5.35 8.04A5.994 5.994 0 000 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96z"/>
    </svg>
  ),
  icloud: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
      <path d="M19.35 10.04A7.49 7.49 0 0012 4C9.11 4 6.6 5.64 5.35 8.04A5.994 5.994 0 000 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96z"/>
    </svg>
  ),
  server: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd">
      <path d="M5 3h14a2 2 0 012 2v4a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2zm0 10h14a2 2 0 012 2v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4a2 2 0 012-2zm2-6.5a1 1 0 100 2 1 1 0 000-2zm0 10a1 1 0 100 2 1 1 0 000-2z"/>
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
  icloud:    '#3D9DF3',
  cloud:     '#5AC8FA',
  server:    'var(--text-muted)',
};

type Place = { name: string; path: string; icon: string };
type PlaceKind = 'favorite' | 'pinned' | 'volume';

interface MenuAt { x: number; y: number; place: Place; kind: PlaceKind; keyboard?: boolean }

const MenuIcon = ({ d }: { d: string }) => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d={d} /></svg>
);

/**
 * Right-click on a sidebar place: the things you'd do with that folder
 * without going there first. It acts on the place only — never on the
 * file list's selection, which may be somewhere else entirely.
 */
function SidebarMenu({ at, onClose }: { at: MenuAt; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useMenuKeyboard(ref, true, { focusFirst: at.keyboard, label: `${at.place.name} actions` });
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && (el.offsetWidth !== size.w || el.offsetHeight !== size.h)) setSize({ w: el.offsetWidth, h: el.offsetHeight });
  });
  useEffect(() => {
    const down = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) onClose(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('mousedown', down, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('blur', onClose);
    return () => {
      window.removeEventListener('mousedown', down, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('blur', onClose);
    };
  }, [onClose]);

  const st = useAppStore.getState();
  const { path, name } = at.place;
  const isRoot = path === '/';
  const run = (fn: () => unknown) => () => { onClose(); void fn(); };
  const item = (label: string, icon: string, fn: () => unknown, extra?: { danger?: boolean }) => (
    <div className={`ctx-item${extra?.danger ? ' danger' : ''}`} onClick={run(fn)}>
      <span className="ctx-item-icon"><MenuIcon d={icon} /></span>
      {label}
    </div>
  );

  const style: React.CSSProperties = {
    left: Math.max(8, Math.min(at.x, window.innerWidth - (size.w || 230) - 8)),
    top: Math.max(8, Math.min(at.y, window.innerHeight - (size.h || 300) - 8)),
  };
  // Portalled: the sidebar scrolls and blurs, and either would clip a fixed menu.
  return createPortal(
    <div ref={ref} className="context-menu" style={style} tabIndex={-1} onContextMenu={e => e.preventDefault()}>
      {item('Open', 'M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z', () => st.navigate(path))}
      {item('Open in New Tab', 'M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z', () => st.newTab(path))}
      {item('Open in New Window', 'M19 19H5V5h7V3H5a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7h-2v7zM14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7z',
        () => invoke('open_new_window', { path }))}
      <div className="ctx-separator" />
      {item('Open in Terminal', 'M4 17l6-6-6-6 1.4-1.4L12.8 11l-7.4 7.4zM12 19h8v-2h-8z', () => st.openInTerminal(path))}
      {item('Copy Path', 'M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z',
        () => copyPaths([path]))}
      {item('Get Info', 'M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-6h2v6zm0-8h-2V7h2v2z', () => st.openProperties(path))}
      {!isRoot && item('Show in Enclosing Folder', 'M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm-6 10l-4-4h3V9h2v3h3l-4 4z',
        () => st.revealPath(path))}
      <div className="ctx-separator" />
      {item('Find in Folder…', 'M15.5 14h-.79l-.28-.27A6.47 6.47 0 0016 9.5 6.5 6.5 0 109.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z',
        () => st.openToolModal({ kind: 'find', dir: path }))}
      {item('Space Usage…', 'M11 2v20c-5.07-.5-9-4.79-9-10s3.93-9.5 9-10zm2.03 0v8.99H22c-.47-4.74-4.24-8.52-8.97-8.99zm0 11.01V22c4.74-.47 8.5-4.25 8.97-8.99h-8.97z',
        () => st.openToolModal({ kind: 'spaceUsage', dir: path }))}
      {item('Large & Old Files…', 'M3 13h2v-2H3v2zm0 4h2v-2H3v2zm0-8h2V7H3v2zm4 4h14v-2H7v2zm0 4h14v-2H7v2zM7 7v2h14V7H7z',
        () => st.openToolModal({ kind: 'largeOld', dir: path }))}
      {(at.kind !== 'volume' || isRoot) && <div className="ctx-separator" />}
      {(at.kind !== 'volume' || isRoot) && item('Remove from Sidebar', 'M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z',
        () => {
          if (at.kind === 'pinned') return st.unpinFromSidebar(path);
          // A built-in place: hidden, not gone. Settings → Sidebar shows it again.
          const hidden = usePrefs.getState().sidebarHidden;
          setPrefs({ sidebarHidden: [...hidden.filter(h => h !== at.place.icon), at.place.icon] });
          st.addToast(`Removed “${name}” from the sidebar. Settings → Sidebar brings it back.`, 'info');
        })}
      {at.kind === 'volume' && !isRoot && <div className="ctx-separator" />}
      {at.kind === 'volume' && !isRoot && item(`Eject “${name}”`, 'M5 17h14v2H5zm7-12L5.33 15h13.34z', async () => {
        try {
          await invoke('eject_volume', { path });
          useAppStore.getState().addToast(`Ejected “${name}”`, 'success');
          void useAppStore.getState().loadQuickLocations();
        } catch (e) {
          useAppStore.getState().addToast(`Couldn't eject “${name}”: ${String(e)}`, 'error');
        }
      })}
    </div>,
    document.body,
  );
}

interface ServerMenuAt { x: number; y: number; server: RemoteConnection; keyboard?: boolean }

/** Right-click on a saved server: connect, edit its details, or forget it. */
function ServerMenu({ at, onClose }: { at: ServerMenuAt; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useMenuKeyboard(ref, true, { focusFirst: at.keyboard, label: `${at.server.name} actions` });
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && (el.offsetWidth !== size.w || el.offsetHeight !== size.h)) setSize({ w: el.offsetWidth, h: el.offsetHeight });
  });
  useEffect(() => {
    const down = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) onClose(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('mousedown', down, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('blur', onClose);
    return () => {
      window.removeEventListener('mousedown', down, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('blur', onClose);
    };
  }, [onClose]);
  const st = useAppStore.getState();
  const { id, name, kind } = at.server;
  const run = (fn: () => unknown) => () => { onClose(); void fn(); };
  const item = (label: string, icon: string, fn: () => unknown, danger?: boolean) => (
    <div className={`ctx-item${danger ? ' danger' : ''}`} onClick={run(fn)}>
      <span className="ctx-item-icon"><MenuIcon d={icon} /></span>
      {label}
    </div>
  );
  const style: React.CSSProperties = {
    left: Math.max(8, Math.min(at.x, window.innerWidth - (size.w || 220) - 8)),
    top: Math.max(8, Math.min(at.y, window.innerHeight - (size.h || 200) - 8)),
  };
  return createPortal(
    <div ref={ref} className="context-menu" style={style} tabIndex={-1} onContextMenu={e => e.preventDefault()}>
      {item('Connect', 'M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z', () => st.openRemote(id))}
      {item('Open in New Tab', 'M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z', () => st.openRemote(id, { newTab: true }))}
      <div className="ctx-separator" />
      {item('Edit…', 'M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 000-1.41l-2.34-2.34a1 1 0 00-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z',
        () => st.openToolModal({ kind: 'connectServer', edit: id }))}
      {!MOUNTED_KINDS.has(kind) && item('Disconnect', 'M17 7l-1.41 1.41L18.17 11H8v2h10.17l-2.58 2.58L17 17l5-5zM4 5h8V3H4c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h8v-2H4V5z',
        () => invoke('remote_disconnect', { id }))}
      <div className="ctx-separator" />
      {item(`Remove “${name}”`, 'M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z',
        () => st.forgetRemote(id), true)}
    </div>,
    document.body,
  );
}

export function Sidebar({ sidebarWidth }: SidebarProps) {
  const quickLocations = useAppStore(s => s.quickLocations);
  const volumes = useAppStore(s => s.volumes);
  const customLocations = useAppStore(s => s.customLocations);
  const cloudLocations = useAppStore(s => s.cloudLocations);
  const remotes = useAppStore(s => s.remotes);
  const connectingRemote = useAppStore(s => s.connectingRemote);
  const currentPath = useAppStore(s => s.currentPath);
  const navigate = useAppStore(s => s.navigate);
  const unpinFromSidebar = useAppStore(s => s.unpinFromSidebar);
  // Drops are resolved by FileList's native drag handler; data-drop-path
  // marks each item as a drop zone and this only drives the highlight.
  const dropTarget = useAppStore(s => s.dropTarget);
  // Finder's split: user folders under Favorites, the boot volume and any
  // mounted drives under Locations. Pins get their own section.
  // Settings → Sidebar can leave out any built-in place.
  const hidden = usePrefs(p => p.sidebarHidden);
  const favorites = quickLocations.filter(l => l.icon !== 'drive' && !hidden.includes(l.icon));
  const locations = [
    ...quickLocations.filter(l => l.icon === 'drive' && !hidden.includes('drive')),
    ...(hidden.includes('volumes') ? [] : volumes),
  ];

  const cloud = hidden.includes('cloud') ? [] : cloudLocations;
  const showServers = !hidden.includes('servers');
  // Saved servers changed (here, or in another window or a dialog window).
  useEffect(() => {
    const un = listen('remotes-changed', () => {
      const st = useAppStore.getState();
      void st.loadRemotes();
      void invoke<typeof volumes>('get_volumes').then(v => useAppStore.setState({ volumes: v } as never)).catch(() => {});
    });
    return () => { void un.then(f => f()).catch(() => {}); };
  }, []);

  // One Tab stop for the whole sidebar (the current location, else the first
  // item); arrows move between items, like Finder's sidebar.
  const all = [...favorites, ...customLocations, ...cloud, ...locations];
  const tabStop = all.some(l => l.path === currentPath) ? currentPath : all[0]?.path;

  const [menu, setMenu] = useState<MenuAt | null>(null);
  const closeMenu = React.useCallback(() => setMenu(null), []);
  const [serverMenu, setServerMenu] = useState<ServerMenuAt | null>(null);
  const closeServerMenu = React.useCallback(() => setServerMenu(null), []);
  const openRemote = useAppStore(s => s.openRemote);
  const openToolModal = useAppStore(s => s.openToolModal);
  const serverOf = (path: string) => (path.startsWith(REMOTE_ROOT + '/') ? path.slice(REMOTE_ROOT.length + 1).split('/')[0] : null);
  const browsingServer = serverOf(currentPath);
  const kindOf = (path: string): PlaceKind =>
    customLocations.some(l => l.path === path) ? 'pinned' : locations.some(l => l.path === path) ? 'volume' : 'favorite';

  const onKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    const target = e.target as HTMLElement;
    if (!target.classList.contains('sidebar-link')) return;
    // The keyboard's own menu key (or ⇧F10) opens the place's menu.
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      const server = remotes.find(r => r.id === target.dataset.server);
      if (server) {
        e.preventDefault();
        const r = target.getBoundingClientRect();
        setServerMenu({ x: r.left + 12, y: r.bottom, server, keyboard: true });
        return;
      }
      const place = all.find(l => l.path === (target.closest('[data-drop-path]') as HTMLElement | null)?.dataset.dropPath);
      if (!place) return;
      e.preventDefault();
      const r = target.getBoundingClientRect();
      setMenu({ x: r.left + 12, y: r.bottom, place, kind: kindOf(place.path), keyboard: true });
      return;
    }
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
        menu?.place.path === loc.path && 'ctx-target',
      ].filter(Boolean).join(' ')}
      data-drop-path={loc.path}
      onClick={() => navigate(loc.path)}
      onContextMenu={e => {
        e.preventDefault();
        e.stopPropagation();
        setMenu({ x: e.clientX, y: e.clientY, place: loc, kind: kindOf(loc.path) });
      }}
      // A narrow sidebar can cut the name short; the tooltip carries it whenever
      // the path doesn't already end in it ("Macintosh HD" is just "/").
      title={loc.path.split('/').pop() === loc.name ? loc.path : `${loc.name} — ${loc.path}`}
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

  const section = (id: string, label: string, items: React.ReactNode, add?: React.ReactNode) => (
    <div className="sidebar-section" role="group" aria-labelledby={id}>
      {add
        ? <div className="sidebar-label-row"><div className="sidebar-label" id={id}>{label}</div>{add}</div>
        : <div className="sidebar-label" id={id}>{label}</div>}
      {items}
    </div>
  );

  // A saved server: click to connect (a share mounts and opens under
  // Locations); right-click to edit or remove it.
  const renderServer = (r: RemoteConnection) => {
    const here = browsingServer === r.id;
    return (
      <div
        key={r.id}
        className={['sidebar-item', here && 'active', connectingRemote === r.id && 'connecting', serverMenu?.server.id === r.id && 'ctx-target'].filter(Boolean).join(' ')}
        onClick={() => void openRemote(r.id)}
        onContextMenu={e => {
          e.preventDefault();
          e.stopPropagation();
          setServerMenu({ x: e.clientX, y: e.clientY, server: r });
        }}
        title={`${r.name} (${KIND_LABELS[r.kind]}${r.host ? `, ${r.host}` : ''})`}
      >
        <button
          type="button"
          className="sidebar-link"
          tabIndex={-1}
          data-server={r.id}
          aria-current={here ? 'page' : undefined}
          aria-busy={connectingRemote === r.id || undefined}
        >
          <span className="sidebar-icon" aria-hidden="true" style={{ color: iconColors[r.kind === 's3' ? 'cloud' : 'server'] }}>
            {locationIcons[r.kind === 's3' ? 'cloud' : 'server']}
          </span>
          <span className="sidebar-name">{r.name}</span>
        </button>
      </div>
    );
  };
  const connectItem = (
    <div key="connect" className="sidebar-item muted" onClick={() => openToolModal({ kind: 'connectServer' })} title="Connect to Server (⇧⌘K)">
      <button type="button" className="sidebar-link" tabIndex={-1}>
        <span className="sidebar-icon" aria-hidden="true" style={{ color: 'var(--text-muted)' }}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z" /></svg>
        </span>
        <span className="sidebar-name">Connect to Server…</span>
      </button>
    </div>
  );

  return (
    <nav
      className={`sidebar ${dropTarget?.kind === 'pin' ? 'drag-over' : ''}`}
      style={{ width: sidebarWidth }}
      aria-label="Sidebar"
      onKeyDown={onKeyDown}
    >
      {favorites.length > 0 &&
        section('sb-favorites', 'Favorites', favorites.map(loc => renderItem(loc)))}
      {customLocations.length > 0 &&
        section('sb-pinned', 'Pinned', customLocations.map(loc => renderItem(loc, true)))}
      {cloud.length > 0 &&
        section('sb-cloud', 'Cloud', cloud.map(loc => renderItem(loc)))}
      {locations.length > 0 &&
        section('sb-locations', 'Locations', locations.map(loc => renderItem(loc)))}
      {showServers &&
        section('sb-servers', 'Servers', remotes.length ? remotes.map(renderServer) : connectItem,
          remotes.length > 0 && (
            <button type="button" className="sidebar-add" title="Connect to Server (⇧⌘K)" aria-label="Connect to Server"
              onClick={() => openToolModal({ kind: 'connectServer' })}>
              <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z" /></svg>
            </button>
          ))}
      {menu && <SidebarMenu at={menu} onClose={closeMenu} />}
      {serverMenu && <ServerMenu at={serverMenu} onClose={closeServerMenu} />}
    </nav>
  );
}
