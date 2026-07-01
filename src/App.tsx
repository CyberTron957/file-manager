import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from './store';
import { Sidebar }    from './components/Sidebar';
import { Toolbar }    from './components/Toolbar';
import { FileList }   from './components/FileList';
import { StatusBar }  from './components/StatusBar';
import './styles/index.css';

export default function App() {
  const { navigate, loadQuickLocations } = useAppStore();
  const [sidebarWidth, setSidebarWidth] = useState(220);
  const isDragging = useRef(false);
  const dragStart  = useRef({ x: 0, w: 0 });
  const handleRef  = useRef<HTMLDivElement>(null);

  // Boot: load quick locations and navigate to home
  useEffect(() => {
    async function boot() {
      await loadQuickLocations();
      const home: string = await invoke('get_home_dir');
      await navigate(home);
    }
    boot();
  }, []);

  // Keyboard shortcuts
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      const { goBack, goForward, goUp, refresh } = useAppStore.getState();

      if (e.key === 'F5' || (e.metaKey && e.key === 'r')) { e.preventDefault(); refresh(); }
      if (e.altKey && e.key === 'ArrowLeft')  { e.preventDefault(); goBack(); }
      if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); goForward(); }
      if ((e.metaKey || e.altKey) && e.key === 'ArrowUp') { e.preventDefault(); goUp(); }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);

  // Sidebar resize
  const onResizeMouseDown = (e: React.MouseEvent) => {
    isDragging.current = true;
    dragStart.current  = { x: e.clientX, w: sidebarWidth };
    handleRef.current?.classList.add('dragging');
    document.body.style.cursor    = 'col-resize';
    document.body.style.userSelect = 'none';
  };

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!isDragging.current) return;
      const delta = e.clientX - dragStart.current.x;
      const newW  = Math.max(140, Math.min(380, dragStart.current.w + delta));
      setSidebarWidth(newW);
    };
    const onUp = () => {
      if (isDragging.current) {
        isDragging.current = false;
        handleRef.current?.classList.remove('dragging');
        document.body.style.cursor    = '';
        document.body.style.userSelect = '';
      }
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    return () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
  }, []);

  return (
    <div className="app-shell">
      <Toolbar />
      <div className="main-layout">
        <Sidebar sidebarWidth={sidebarWidth} />
        <div
          ref={handleRef}
          className="resize-handle"
          onMouseDown={onResizeMouseDown}
        />
        <div className="content-pane">
          <FileList />
        </div>
      </div>
      <StatusBar />
    </div>
  );
}
