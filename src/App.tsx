import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from './store';
import { Sidebar }          from './components/Sidebar';
import { Toolbar }          from './components/Toolbar';
import { FileList }         from './components/FileList';
import { StatusBar }        from './components/StatusBar';
import { ContextMenu }      from './components/ContextMenu';
import { ToastContainer }   from './components/Toast';
import { PropertiesPanel }  from './components/PropertiesPanel';
import './styles/index.css';

// ── New-item dialog modal ─────────────────────────────────

function NewItemModal({ type, onCommit, onCancel }: {
  type: 'folder' | 'file';
  onCommit: (name: string) => void;
  onCancel: () => void;
}) {
  const defaultName = type === 'folder' ? 'New Folder' : 'New File.txt';
  const [val, setVal] = useState(defaultName);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.focus();
      const extIdx = defaultName.lastIndexOf('.');
      inputRef.current.setSelectionRange(0, extIdx > 0 ? extIdx : defaultName.length);
    }
  }, []);

  const commit = () => { const t = val.trim(); if (t) onCommit(t); else onCancel(); };

  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal" onClick={e => e.stopPropagation()}>
        <div className="modal-title">{type === 'folder' ? '📁 New Folder' : '📄 New File'}</div>
        <input
          ref={inputRef}
          className="modal-input"
          value={val}
          onChange={e => setVal(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') onCancel(); }}
          spellCheck={false}
          placeholder={defaultName}
        />
        <div className="modal-actions">
          <button className="btn btn-ghost" onClick={onCancel}>Cancel</button>
          <button className="btn btn-primary" onClick={commit}>Create</button>
        </div>
      </div>
    </div>
  );
}

// ── App root ─────────────────────────────────────────────

export default function App() {
  const {
    navigate, loadQuickLocations,
    goBack, goForward, goUp, refresh,
    copySelected, cutSelected, paste,
    trashSelected, selectAll,
    openSelected, openProperties, closeProperties,
    setRenaming, selected,
    showHidden, toggleHidden,
    propertiesPath,
    createFolder, createFile,
    setContextMenu,
  } = useAppStore();

  const [sidebarWidth, setSidebarWidth] = useState(220);
  const [newItemModal, setNewItemModal] = useState<'folder' | 'file' | null>(null);
  const isDragging  = useRef(false);
  const dragStart   = useRef({ x: 0, w: 0 });
  const handleRef   = useRef<HTMLDivElement>(null);

  // Boot
  useEffect(() => {
    async function boot() {
      await loadQuickLocations();
      const home: string = await invoke('get_home_dir');
      await navigate(home);
    }
    boot();
  }, []);

  // Global keyboard shortcuts
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      const inInput = tag === 'INPUT' || tag === 'TEXTAREA';

      // '/' or Cmd+F → focus search
      if (!inInput && (e.key === '/' || (e.key === 'f' && (e.metaKey || e.ctrlKey)))) {
        e.preventDefault();
        (window as any).__focusSearch?.();
        return;
      }

      // Escape → close context menu / properties
      if (e.key === 'Escape') {
        setContextMenu(null);
        return;
      }

      if (inInput) return; // Don't trigger below shortcuts while typing

      // Navigation
      if (e.altKey && e.key === 'ArrowLeft')  { e.preventDefault(); goBack(); return; }
      if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); goForward(); return; }
      if (e.altKey && e.key === 'ArrowUp')    { e.preventDefault(); goUp(); return; }
      if ((e.key === 'F5') || (e.metaKey && e.key === 'r')) { e.preventDefault(); refresh(); return; }

      // Clipboard
      if (e.metaKey && e.key === 'c') { e.preventDefault(); copySelected(); return; }
      if (e.metaKey && e.key === 'x') { e.preventDefault(); cutSelected(); return; }
      if (e.metaKey && e.key === 'v') { e.preventDefault(); paste(); return; }

      // Selection
      if (e.metaKey && e.key === 'a') { e.preventDefault(); selectAll(); return; }

      // Open
      if (e.key === 'Enter') { e.preventDefault(); openSelected(); return; }

      // Rename
      if (e.key === 'F2') {
        e.preventDefault();
        const p = [...selected][0];
        if (p) setRenaming(p);
        return;
      }

      // Delete to Trash
      if (e.key === 'Delete' || (e.metaKey && e.key === 'Backspace')) {
        e.preventDefault();
        trashSelected();
        return;
      }

      // New Folder / New File
      if (e.metaKey && e.shiftKey && (e.code === 'KeyN' || e.key === 'N' || e.key === 'n')) { e.preventDefault(); setNewItemModal('folder'); return; }
      if (e.metaKey && e.altKey  && (e.code === 'KeyN' || e.key === 'N' || e.key === 'n'))  { e.preventDefault(); setNewItemModal('file'); return; }

      // Toggle hidden files
      if (e.metaKey && e.key === '.') { e.preventDefault(); toggleHidden(); return; }

      // Properties
      if (e.metaKey && e.key === 'i') {
        e.preventDefault();
        if (propertiesPath) { closeProperties(); return; }
        const p = [...selected][0];
        if (p) openProperties(p);
        return;
      }
    };

    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [selected, propertiesPath, showHidden]);

  // Sidebar resize drag
  const onResizeMouseDown = (e: React.MouseEvent) => {
    isDragging.current = true;
    dragStart.current  = { x: e.clientX, w: sidebarWidth };
    handleRef.current?.classList.add('dragging');
    document.body.style.cursor     = 'col-resize';
    document.body.style.userSelect = 'none';
  };

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!isDragging.current) return;
      const delta = e.clientX - dragStart.current.x;
      setSidebarWidth(Math.max(140, Math.min(380, dragStart.current.w + delta)));
    };
    const onUp = () => {
      if (isDragging.current) {
        isDragging.current = false;
        handleRef.current?.classList.remove('dragging');
        document.body.style.cursor     = '';
        document.body.style.userSelect = '';
      }
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup',  onUp);
    return () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup',  onUp);
    };
  }, []);

  return (
    <div className="app-shell">
      <Toolbar />

      <div className="main-layout">
        <Sidebar sidebarWidth={sidebarWidth} />
        <div ref={handleRef} className="resize-handle" onMouseDown={onResizeMouseDown} />
        <div className="content-pane">
          <FileList />
        </div>
      </div>

      <StatusBar />

      {/* Overlays */}
      <ContextMenu />
      <ToastContainer />
      <PropertiesPanel />

      {/* New item modal */}
      {newItemModal && (
        <NewItemModal
          type={newItemModal}
          onCommit={name => {
            if (newItemModal === 'folder') createFolder(name);
            else createFile(name);
            setNewItemModal(null);
          }}
          onCancel={() => setNewItemModal(null)}
        />
      )}
    </div>
  );
}
