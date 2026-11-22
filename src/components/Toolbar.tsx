import { useRef, useState } from 'react';
import { useAppStore } from '../store';
import { AgentMenu } from './AgentMenu';
import type { GroupBy } from '../types';

/** Folder name used as the Finder-style window title. */
function dirTitle(path: string): string {
  if (!path || path === '/') return 'Macintosh HD';
  const parts = path.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? '/';
}

export function Toolbar() {
  const {
    currentPath, history, historyIndex,
    goBack, goForward, goUp, refresh,
    showHidden, toggleHidden,
    viewMode, setViewMode,
    searchQuery, setSearchQuery,
    previewOpen, togglePreview,
    canUndo, canRedo, undoLabel, redoLabel, undo, redo,
    groupBy, setGroupBy,
    gitRoot, gitBranch, gitAhead, gitBehind, gitDetached, gitPanelOpen,
    toggleGitPanel, agentMenuOpen, setAgentMenuOpen,
  } = useAppStore();

  const [editingPath, setEditingPath] = useState(false);
  const [pathInput, setPathInput]     = useState('');
  const inputRef  = useRef<HTMLInputElement>(null);
  const titleRef  = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const canBack    = historyIndex > 0;
  const canForward = historyIndex < history.length - 1;
  const canUp      = currentPath !== '/' && currentPath !== '';

  const handleTitleClick = () => {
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
    if (e.key === 'Escape') {
      // Swallow it so the window doesn't also clear the selection, and put
      // focus back on the title rather than dropping it on <body>.
      e.stopPropagation();
      setEditingPath(false);
      setTimeout(() => titleRef.current?.focus(), 0);
    }
  };

  // ⌘L — "go to location", the browser-standard way to type a path.
  (window as any).__editPath = handleTitleClick;

  // Expose search focus for '/' shortcut from App
  (window as any).__focusSearch = () => {
    searchRef.current?.focus();
    searchRef.current?.select();
  };

  return (
    // The toolbar is the title bar (overlay style): its empty areas drag
    // the window and double-click zooms it. WKWebView ignores
    // -webkit-app-region, so Tauri's attribute does the work — on the bare
    // toolbar and spacer only, never on the controls.
    <div className="toolbar" data-tauri-drag-region>
      {/* Nav buttons — Finder-style chevron cluster */}
      <div className="toolbar-nav" role="group" aria-label="Navigation">
        <button className="nav-btn" onClick={goBack}    disabled={!canBack}    title="Back (⌘[)" aria-label="Back">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M15 5l-7 7 7 7"/></svg>
        </button>
        <button className="nav-btn" onClick={goForward} disabled={!canForward} title="Forward (⌘])" aria-label="Forward">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M9 5l7 7-7 7"/></svg>
        </button>
        <button className="nav-btn" onClick={goUp}      disabled={!canUp}      title="Enclosing folder (⌘↑)" aria-label="Enclosing folder">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M5 15l7-7 7 7"/></svg>
        </button>
      </div>

      {/* Window title — click to type a path, like Finder's proxy title */}
      {editingPath ? (
        <input
          ref={inputRef}
          className="toolbar-title-input"
          value={pathInput}
          onChange={e => setPathInput(e.target.value)}
          onKeyDown={handlePathKeyDown}
          onBlur={handlePathSubmit}
          spellCheck={false}
          aria-label="Go to folder path"
        />
      ) : (
        <button
          ref={titleRef}
          type="button"
          className="toolbar-title"
          onClick={handleTitleClick}
          title={`${currentPath} — click to edit (⌘L)`}
          aria-label={`${dirTitle(currentPath)} — edit path`}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="var(--color-folder)" aria-hidden="true">
            <path d="M10 4H4c-1.11 0-2 .89-2 2v12c0 1.11.89 2 2 2h16c1.11 0 2-.89 2-2V8c0-1.11-.89-2-2-2h-8l-2-2z"/>
          </svg>
          <span className="toolbar-title-name">{dirTitle(currentPath)}</span>
        </button>
      )}

      {/* Branch chip sits with the title (left-aligned) rather than inside the
          right-hand button group, so entering a repo doesn't shove the view
          toggles ~70px sideways. */}
      {gitRoot && !editingPath && (
        <button
          className={`toolbar-branch${gitPanelOpen ? ' active' : ''}`}
          onClick={() => toggleGitPanel()}
          title="Git panel (⌘⇧G)"
          aria-label={`Branch ${gitDetached ? 'detached' : gitBranch}${gitAhead ? `, ${gitAhead} ahead` : ''}${gitBehind ? `, ${gitBehind} behind` : ''} — git panel`}
          aria-pressed={gitPanelOpen}
        >
          <span className="git-branch-label">
            {gitDetached ? 'detached' : gitBranch}
            {gitAhead > 0 && `↑${gitAhead}`}
            {gitBehind > 0 && `↓${gitBehind}`}
          </span>
        </button>
      )}

      <div className="toolbar-spacer" data-tauri-drag-region />

      {/* View mode toggles */}
      <div className="view-toggle" role="group" aria-label="View">
        <button
          className={`view-btn ${viewMode === 'details' ? 'active' : ''}`}
          onClick={() => setViewMode('details')}
          title="as List (columns)"
          aria-label="List"
          aria-pressed={viewMode === 'details'}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
            <path d="M3 5h18v2H3V5zm0 6h18v2H3v-2zm0 6h18v2H3v-2z"/>
          </svg>
        </button>
        <button
          className={`view-btn ${viewMode === 'icons' ? 'active' : ''}`}
          onClick={() => setViewMode('icons')}
          title="as Icons"
          aria-label="Icons"
          aria-pressed={viewMode === 'icons'}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
            <path d="M4 4h6v6H4V4zm10 0h6v6h-6V4zM4 14h6v6H4v-6zm10 0h6v6h-6v-6z"/>
          </svg>
        </button>
        <button
          className={`view-btn ${viewMode === 'list' ? 'active' : ''}`}
          onClick={() => setViewMode('list')}
          title="Compact list"
          aria-label="Compact list"
          aria-pressed={viewMode === 'list'}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
            <path d="M3 6h4v4H3V6zm6 0h12v4H9V6zM3 14h4v4H3v-4zm6 0h12v4H9v-4z"/>
          </svg>
        </button>
      </div>

      <div className="toolbar-actions">
        {/* Hidden files toggle */}
        <button
          className="nav-btn tb-opt-2"
          onClick={toggleHidden}
          title={showHidden ? 'Hide hidden files (⌘⇧.)' : 'Show hidden files (⌘⇧.)'}
          aria-label="Show hidden files"
          aria-pressed={showHidden}
          style={{ color: showHidden ? 'var(--accent)' : undefined }}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
            {showHidden
              ? <path d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z"/>
              : <path d="M12 7c2.76 0 5 2.24 5 5 0 .65-.13 1.26-.36 1.83l2.92 2.92c1.51-1.26 2.7-2.89 3.43-4.75-1.73-4.39-6-7.5-11-7.5-1.4 0-2.74.25-3.98.7l2.16 2.16C10.74 7.13 11.35 7 12 7zM2 4.27l2.28 2.28.46.46A11.804 11.804 0 001 12c1.73 4.39 6 7.5 11 7.5 1.55 0 3.03-.3 4.38-.84l.42.42L19.73 22 21 20.73 3.27 3 2 4.27zM7.53 9.8l1.55 1.55c-.05.21-.08.43-.08.65 0 1.66 1.34 3 3 3 .22 0 .44-.03.65-.08l1.55 1.55c-.67.33-1.41.53-2.2.53-2.76 0-5-2.24-5-5 0-.79.2-1.53.53-2.2zm4.31-.78l3.15 3.15.02-.16c0-1.66-1.34-3-3-3l-.17.01z"/>
            }
          </svg>
        </button>

        <button className="nav-btn tb-opt-2" onClick={() => void refresh({ force: true })} title="Refresh (⌘R)" aria-label="Refresh">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 11A8.1 8.1 0 0 0 4.5 9M4 5v4h4M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4"/></svg>
        </button>

        <button
          className="nav-btn tb-opt-1"
          onClick={() => void undo()}
          disabled={!canUndo}
          title={undoLabel ? `Undo ${undoLabel} (⌘Z)` : 'Nothing to undo'}
          aria-label={undoLabel ? `Undo ${undoLabel}` : 'Undo'}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>
        </button>
        <button
          className="nav-btn tb-opt-1"
          onClick={() => void redo()}
          disabled={!canRedo}
          title={redoLabel ? `Redo ${redoLabel} (⌘⇧Z)` : 'Nothing to redo'}
          aria-label={redoLabel ? `Redo ${redoLabel}` : 'Redo'}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 14l5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/></svg>
        </button>

        {/* Git panel — branch chip inside the button when in a repo */}
        <button
          className={`nav-btn git-panel-btn${gitPanelOpen ? ' active' : ''}`}
          onClick={() => toggleGitPanel()}
          title={gitRoot ? 'Git panel (⌘⇧G)' : 'Git panel — not a repository'}
          aria-label="Git panel"
          aria-pressed={gitPanelOpen}
          style={{ color: gitPanelOpen ? 'var(--accent)' : undefined }}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
            <circle cx="6" cy="5" r="2.2" />
            <circle cx="6" cy="19" r="2.2" />
            <circle cx="18" cy="8" r="2.2" />
            <path d="M6 7.4v9.2M18 10.2c0 3.5-2.8 4.8-6.2 4.8" fill="none" stroke="currentColor" strokeWidth="1.6" />
          </svg>
        </button>

        {/* Agent / terminal launcher */}
        <div className="agent-anchor">
          <button
            className={`nav-btn${agentMenuOpen ? ' active' : ''}`}
            onClick={() => setAgentMenuOpen(!agentMenuOpen)}
            title="Run agent or open terminal here"
            aria-label="Run agent or open terminal here"
            aria-haspopup="menu"
            aria-expanded={agentMenuOpen}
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
          aria-label="Preview"
          aria-pressed={previewOpen}
          style={{ color: previewOpen ? 'var(--accent)' : undefined }}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <line x1="14" y1="4" x2="14" y2="20" />
          </svg>
        </button>

        {/* Group By — details view only */}
        {/* Grouping only exists in the columns view; elsewhere the control
            would silently do nothing, so it says so and stands down. */}
        <select
          className="group-by-select"
          title={viewMode === 'details' ? 'Group items by' : 'Grouping is available in List view'}
          aria-label="Group items by"
          disabled={viewMode !== 'details'}
          value={viewMode === 'details' ? groupBy : 'none'}
          onChange={e => setGroupBy(e.target.value as GroupBy)}
        >
          <option value="none">No grouping</option>
          <option value="kind">Group: Kind</option>
          <option value="date">Group: Date</option>
          <option value="size">Group: Size</option>
          <option value="name">Group: Name</option>
        </select>
      </div>

      {/* Search */}
      <div className="search-wrap" role="search">
        <svg className="search-icon" width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M15.5 14h-.79l-.28-.27A6.471 6.471 0 0016 9.5 6.5 6.5 0 109.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/>
        </svg>
        <input
          ref={searchRef}
          className="search-input"
          type="search"
          placeholder="Search"
          aria-label={`Search in ${dirTitle(currentPath)}`}
          title="Filter this folder by name (/ or ⌘F)"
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
            aria-label="Clear search"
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
