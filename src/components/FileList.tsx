import { useCallback } from 'react';
import { useAppStore } from '../store';
import { formatSize, formatDate, sortEntries, getFileType } from '../utils';
import { FileIcon } from './FileIcon';
import type { FileEntry } from '../types';

export function FileList() {
  const {
    entries, loading, error,
    selected, select, clearSelection,
    navigate, sortCol, sortDir, setSortCol,
    currentPath,
  } = useAppStore();

  const sorted = sortEntries(entries, sortCol, sortDir);

  const handleRowClick = useCallback((e: React.MouseEvent, entry: FileEntry) => {
    e.stopPropagation();
    select(entry.path, e.metaKey || e.ctrlKey || e.shiftKey);
  }, [select]);

  const handleRowDblClick = useCallback((_e: React.MouseEvent, entry: FileEntry) => {
    if (entry.is_dir) {
      navigate(entry.path);
    } else {
      // Will add open-with later
    }
  }, [navigate]);

  const SortHeader = ({ col, label }: { col: typeof sortCol; label: string }) => (
    <div
      className={`col-header ${sortCol === col ? 'sorted' : ''}`}
      onClick={() => setSortCol(col)}
    >
      {label}
      {sortCol === col && (
        <span className="sort-arrow">{sortDir === 'asc' ? '↑' : '↓'}</span>
      )}
    </div>
  );

  if (loading) {
    return (
      <>
        <div className="file-list-header">
          <SortHeader col="name" label="Name" />
          <SortHeader col="size" label="Size" />
          <SortHeader col="modified" label="Modified" />
        </div>
        <div className="loading-wrap">
          <div className="spinner" />
        </div>
      </>
    );
  }

  if (error) {
    return (
      <div className="error-banner">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
          <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/>
        </svg>
        {error}
      </div>
    );
  }

  return (
    <>
      {/* Column headers */}
      <div className="file-list-header">
        <SortHeader col="name" label="Name" />
        <SortHeader col="size" label="Size" />
        <SortHeader col="modified" label="Modified" />
      </div>

      {/* File list */}
      <div
        className="file-list"
        tabIndex={0}
        onClick={() => clearSelection()}
        onKeyDown={(e) => {
          if (e.key === 'a' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            useAppStore.getState().selectAll();
          }
          if (e.key === 'Backspace') {
            e.preventDefault();
            useAppStore.getState().goUp();
          }
        }}
      >
        {sorted.length === 0 ? (
          <div className="empty-state">
            <svg width="40" height="40" viewBox="0 0 24 24" fill="currentColor">
              <path d="M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm0 12H4V8h16v10z"/>
            </svg>
            <p>This folder is empty</p>
          </div>
        ) : (
          sorted.map((entry) => {
            const type = getFileType(entry);
            const isSelected = selected.has(entry.path);
            return (
              <div
                key={entry.path}
                className={`file-row ${isSelected ? 'selected' : ''} ${entry.is_dir ? 'is-dir' : ''}`}
                onClick={(e) => handleRowClick(e, entry)}
                onDoubleClick={(e) => handleRowDblClick(e, entry)}
                title={entry.path}
              >
                {/* Name */}
                <div className="file-name-cell">
                  <span className="file-type-icon">
                    <FileIcon type={type} size={15} />
                  </span>
                  <span className="file-name-text">{entry.name}</span>
                  {entry.is_symlink && (
                    <span className="file-symlink-badge">→</span>
                  )}
                </div>

                {/* Size */}
                <div className="file-meta-cell">
                  {formatSize(entry.size, entry.is_dir)}
                </div>

                {/* Modified */}
                <div className="file-meta-cell">
                  {formatDate(entry.modified)}
                </div>
              </div>
            );
          })
        )}
      </div>
    </>
  );
}
