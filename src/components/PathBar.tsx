import { useAppStore } from '../store';
import { pathParts } from '../utils';

/**
 * Finder-style Path Bar — breadcrumbs along the bottom edge of the window.
 * Each crumb is a drop target (`data-drop-path`) so files can be dragged
 * onto an ancestor folder, same as the old toolbar breadcrumbs.
 */
export function PathBar() {
  const currentPath = useAppStore(s => s.currentPath);
  const dropTarget = useAppStore(s => s.dropTarget);
  const navigate = useAppStore(s => s.navigate);
  const parts = pathParts(currentPath);

  const navigateToPart = (index: number) => {
    navigate('/' + parts.slice(0, index + 1).join('/'));
  };

  return (
    <div className="path-bar">
      <div className="breadcrumbs">
        <span
          className={`breadcrumb-item bc-root${dropTarget?.kind === 'dir' && dropTarget.path === '/' ? ' drop-target' : ''}`}
          data-drop-path="/"
          title="/"
          onClick={() => navigate('/')}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" style={{ display: 'block' }}>
            <path d="M20 18c0 1.1-.9 2-2 2H6c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2h12c1.1 0 2 .9 2 2v12zM13 5l-2 2H5v2h14V7h-6z"/>
          </svg>
        </span>
        {parts.map((part, i) => {
          const partPath = '/' + parts.slice(0, i + 1).join('/');
          return (
            <span key={i} style={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <span className="breadcrumb-sep">›</span>
              <span
                className={`breadcrumb-item${dropTarget?.kind === 'dir' && dropTarget.path === partPath ? ' drop-target' : ''}`}
                data-drop-path={partPath}
                onClick={() => navigateToPart(i)}
              >
                {part}
              </span>
            </span>
          );
        })}
      </div>
    </div>
  );
}
