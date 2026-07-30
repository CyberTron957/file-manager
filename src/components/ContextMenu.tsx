import { useEffect, useRef } from 'react';
import { useAppStore } from '../store';
import type { SortCol } from '../types';

export function ContextMenu() {
  const {
    contextMenu, setContextMenu, selected, entries,
    clipboard,
    openSelected, openInTerminal, copySelected, cutSelected, paste,
    trashSelected, setRenaming, openProperties, pinToSidebar, currentPath,
    sortCol, sortDir, setSortCol, foldersFirst, toggleFoldersFirst,
    viewMode, resetColumnWidths,
  } = useAppStore();

  const menuRef = useRef<HTMLDivElement>(null);

  // Close on click outside or Escape
  useEffect(() => {
    if (!contextMenu) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setContextMenu(null); };
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setContextMenu(null);
      }
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [contextMenu]);

  if (!contextMenu) return null;

  const { x, y, targetPath } = contextMenu;
  const targetEntry = targetPath ? entries.find(e => e.path === targetPath) : null;
  const targetIsDir = targetEntry?.is_dir ?? false;
  const singleSelected = selected.size === 1;

  // Clamp to viewport
  const style: React.CSSProperties = {
    left: Math.min(x, window.innerWidth - 220),
    top:  Math.min(y, window.innerHeight - 300),
  };

  const close = () => setContextMenu(null);

  const action = (fn: () => void) => () => { fn(); close(); };

  const Icon = ({ d }: { d: string }) => (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
      <path d={d} />
    </svg>
  );

  const Check = () => <Icon d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" />;

  const SORT_OPTIONS: { col: SortCol; label: string }[] = [
    { col: 'name', label: 'Name' },
    { col: 'kind', label: 'Kind' },
    { col: 'size', label: 'Size' },
    { col: 'modified', label: 'Date Modified' },
  ];

  return (
    <div ref={menuRef} className="context-menu" style={style} onContextMenu={e => e.preventDefault()}>
      {targetPath ? (
        /* ── Item context menu ── */
        <>
          <div className="ctx-item" onClick={action(openSelected)}>
            <span className="ctx-item-icon">
              <Icon d="M8 5v14l11-7z" />
            </span>
            Open
            <span className="ctx-shortcut">↵</span>
          </div>

          {targetIsDir && (
            <div className="ctx-item" onClick={action(() => openInTerminal(targetPath))}>
              <span className="ctx-item-icon">
                <Icon d="M20 19v1H4v-1l1-1v-5.2c0-2.4 1.6-4.5 4-5.2V7a2 2 0 014 0v.6c2.4.7 4 2.8 4 5.2V18l1 1zm-7 2a1 1 0 01-2 0h2z" />
              </span>
              Open in Terminal
            </div>
          )}

          <div className="ctx-separator" />

          <div className="ctx-item" onClick={action(cutSelected)}>
            <span className="ctx-item-icon">
              <Icon d="M9.64 7.64A3 3 0 009 6a3 3 0 00-3 3 3 3 0 003 3c.46 0 .89-.11 1.28-.3L12 13.5l-1.72 1.8c-.39-.19-.82-.3-1.28-.3A3 3 0 006 18a3 3 0 003 3 3 3 0 003-3c0-.46-.11-.9-.3-1.28L13.5 15l7.5 6V3L13.5 9 11.92 7.92c.19-.38.3-.82.3-1.28A3 3 0 009 3a3 3 0 00-3 3 3 3 0 001.64 2.64z" />
            </span>
            Cut
            <span className="ctx-shortcut">⌘X</span>
          </div>

          <div className="ctx-item" onClick={action(copySelected)}>
            <span className="ctx-item-icon">
              <Icon d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z" />
            </span>
            Copy
            <span className="ctx-shortcut">⌘C</span>
          </div>

          <div className="ctx-separator" />

          {singleSelected && (
            <div className="ctx-item" onClick={action(() => singleSelected && setRenaming(targetPath))}>
              <span className="ctx-item-icon">
                <Icon d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 000-1.41l-2.34-2.34a1 1 0 00-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z" />
              </span>
              Rename
              <span className="ctx-shortcut">F2</span>
            </div>
          )}

          <div className="ctx-item danger" onClick={action(trashSelected)}>
            <span className="ctx-item-icon">
              <Icon d="M6 19a2 2 0 002 2h8a2 2 0 002-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z" />
            </span>
            Move to Trash
            <span className="ctx-shortcut">⌘⌫</span>
          </div>

          <div className="ctx-separator" />

          {targetIsDir && (
            <div className="ctx-item" onClick={action(() => {
              const name = targetPath.split('/').pop() || targetPath;
              pinToSidebar(targetPath, name);
            })}>
              <span className="ctx-item-icon">
                <Icon d="M16 11V3H8v6H2v12h20V11h-6zm-6-6h4v6h-4V5zm10 14H4v-8h6v2h4v-2h6v8z" />
              </span>
              Pin to Sidebar
            </div>
          )}

          <div className="ctx-item" onClick={action(() => openProperties(targetPath))}>
            <span className="ctx-item-icon">
              <Icon d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-6h2v6zm0-8h-2V7h2v2z" />
            </span>
            Properties
            <span className="ctx-shortcut">⌘I</span>
          </div>
        </>
      ) : (
        /* ── Background context menu ── */
        <>
          <div
            className={`ctx-item ${!clipboard ? 'disabled' : ''}`}
            onClick={clipboard ? action(paste) : undefined}
          >
            <span className="ctx-item-icon">
              <Icon d="M19 2h-4.18C14.4.84 13.3 0 12 0c-1.3 0-2.4.84-2.82 2H5c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-7 0c.55 0 1 .45 1 1s-.45 1-1 1-1-.45-1-1 .45-1 1-1zm7 18H5V4h2v3h10V4h2v16z" />
            </span>
            Paste
            <span className="ctx-shortcut">⌘V</span>
          </div>

          <div className="ctx-separator" />

          <div className="ctx-item" onClick={action(() => {
            const name = 'New Folder';
            useAppStore.getState().createFolder(name);
          })}>
            <span className="ctx-item-icon">
              <Icon d="M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm-1 8h-3v3h-2v-3h-3v-2h3V9h2v3h3v2z" />
            </span>
            New Folder
          </div>

          <div className="ctx-item" onClick={action(() => {
            useAppStore.getState().createFile('New File.txt');
          })}>
            <span className="ctx-item-icon">
              <Icon d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6zm1 11h-3v3h-2v-3H7v-2h3V8h2v3h3v2z" />
            </span>
            New File
          </div>

          <div className="ctx-separator" />

          <div className="ctx-item" onClick={action(() => openInTerminal(currentPath))}>
            <span className="ctx-item-icon">
              <Icon d="M20 19v1H4v-1l1-1v-5.2c0-2.4 1.6-4.5 4-5.2V7a2 2 0 014 0v.6c2.4.7 4 2.8 4 5.2V18l1 1zm-7 2a1 1 0 01-2 0h2z" />
            </span>
            Open in Terminal
          </div>

          <div className="ctx-separator" />

          <div className="ctx-label">Sort by</div>
          {SORT_OPTIONS.map(opt => (
            <div key={opt.col} className="ctx-item" onClick={action(() => setSortCol(opt.col))}>
              <span className="ctx-item-icon">{sortCol === opt.col && <Check />}</span>
              {opt.label}
              {sortCol === opt.col && (
                <span className="ctx-shortcut">{sortDir === 'asc' ? '↑' : '↓'}</span>
              )}
            </div>
          ))}

          <div className="ctx-item" onClick={action(toggleFoldersFirst)}>
            <span className="ctx-item-icon">{foldersFirst && <Check />}</span>
            Keep folders on top
          </div>

          {viewMode === 'details' && (
            <>
              <div className="ctx-separator" />
              <div className="ctx-item" onClick={action(resetColumnWidths)}>
                <span className="ctx-item-icon">
                  <Icon d="M4 6h16v2H4zm0 5h16v2H4zm0 5h10v2H4z" />
                </span>
                Reset column widths
              </div>
            </>
          )}

          <div className="ctx-separator" />
          <div className="ctx-item" onClick={action(() => openProperties(currentPath))}>
            <span className="ctx-item-icon">
              <Icon d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-6h2v6zm0-8h-2V7h2v2z" />
            </span>
            Properties
            <span className="ctx-shortcut">⌘I</span>
          </div>
        </>
      )}
    </div>
  );
}
