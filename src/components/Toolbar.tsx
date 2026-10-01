import { useRef, useState } from 'react';
import { useAppStore } from '../store';
import { pathParts } from '../utils';
import { AgentMenu } from './AgentMenu';
import type { GroupBy } from '../types';

export function Toolbar() {
  const {
    currentPath, history, historyIndex,
    goBack, goForward, goUp, refresh,
    showHidden, toggleHidden,
    viewMode, setViewMode,
    searchQuery, setSearchQuery,
    previewOpen, togglePreview,
    dropTarget,
    canUndo, canRedo, undoLabel, redoLabel, undo, redo,
    groupBy, setGroupBy,
    gitRoot, gitBranch, gitAhead, gitBehind, gitDetached, gitPanelOpen,
    toggleGitPanel, agentMenuOpen, setAgentMenuOpen,
  } = useAppStore();

  const [editingPath, setEditingPath] = useState(false);
  const [pathInput, setPathInput]     = useState('');
  const inputRef  = useRef<HTMLInputElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const canBack    = historyIndex > 0;
  const canForward = historyIndex < history.length - 1;
  const canUp      = currentPath !== '/' && currentPath !== '';
  const parts      = pathParts(currentPath);

  const handleAddressClick = () => {
    setPathInput(currentPath);
    setEditingPath(true);
    setTimeout(() => inputRef.current?.select(), 20);
  };

  const handlePathSubmit = () => {
    const val = pathInput.trim();
    setEditingPath(false);
    if (val && val !== currentPath) useAppStore.getState().navigate(val);
  };

  const handlePathKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter')  handlePathSubmit();
    if (e.key === 'Escape') setEditingPath(false);
  };

  const navigateToPart = (index: number) => {
    const path = '/' + parts.slice(0, index + 1).join('/');
    useAppStore.getState().navigate(path);
  };

  // Expose search focus for '/' shortcut from App
  (window as any).__focusSearch = () => {
    searchRef.current?.focus();
    searchRef.current?.select();
  };

  return (
    <div className="toolbar">
      {/* Nav buttons */}
      <div className="toolbar-nav">
        <button className="nav-btn" onClick={goBack}    disabled={!canBack}    title="Back (Alt+←)">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/></svg>
        </button>
        <button className="nav-btn" onClick={goForward} disabled={!canForward} title="Forward (Alt+→)">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M12 4l-1.41 1.41L16.17 11H4v2h12.17l-5.58 5.59L12 20l8-8z"/></svg>
        </button>
        <button className="nav-btn" onClick={goUp}      disabled={!canUp}      title="Up (Alt+↑)">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M4 12l1.41 1.41L11 7.83V20h2V7.83l5.58 5.59L20 12l-8-8-8 8z"/></svg>
        </button>
        <button className="nav-btn" onClick={refresh} title="Refresh (F5)">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M17.65 6.35A7.96 7.96 0 0012 4C7.58 4 4 7.58 4 12s3.58 8 8 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0112 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>
        </button>
        <button
          className="nav-btn"
          onClick={() => void undo()}
          disabled={!canUndo}
          title={undoLabel ? `Undo ${undoLabel} (⌘Z)` : 'Nothing to undo'}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M12.5 8c-2.65 0-5.05.99-6.9 2.6L2 7v9h9l-3.62-3.62c1.39-1.16 3.16-1.88 5.12-1.88 3.54 0 6.55 2.31 7.6 5.5l2.37-.78C21.08 11.03 17.15 8 12.5 8z"/></svg>
        </button>
        <button
          className="nav-btn"
          onClick={() => void redo()}
          disabled={!canRedo}
          title={redoLabel ? `Redo ${redoLabel} (⌘⇧Z)` : 'Nothing to redo'}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M18.4 10.6C16.55 8.99 14.15 8 11.5 8c-4.65 0-8.58 3.03-9.96 7.22L3.9 16c1.05-3.19 4.05-5.5 7.6-5.5 1.95 0 3.73.72 5.12 1.88L13 16h9V7l-3.6 3.6z"/></svg>
        </button>
      </div>

      <div className="toolbar-separator" />

      {/* Address bar */}
      <div className="address-bar" onClick={!editingPath ? handleAddressClick : undefined}>
        {editingPath ? (
          <input
            ref={inputRef}
            className="address-input visible"
            value={pathInput}
            onChange={e => setPathInput(e.target.value)}
            onKeyDown={handlePathKeyDown}
            onBlur={handlePathSubmit}
            spellCheck={false}
          />
        ) : (
          <div className="breadcrumbs">
            <span
              className={`breadcrumb-item${dropTarget?.kind === 'dir' && dropTarget.path === '/' ? ' drop-target' : ''}`}
              data-drop-path="/"
              onClick={e => { e.stopPropagation(); useAppStore.getState().navigate('/'); }}
            >/</span>
            {parts.map((part, i) => {
              const partPath = '/' + parts.slice(0, i + 1).join('/');
              return (
                <span key={i} style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                  <span className="breadcrumb-sep">›</span>
                  <span
                    className={`breadcrumb-item${dropTarget?.kind === 'dir' && dropTarget.path === partPath ? ' drop-target' : ''}`}
                    data-drop-path={partPath}
                    onClick={e => { e.stopPropagation(); navigateToPart(i); }}
                  >
                    {part}
                  </span>
                </span>
              );
            })}
          </div>
        )}
      </div>

      <div className="toolbar-separator" />

      {/* Hidden files toggle */}
      <button
        className="nav-btn"
        onClick={toggleHidden}
        title={showHidden ? 'Hide hidden files' : 'Show hidden files (⌘.)'}
        style={{ color: showHidden ? 'var(--accent)' : undefined }}
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
          {showHidden
            ? <path d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z"/>
            : <path d="M12 7c2.76 0 5 2.24 5 5 0 .65-.13 1.26-.36 1.83l2.92 2.92c1.51-1.26 2.7-2.89 3.43-4.75-1.73-4.39-6-7.5-11-7.5-1.4 0-2.74.25-3.98.7l2.16 2.16C10.74 7.13 11.35 7 12 7zM2 4.27l2.28 2.28.46.46A11.804 11.804 0 001 12c1.73 4.39 6 7.5 11 7.5 1.55 0 3.03-.3 4.38-.84l.42.42L19.73 22 21 20.73 3.27 3 2 4.27zM7.53 9.8l1.55 1.55c-.05.21-.08.43-.08.65 0 1.66 1.34 3 3 3 .22 0 .44-.03.65-.08l1.55 1.55c-.67.33-1.41.53-2.2.53-2.76 0-5-2.24-5-5 0-.79.2-1.53.53-2.2zm4.31-.78l3.15 3.15.02-.16c0-1.66-1.34-3-3-3l-.17.01z"/>
          }
        </svg>
      </button>

      {/* View mode toggles */}
      <div className="view-toggle">
        <button
          className={`view-btn ${viewMode === 'details' ? 'active' : ''}`}
          onClick={() => setViewMode('details')}
          title="Details view"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
            <path d="M3 13h2v-2H3v2zm0 4h2v-2H3v2zm0-8h2V7H3v2zm4 4h14v-2H7v2zm0 4h14v-2H7v2zM7 7v2h14V7H7z"/>
          </svg>
        </button>
        <button
          className={`view-btn ${viewMode === 'icons' ? 'active' : ''}`}
          onClick={() => setViewMode('icons')}
          title="Icon view"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
            <path d="M4 8h4V4H4v4zm6 12h4v-4h-4v4zm-6 0h4v-4H4v4zm0-6h4v-4H4v4zm6 0h4v-4h-4v4zm6-10v4h4V4h-4zm-6 4h4V4h-4v4zm6 6h4v-4h-4v4zm0 6h4v-4h-4v4z"/>
          </svg>
        </button>
        <button
          className={`view-btn ${viewMode === 'list' ? 'active' : ''}`}
          onClick={() => setViewMode('list')}
          title="List view"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
            <path d="M3 9h2V7H3v2zm0 4h2v-2H3v2zm0 4h2v-2H3v2zm4-8h11V7H7v2zm0 4h11v-2H7v2zm0 4h11v-2H7v2z"/>
          </svg>
        </button>
      </div>

      {/* Group By — details view only, like Explorer's arrange menu */}
      <select
        className="group-by-select"
        title="Group items by (details view)"
        value={groupBy}
        onChange={e => setGroupBy(e.target.value as GroupBy)}
      >
        <option value="none">No grouping</option>
        <option value="kind">Group: Kind</option>
        <option value="date">Group: Date</option>
        <option value="size">Group: Size</option>
        <option value="name">Group: Name</option>
      </select>

      {/* Git panel — branch chip inside the button when in a repo */}
      <button
        className={`nav-btn git-panel-btn${gitPanelOpen ? ' active' : ''}`}
        onClick={() => toggleGitPanel()}
        title={gitRoot ? 'Git panel (⌘⇧G)' : 'Git panel — not a repository'}
        aria-pressed={gitPanelOpen}
        style={{ color: gitPanelOpen ? 'var(--accent)' : undefined }}
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
          <circle cx="6" cy="5" r="2.2" />
          <circle cx="6" cy="19" r="2.2" />
          <circle cx="18" cy="8" r="2.2" />
          <path d="M6 7.4v9.2M18 10.2c0 3.5-2.8 4.8-6.2 4.8" fill="none" stroke="currentColor" strokeWidth="1.6" />
        </svg>
        {gitRoot && (
          <span className="git-branch-label">
            {gitDetached ? 'detached' : gitBranch}
            {gitAhead > 0 && `↑${gitAhead}`}
            {gitBehind > 0 && `↓${gitBehind}`}
          </span>
        )}
      </button>

      {/* Agent / terminal launcher */}
      <div className="agent-anchor">
        <button
          className={`nav-btn${agentMenuOpen ? ' active' : ''}`}
          onClick={() => setAgentMenuOpen(!agentMenuOpen)}
          title="Run agent or open terminal here"
          aria-pressed={agentMenuOpen}
          style={{ color: agentMenuOpen ? 'var(--accent)' : undefined }}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M4 17l6-6-6-6" />
            <path d="M12 19h8" />
          </svg>
        </button>
        <AgentMenu />
      </div>

      {/* Preview panel toggle */}
      <button
        className="nav-btn"
        onClick={togglePreview}
        title={previewOpen ? 'Hide preview (Space)' : 'Show preview (Space)'}
        aria-pressed={previewOpen}
        style={{ color: previewOpen ? 'var(--accent)' : undefined }}
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <line x1="14" y1="4" x2="14" y2="20" />
        </svg>
      </button>

      {/* Search */}
      <div className="search-wrap">
        <svg className="search-icon" width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
          <path d="M15.5 14h-.79l-.28-.27A6.471 6.471 0 0016 9.5 6.5 6.5 0 109.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/>
        </svg>
        <input
          ref={searchRef}
          className="search-input"
          placeholder="Search"
          value={searchQuery}
          onChange={e => setSearchQuery(e.target.value)}
          onKeyDown={e => { if (e.key === 'Escape') { setSearchQuery(''); searchRef.current?.blur(); } }}
          spellCheck={false}
        />
        {searchQuery && (
          <button
            onClick={() => setSearchQuery('')}
            style={{ color: 'var(--text-muted)', display: 'flex', alignItems: 'center', flexShrink: 0, fontSize: 12 }}
            title="Clear search (Esc)"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
              <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/>
            </svg>
          </button>
        )}
      </div>
    </div>
  );
}
