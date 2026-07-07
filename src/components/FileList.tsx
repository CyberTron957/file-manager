import { useCallback, useRef, useState, useEffect } from 'react';
import { useAppStore } from '../store';
import { formatSize, formatDate, sortEntries, getFileType } from '../utils';
import { FileIcon } from './FileIcon';
import type { FileEntry } from '../types';

// ── Inline rename input ───────────────────────────────────

function RenameInput({ entry, onCommit, onCancel }: {
  entry: FileEntry;
  onCommit: (newName: string) => void;
  onCancel: () => void;
}) {
  const extIdx = entry.is_dir ? -1 : entry.name.lastIndexOf('.');
  const baseName = extIdx > 0 ? entry.name.slice(0, extIdx) : entry.name;
  const [val, setVal] = useState(entry.name);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.focus();
      inputRef.current.setSelectionRange(0, baseName.length);
    }
  }, []);

  const commit = () => {
    const trimmed = val.trim();
    if (trimmed && trimmed !== entry.name) onCommit(trimmed);
    else onCancel();
  };

  return (
    <input
      ref={inputRef}
      className="rename-input"
      value={val}
      onChange={e => setVal(e.target.value)}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.key === 'Enter') commit();
        if (e.key === 'Escape') onCancel();
      }}
      onBlur={commit}
      onClick={e => e.stopPropagation()}
      spellCheck={false}
    />
  );
}

// ── New-item input row ───────────────────────────────────

function NewItemRow({ type, icon, onCommit, onCancel }: {
  type: 'folder' | 'file';
  icon: React.ReactNode;
  onCommit: (name: string) => void;
  onCancel: () => void;
}) {
  const [val, setVal] = useState(type === 'folder' ? 'New Folder' : 'New File.txt');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.focus();
      const extIdx = val.lastIndexOf('.');
      inputRef.current.setSelectionRange(0, extIdx > 0 ? extIdx : val.length);
    }
  }, []);

  const commit = () => {
    const trimmed = val.trim();
    if (trimmed) onCommit(trimmed);
    else onCancel();
  };

  return (
    <div className="new-item-row">
      <div className="new-item-input-wrap">
        {icon}
        <input
          ref={inputRef}
          className="new-item-input"
          value={val}
          onChange={e => setVal(e.target.value)}
          onKeyDown={e => {
            e.stopPropagation();
            if (e.key === 'Enter') commit();
            if (e.key === 'Escape') onCancel();
          }}
          onBlur={commit}
          spellCheck={false}
        />
      </div>
    </div>
  );
}

// ── Main FileList component ───────────────────────────────

export function FileList() {
  const {
    entries, loading, error,
    selected, lastSelectedPath,
    select, selectRange, clearSelection, selectAll,
    viewMode, sortCol, sortDir, setSortCol,
    searchQuery,
    clipboard, renamingPath, setRenaming,
    navigate, openSelected, renameItem, trashSelected,
    createFolder, createFile,
    setContextMenu,
  } = useAppStore();

  const containerRef = useRef<HTMLDivElement>(null);
  const [newItemType, setNewItemType] = useState<'folder' | 'file' | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  // Rubber band
  const [rbStart, setRbStart] = useState<{ x: number; y: number } | null>(null);
  const [rbRect, setRbRect] = useState<{ x: number; y: number; w: number; h: number } | null>(null);

  // Filtered + sorted entries
  const displayEntries: FileEntry[] = (() => {
    let result = sortEntries(entries, sortCol, sortDir);
    if (searchQuery) {
      result = result.filter(e => e.name.toLowerCase().includes(searchQuery.toLowerCase()));
    }
    return result;
  })();

  // ── Expose newItemType setter for App-level keyboard shortcuts
  useEffect(() => {
    (window as any).__fileListSetNewItem = (type: 'folder' | 'file') => setNewItemType(type);
    return () => { delete (window as any).__fileListSetNewItem; };
  }, []);

  // ── Selection helpers ──────────────────────────────────
  const handleRowClick = useCallback((e: React.MouseEvent, entry: FileEntry) => {
    e.stopPropagation();
    if (e.shiftKey && lastSelectedPath) {
      const lastIdx = displayEntries.findIndex(x => x.path === lastSelectedPath);
      const thisIdx = displayEntries.findIndex(x => x.path === entry.path);
      if (lastIdx >= 0 && thisIdx >= 0) {
        const [lo, hi] = [Math.min(lastIdx, thisIdx), Math.max(lastIdx, thisIdx)];
        selectRange(displayEntries.slice(lo, hi + 1).map(x => x.path));
        return;
      }
    }
    select(entry.path, e.metaKey || e.ctrlKey);
  }, [select, selectRange, lastSelectedPath, displayEntries]);

  const handleRowDblClick = useCallback((e: React.MouseEvent, entry: FileEntry) => {
    e.stopPropagation();
    if (entry.is_dir) navigate(entry.path);
    else openSelected();
  }, [navigate, openSelected]);

  // ── Keyboard navigation ───────────────────────────────
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    const tag = (e.target as HTMLElement).tagName;
    if (tag === 'INPUT') return;

    if (e.key === 'a' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); selectAll(); return; }
    if (e.key === 'Backspace' && !(e.metaKey || e.ctrlKey)) { e.preventDefault(); useAppStore.getState().goUp(); return; }
    if (e.key === 'Delete' || (e.key === 'Backspace' && (e.metaKey || e.ctrlKey))) { e.preventDefault(); trashSelected(); return; }
    if (e.key === 'F2') { e.preventDefault(); const p = [...selected][0]; if (p) setRenaming(p); return; }
    if (e.key === 'Enter') { e.preventDefault(); openSelected(); return; }
    if (e.key === 'Escape') { clearSelection(); return; }

    if (['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
      e.preventDefault();
      const currentPath = [...selected][0];
      const currentIdx = displayEntries.findIndex(x => x.path === currentPath);
      
      // If nothing is selected, select first or last item
      if (currentIdx === -1) {
        if (displayEntries.length > 0) {
          const defaultPath = (e.key === 'ArrowUp' || e.key === 'ArrowLeft')
            ? displayEntries[displayEntries.length - 1].path
            : displayEntries[0].path;
          select(defaultPath);
        }
        return;
      }

      let nextIdx = currentIdx;

      if (viewMode === 'icons') {
        if (e.key === 'ArrowRight') {
          nextIdx = Math.min(currentIdx + 1, displayEntries.length - 1);
        } else if (e.key === 'ArrowLeft') {
          nextIdx = Math.max(currentIdx - 1, 0);
        } else {
          const items = containerRef.current?.querySelectorAll('.icon-item');
          if (items && items.length === displayEntries.length) {
            const currentEl = items[currentIdx] as HTMLElement;
            const currentRect = currentEl.getBoundingClientRect();
            const currentCenterX = currentRect.left + currentRect.width / 2;

            if (e.key === 'ArrowDown') {
              let bestIdx = -1;
              let minDiffY = Infinity;
              let minDiffX = Infinity;
              
              for (let i = 0; i < items.length; i++) {
                const el = items[i] as HTMLElement;
                const r = el.getBoundingClientRect();
                const diffY = r.top - currentRect.top;
                if (diffY > 5) {
                  if (diffY < minDiffY) {
                    minDiffY = diffY;
                    minDiffX = Math.abs((r.left + r.width / 2) - currentCenterX);
                    bestIdx = i;
                  } else if (Math.abs(diffY - minDiffY) < 5) {
                    const diffX = Math.abs((r.left + r.width / 2) - currentCenterX);
                    if (diffX < minDiffX) {
                      minDiffX = diffX;
                      bestIdx = i;
                    }
                  }
                }
              }
              if (bestIdx !== -1) nextIdx = bestIdx;
            } else if (e.key === 'ArrowUp') {
              let bestIdx = -1;
              let minDiffY = Infinity;
              let minDiffX = Infinity;
              
              for (let i = 0; i < items.length; i++) {
                const el = items[i] as HTMLElement;
                const r = el.getBoundingClientRect();
                const diffY = currentRect.top - r.top;
                if (diffY > 5) {
                  if (diffY < minDiffY) {
                    minDiffY = diffY;
                    minDiffX = Math.abs((r.left + r.width / 2) - currentCenterX);
                    bestIdx = i;
                  } else if (Math.abs(diffY - minDiffY) < 5) {
                    const diffX = Math.abs((r.left + r.width / 2) - currentCenterX);
                    if (diffX < minDiffX) {
                      minDiffX = diffX;
                      bestIdx = i;
                    }
                  }
                }
              }
              if (bestIdx !== -1) nextIdx = bestIdx;
            }
          }
        }
      } else {
        if (e.key === 'ArrowDown') {
          nextIdx = Math.min(currentIdx + 1, displayEntries.length - 1);
        } else if (e.key === 'ArrowUp') {
          nextIdx = Math.max(currentIdx - 1, 0);
        }
      }

      if (nextIdx >= 0 && nextIdx < displayEntries.length && nextIdx !== currentIdx) {
        const nextPath = displayEntries[nextIdx].path;
        if (e.shiftKey) {
          selectRange([...selected, nextPath]);
        } else {
          select(nextPath);
        }
      }
    }
  }, [selected, displayEntries, selectAll, trashSelected, setRenaming, openSelected, clearSelection, select, selectRange, viewMode]);

  // ── Rubber band (click-drag on empty space) ───────────
  const handleContainerMouseDown = useCallback((e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest('.file-row, .icon-item, .list-item, .rename-input')) return;
    setRbStart({ x: e.clientX, y: e.clientY });
    setRbRect(null);
    if (!e.shiftKey && !e.metaKey && !e.ctrlKey) clearSelection();
  }, [clearSelection]);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!rbStart) return;
      const rect = { x: Math.min(e.clientX, rbStart.x), y: Math.min(e.clientY, rbStart.y), w: Math.abs(e.clientX - rbStart.x), h: Math.abs(e.clientY - rbStart.y) };
      setRbRect(rect);
    };
    const onUp = () => { setRbStart(null); setRbRect(null); };
    if (rbStart) {
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    }
    return () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); };
  }, [rbStart]);

  // ── Drag & drop ────────────────────────────────────────
  const dragPathsRef = useRef<string[]>([]);

  const handleDragStart = useCallback((e: React.DragEvent, entry: FileEntry) => {
    const paths = selected.has(entry.path) ? [...selected] : [entry.path];
    dragPathsRef.current = paths;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', paths.join('\n'));
  }, [selected]);

  const handleDragOver = useCallback((e: React.DragEvent, entry: FileEntry) => {
    if (dragPathsRef.current.includes(entry.path)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDropTarget(entry.path);
  }, []);

  const handleDragLeave = useCallback(() => setDropTarget(null), []);

  const handleDrop = useCallback(async (e: React.DragEvent, entry: FileEntry) => {
    e.preventDefault();
    setDropTarget(null);
    const paths = dragPathsRef.current.filter(p => p !== entry.path);
    if (!paths.length) return;
    const { invoke } = await import('@tauri-apps/api/core');
    try {
      if (entry.is_dir) {
        for (const src of paths) {
          const name = src.split('/').pop()!;
          const dst = entry.path === '/' ? `/${name}` : `${entry.path}/${name}`;
          await invoke('move_item', { from: src, to: dst });
        }
        useAppStore.getState().clearSelection();
        await useAppStore.getState().refresh();
        useAppStore.getState().addToast(`Moved ${paths.length} item${paths.length > 1 ? 's' : ''} into "${entry.name}"`, 'success');
      } else {
        // Target is a file, automatically create a new folder
        const existingNames = new Set(entries.map(e => e.name));
        let folderName = 'New Folder';
        let n = 2;
        while (existingNames.has(folderName)) {
          folderName = `New Folder ${n}`;
          n++;
        }
        const dir = entry.path.split('/').slice(0, -1).join('/') || '/';
        const newFolderPath = dir === '/' ? `/${folderName}` : `${dir}/${folderName}`;
        
        await invoke('create_folder', { path: newFolderPath });
        
        const targetName = entry.path.split('/').pop()!;
        const targetDst = `${newFolderPath}/${targetName}`;
        await invoke('move_item', { from: entry.path, to: targetDst });
        
        for (const src of paths) {
          const name = src.split('/').pop()!;
          const dst = `${newFolderPath}/${name}`;
          await invoke('move_item', { from: src, to: dst });
        }
        
        useAppStore.getState().clearSelection();
        await useAppStore.getState().refresh();
        useAppStore.getState().addToast(`Created folder "${folderName}" with ${paths.length + 1} items`, 'success');
      }
    } catch (err) {
      useAppStore.getState().addToast(`Move failed: ${String(err)}`, 'error');
    }
  }, [entries]);

  // ── Context menu ───────────────────────────────────────
  const handleItemContextMenu = useCallback((e: React.MouseEvent, entry: FileEntry) => {
    e.preventDefault();
    e.stopPropagation();
    if (!selected.has(entry.path)) select(entry.path);
    setContextMenu({ x: e.clientX, y: e.clientY, targetPath: entry.path });
  }, [selected, select, setContextMenu]);

  const handleBackgroundContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setContextMenu({ x: e.clientX, y: e.clientY, targetPath: null });
  }, [setContextMenu]);

  // ── Column headers (details view only) ────────────────
  const SortHeader = ({ col, label }: { col: typeof sortCol; label: string }) => (
    <div
      className={`col-header ${sortCol === col ? 'sorted' : ''}`}
      onClick={() => setSortCol(col)}
    >
      {label}
      {sortCol === col && <span className="sort-arrow">{sortDir === 'asc' ? '↑' : '↓'}</span>}
    </div>
  );

  // ── Loading / error states ─────────────────────────────
  if (loading) {
    return (
      <>
        {viewMode === 'details' && (
          <div className="file-list-header">
            <SortHeader col="name" label="Name" />
            <SortHeader col="size" label="Size" />
            <SortHeader col="modified" label="Modified" />
          </div>
        )}
        <div className="loading-wrap"><div className="spinner" /></div>
      </>
    );
  }

  if (error) {
    return <div className="error-banner">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
        <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/>
      </svg>
      {error}
    </div>;
  }

  // ── Render per view mode ───────────────────────────────

  const isCut = (path: string) => clipboard?.op === 'cut' && clipboard.paths.includes(path);
  const commonProps = (entry: FileEntry) => ({
    selected: selected.has(entry.path),
    isCut: isCut(entry.path),
    isDropTarget: dropTarget === entry.path,
    draggable: true,
    onDragStart: (e: React.DragEvent) => handleDragStart(e, entry),
    onDragOver: (e: React.DragEvent) => handleDragOver(e, entry),
    onDragLeave: handleDragLeave,
    onDrop: (e: React.DragEvent) => handleDrop(e, entry),
    onClick: (e: React.MouseEvent) => handleRowClick(e, entry),
    onDoubleClick: (e: React.MouseEvent) => handleRowDblClick(e, entry),
    onContextMenu: (e: React.MouseEvent) => handleItemContextMenu(e, entry),
  });

  // ── ICON VIEW ──
  if (viewMode === 'icons') {
    return (
      <div
        ref={containerRef}
        className="file-list icons-view"
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onMouseDown={handleContainerMouseDown}
        onContextMenu={handleBackgroundContextMenu}
        onClick={e => { if (e.target === containerRef.current) clearSelection(); }}
        style={{ position: 'relative' }}
      >
        {newItemType && (
          <div className="icon-item selected" style={{ position: 'relative' }}>
            <FileIcon type={newItemType === 'folder' ? 'folder' : 'file'} size={32} />
            <NewItemRow
              type={newItemType}
              icon={null}
              onCommit={name => { newItemType === 'folder' ? createFolder(name) : createFile(name); setNewItemType(null); }}
              onCancel={() => setNewItemType(null)}
            />
          </div>
        )}
        {displayEntries.length === 0 && !newItemType ? (
          <div className="empty-state">
            <svg width="40" height="40" viewBox="0 0 24 24" fill="currentColor"><path d="M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm0 12H4V8h16v10z"/></svg>
            <p>{searchQuery ? `No results for "${searchQuery}"` : 'This folder is empty'}</p>
          </div>
        ) : displayEntries.map(entry => {
          const type = getFileType(entry);
          const p = commonProps(entry);
          return (
            <div
              key={entry.path}
              className={`icon-item ${p.selected ? 'selected' : ''} ${p.isCut ? 'cut-item' : ''} ${p.isDropTarget ? 'drop-target' : ''} ${entry.is_dir ? 'is-dir' : ''}`}
              draggable={p.draggable}
              onDragStart={p.onDragStart}
              onDragOver={p.onDragOver}
              onDragLeave={p.onDragLeave}
              onDrop={p.onDrop}
              onClick={p.onClick}
              onDoubleClick={p.onDoubleClick}
              onContextMenu={p.onContextMenu}
              title={entry.path}
            >
              <FileIcon type={type} size={32} />
              {renamingPath === entry.path ? (
                <RenameInput entry={entry} onCommit={n => renameItem(entry.path, n)} onCancel={() => setRenaming(null)} />
              ) : (
                <div className="icon-item-label">{entry.name}</div>
              )}
            </div>
          );
        })}
        {rbRect && (
          <div className="rubber-band" style={{ left: rbRect.x, top: rbRect.y, width: rbRect.w, height: rbRect.h, position: 'fixed' }} />
        )}
      </div>
    );
  }

  // ── LIST VIEW ──
  if (viewMode === 'list') {
    return (
      <div
        ref={containerRef}
        className="file-list list-view"
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onMouseDown={handleContainerMouseDown}
        onContextMenu={handleBackgroundContextMenu}
        onClick={e => { if (e.target === containerRef.current) clearSelection(); }}
        style={{ position: 'relative', overflow: 'auto' }}
      >
        {newItemType && (
          <div className="list-item selected">
            <span style={{ flexShrink: 0 }}>
              <FileIcon type={newItemType === 'folder' ? 'folder' : 'file'} size={14} />
            </span>
            <NewItemRow
              type={newItemType}
              icon={null}
              onCommit={name => { newItemType === 'folder' ? createFolder(name) : createFile(name); setNewItemType(null); }}
              onCancel={() => setNewItemType(null)}
            />
          </div>
        )}
        {displayEntries.length === 0 && !newItemType ? (
          <div className="empty-state">
            <p>{searchQuery ? `No results for "${searchQuery}"` : 'This folder is empty'}</p>
          </div>
        ) : displayEntries.map(entry => {
          const type = getFileType(entry);
          const p = commonProps(entry);
          return (
            <div
              key={entry.path}
              className={`list-item ${p.selected ? 'selected' : ''} ${p.isCut ? 'cut-item' : ''} ${p.isDropTarget ? 'drop-target' : ''} ${entry.is_dir ? 'is-dir' : ''}`}
              draggable={p.draggable}
              onDragStart={p.onDragStart}
              onDragOver={p.onDragOver}
              onDragLeave={p.onDragLeave}
              onDrop={p.onDrop}
              onClick={p.onClick}
              onDoubleClick={p.onDoubleClick}
              onContextMenu={p.onContextMenu}
              title={entry.path}
            >
              <span style={{ flexShrink: 0 }}><FileIcon type={type} size={14} /></span>
              {renamingPath === entry.path ? (
                <RenameInput entry={entry} onCommit={n => renameItem(entry.path, n)} onCancel={() => setRenaming(null)} />
              ) : (
                <span className="list-item-name">{entry.name}</span>
              )}
            </div>
          );
        })}
      </div>
    );
  }

  // ── DETAILS VIEW (default) ──
  return (
    <>
      <div className="file-list-header">
        <SortHeader col="name" label="Name" />
        <SortHeader col="size" label="Size" />
        <SortHeader col="modified" label="Modified" />
      </div>
      <div
        ref={containerRef}
        className="file-list"
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onMouseDown={handleContainerMouseDown}
        onContextMenu={handleBackgroundContextMenu}
        onClick={e => { if (e.target === containerRef.current) clearSelection(); }}
        style={{ position: 'relative' }}
      >
        {newItemType && (
          <div className="new-item-row">
            <div className="new-item-input-wrap">
              <FileIcon type={newItemType === 'folder' ? 'folder' : 'file'} size={15} />
              <NewItemRow
                type={newItemType}
                icon={null}
                onCommit={name => { newItemType === 'folder' ? createFolder(name) : createFile(name); setNewItemType(null); }}
                onCancel={() => setNewItemType(null)}
              />
            </div>
          </div>
        )}

        {displayEntries.length === 0 && !newItemType ? (
          <div className="empty-state">
            <svg width="40" height="40" viewBox="0 0 24 24" fill="currentColor"><path d="M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm0 12H4V8h16v10z"/></svg>
            <p>{searchQuery ? `No results for "${searchQuery}"` : 'This folder is empty'}</p>
          </div>
        ) : displayEntries.map(entry => {
          const type = getFileType(entry);
          const p = commonProps(entry);
          return (
            <div
              key={entry.path}
              className={`file-row ${p.selected ? 'selected' : ''} ${p.isCut ? 'cut-item' : ''} ${p.isDropTarget ? 'drop-target' : ''} ${entry.is_dir ? 'is-dir' : ''}`}
              draggable={p.draggable}
              onDragStart={p.onDragStart}
              onDragOver={p.onDragOver}
              onDragLeave={p.onDragLeave}
              onDrop={p.onDrop}
              onClick={p.onClick}
              onDoubleClick={p.onDoubleClick}
              onContextMenu={p.onContextMenu}
              title={entry.path}
            >
              <div className="file-name-cell">
                <span className="file-type-icon"><FileIcon type={type} size={15} /></span>
                {renamingPath === entry.path ? (
                  <RenameInput entry={entry} onCommit={n => renameItem(entry.path, n)} onCancel={() => setRenaming(null)} />
                ) : (
                  <span className="file-name-text">{entry.name}</span>
                )}
                {entry.is_symlink && <span className="file-symlink-badge">→</span>}
              </div>
              <div className="file-meta-cell">{formatSize(entry.size, entry.is_dir)}</div>
              <div className="file-meta-cell">{formatDate(entry.modified)}</div>
            </div>
          );
        })}
        {rbRect && (
          <div className="rubber-band" style={{ left: rbRect.x, top: rbRect.y, width: rbRect.w, height: rbRect.h, position: 'fixed' }} />
        )}
      </div>
    </>
  );
}
