import { useLayoutEffect, useRef, useState } from 'react';
import { useAppStore } from '../store';
import { pathParts } from '../utils';
import { remoteCrumbs } from '../remote';

/**
 * Finder-style Path Bar — breadcrumbs along the bottom edge of the window.
 * Each crumb is a drop target (`data-drop-path`) so files can be dragged
 * onto an ancestor folder, same as the old toolbar breadcrumbs.
 *
 * Crumbs are buttons in a labelled nav so keyboard and VoiceOver users can
 * jump to any ancestor. When space runs out the long ancestors shrink with an
 * ellipsis, then the earliest crumbs give way off the start — the current
 * folder at the end stays whole.
 */
export function PathBar() {
  // In the compact layout the crumbs ride in the status bar instead.
  const compact = useAppStore(s => s.density === 'compact');
  if (compact) return null;
  return (
    <nav className="path-bar" aria-label="Path">
      <Breadcrumbs />
    </nav>
  );
}

/**
 * Right-click on the current folder (window title or last crumb): the same
 * menu as empty space in the list, which a full folder may not have.
 */
export function folderMenu(e: React.MouseEvent) {
  e.preventDefault();
  e.stopPropagation();
  useAppStore.getState().setContextMenu({ x: e.clientX, y: e.clientY, targetPath: null });
}

/** The crumb trail itself, shared by the path bar and the compact status bar. */
export function Breadcrumbs() {
  const currentPath = useAppStore(s => s.currentPath);
  const dropTarget = useAppStore(s => s.dropTarget);
  const navigate = useAppStore(s => s.navigate);
  const remotes = useAppStore(s => s.remotes);
  // A server path starts at the server (by name), not at this Mac's disk.
  const onServer = remoteCrumbs(currentPath, remotes);
  const root = onServer ? onServer[0] : { label: 'Macintosh HD', path: '/' };
  const crumbs = onServer
    ? onServer.slice(1)
    : pathParts(currentPath).map((part, i, all) => ({ label: part, path: '/' + all.slice(0, i + 1).join('/') }));
  const parts = crumbs.map(c => c.label);
  const listRef = useRef<HTMLOListElement>(null);
  const [clipped, setClipped] = useState(false);

  // A deep path gives way from its start (see .breadcrumbs); note when it
  // does so that edge can fade instead of cutting a name in half.
  useLayoutEffect(() => {
    const ol = listRef.current;
    if (!ol) return;
    const check = () => {
      const first = ol.firstElementChild;
      setClipped(!!first && first.getBoundingClientRect().left < ol.getBoundingClientRect().left - 0.5);
    };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(ol);
    if (ol.parentElement) ro.observe(ol.parentElement);
    return () => ro.disconnect();
  }, [currentPath]);

  const isDrop = (p: string) => dropTarget?.kind === 'dir' && dropTarget.path === p;

  return (
    <ol ref={listRef} className={`breadcrumbs${clipped ? ' clipped' : ''}`}>
      <li className="breadcrumb">
        <button
          type="button"
          className={`breadcrumb-item bc-root${onServer ? ' bc-server' : ''}${isDrop(root.path) ? ' drop-target' : ''}`}
          data-drop-path={root.path}
          title={root.label}
          aria-label={root.label}
          aria-current={parts.length === 0 ? 'page' : undefined}
          onClick={() => navigate(root.path)}
          onContextMenu={onServer && parts.length === 0 ? folderMenu : undefined}
        >
          {onServer ? <>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" style={{ display: 'block' }} aria-hidden="true">
              <path d="M5 3h14a2 2 0 012 2v4a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2zm0 10h14a2 2 0 012 2v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4a2 2 0 012-2zm2-6.5a1 1 0 100 2 1 1 0 000-2zm0 10a1 1 0 100 2 1 1 0 000-2z"/>
            </svg>
            <span className="bc-server-name">{root.label}</span>
          </> : (
            <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" style={{ display: 'block' }} aria-hidden="true">
              <path d="M20 18c0 1.1-.9 2-2 2H6c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2h12c1.1 0 2 .9 2 2v12zM13 5l-2 2H5v2h14V7h-6z"/>
            </svg>
          )}
        </button>
      </li>
      {parts.map((part, i) => {
        const partPath = crumbs[i].path;
        const last = i === parts.length - 1;
        return (
          // Only long names give up space; "tmp" or "Users" stay whole.
          <li key={i} className={`breadcrumb${last ? ' current' : part.length > 10 ? ' long' : ''}`}>
            <span className="breadcrumb-sep" aria-hidden="true">›</span>
            <button
              type="button"
              className={`breadcrumb-item${isDrop(partPath) ? ' drop-target' : ''}`}
              data-drop-path={partPath}
              title={last ? `${partPath} — right-click for this folder's menu and Folder Tools` : partPath}
              aria-current={last ? 'page' : undefined}
              onClick={() => navigate(partPath)}
              onContextMenu={last ? folderMenu : undefined}
            >
              {part}
            </button>
          </li>
        );
      })}
    </ol>
  );
}
