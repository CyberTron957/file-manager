import { useLayoutEffect, useRef, useState } from 'react';
import { useAppStore } from '../store';
import { pathParts } from '../utils';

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
  const parts = pathParts(currentPath);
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
          className={`breadcrumb-item bc-root${isDrop('/') ? ' drop-target' : ''}`}
          data-drop-path="/"
          title="Macintosh HD"
          aria-label="Macintosh HD"
          aria-current={parts.length === 0 ? 'page' : undefined}
          onClick={() => navigate('/')}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" style={{ display: 'block' }} aria-hidden="true">
            <path d="M20 18c0 1.1-.9 2-2 2H6c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2h12c1.1 0 2 .9 2 2v12zM13 5l-2 2H5v2h14V7h-6z"/>
          </svg>
        </button>
      </li>
      {parts.map((part, i) => {
        const partPath = '/' + parts.slice(0, i + 1).join('/');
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
