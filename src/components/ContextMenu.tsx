import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../store';
import { isArchiveName, archiveSplit } from '../utils';
import { annotateMenu, useMenuKeyboard } from '../hooks/useMenuKeyboard';
import type { GroupBy, SortCol } from '../types';
import { AppIcon, appLabels, useAppsFor } from './OpenWith';

// Glyphs shared by several rows (Material-style 24×24 paths, like the rest).
const TERMINAL_ICON = 'M20 4H4a2 2 0 00-2 2v12a2 2 0 002 2h16a2 2 0 002-2V6a2 2 0 00-2-2zm0 14H4V8h16v10zm-2-1h-6v-2h6v2zM7.5 17l-1.41-1.41L8.67 13l-2.59-2.59L7.5 9l4 4-4 4z';
const AGENT_ICON = 'M12 2l1.5 4.5L18 8l-4.5 1.5L12 14l-1.5-4.5L6 8l4.5-1.5L12 2zm6 10l.9 2.6 2.6.9-2.6.9-.9 2.6-.9-2.6-2.6-.9 2.6-.9.9-2.6zM6 14l.7 2.1 2.1.7-2.1.7L6 19.6l-.7-2.1-2.1-.7 2.1-.7L6 14z';
const OPEN_WITH_ICON = 'M4 8h4V4H4v4zm6 12h4v-4h-4v4zm-6 0h4v-4H4v4zm0-6h4v-4H4v4zm6 0h4v-4h-4v4zm6-10v4h4V4h-4zm-6 4h4V4h-4v4zm6 6h4v-4h-4v4zm0 6h4v-4h-4v4z';
const TOOLS_ICON = 'M22.7 19l-9.1-9.1c.9-2.3.4-5-1.5-6.9-2-2-5-2.4-7.4-1.3L9 6 6 9 1.6 4.7C.4 7.1.9 10.1 2.9 12.1c1.9 1.9 4.6 2.4 6.9 1.5l9.1 9.1c.4.4 1 .4 1.4 0l2.3-2.3c.5-.4.5-1.1.1-1.4z';

/**
 * A row that flies out a submenu beside itself (hover or click), flipped to
 * the left near the window's right edge and clamped vertically. It renders
 * through a portal: the menu's backdrop-filter and scroll overflow would
 * otherwise contain and clip a fixed-position child.
 */
function Submenu({ label, icon, children }: {
  label: string;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const subRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<number | undefined>(undefined);

  const show = () => { window.clearTimeout(closeTimer.current); setOpen(true); };
  // A short grace period lets the pointer cross the gap into the submenu.
  const hide = () => {
    window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => setOpen(false), 180);
  };
  useEffect(() => () => window.clearTimeout(closeTimer.current), []);
  useLayoutEffect(() => { if (open) annotateMenu(subRef.current, label); });

  useLayoutEffect(() => {
    if (!open || !rowRef.current || !subRef.current) { setPos(null); return; }
    const r = rowRef.current.getBoundingClientRect();
    const w = subRef.current.offsetWidth;
    const h = subRef.current.offsetHeight;
    let left = r.right + 2;
    if (left + w > window.innerWidth - 8) left = Math.max(8, r.left - w - 2);
    const top = Math.max(8, Math.min(r.top - 6, window.innerHeight - h - 8));
    setPos({ left, top });
  }, [open]);

  return (
    <div
      ref={rowRef}
      className={`ctx-item ctx-submenu-row${open ? ' open' : ''}`}
      role="menuitem"
      aria-haspopup="menu"
      aria-expanded={open}
      onMouseEnter={show}
      onMouseLeave={hide}
      onClick={show}
    >
      <span className="ctx-item-icon">{icon}</span>
      {label}
      <span className="ctx-shortcut ctx-chevron">›</span>
      {open && createPortal(
        <div
          ref={subRef}
          className="context-menu ctx-submenu"
          role="menu"
          onMouseEnter={show}
          onMouseLeave={hide}
          onContextMenu={e => e.preventDefault()}
          onKeyDown={e => {
            // ← steps back out to the row that opened this submenu.
            if (e.key !== 'ArrowLeft') return;
            e.preventDefault();
            e.stopPropagation();
            setOpen(false);
            rowRef.current?.focus({ preventScroll: true });
          }}
          style={pos
            ? { left: pos.left, top: pos.top, maxHeight: window.innerHeight - 16, overflowY: 'auto' }
            : { left: 0, top: 0, visibility: 'hidden' }}
        >
          {children}
        </div>,
        document.body,
      )}
    </div>
  );
}

export function ContextMenu() {
  const {
    contextMenu, setContextMenu, selected, entries,
    clipboard,
    openSelected, openInTerminal, copySelected, cutSelected, paste,
    trashSelected, setRenaming, openProperties, pinToSidebar, currentPath,
    sortCol, sortDir, setSortCol, foldersFirst, toggleFoldersFirst, density, setDensity,
    viewMode, resetColumnWidths,
    extractArchive, newTab, groupBy, setGroupBy,
    agentProfiles, launchAgent, profileInstalled,
    openToolModal, pdfMerge, pdfRotate, pdfToImages, imagesToPdf, openDupes,
    ocrExtract, ocrSearchable, removeBackground, ensureMediaTools,
    sanitizeFile, shareFiles, ensureAiAgents,
  } = useAppStore();

  const menuRef = useRef<HTMLDivElement>(null);
  const [menuSize, setMenuSize] = useState({ w: 0, h: 0 });

  // Open With looks up apps for the right-clicked file as soon as the menu
  // opens, so the submenu is filled by the time the pointer reaches it.
  // Folders and archive members (no real file to hand over) get no submenu.
  const openWithPath = (() => {
    const t = contextMenu?.targetPath;
    if (!t || archiveSplit(t)?.inner) return null;
    const e = entries.find(x => x.path === t);
    return e && !e.is_dir ? e.path : null;
  })();
  const apps = useAppsFor(openWithPath);
  useMenuKeyboard(menuRef, Boolean(contextMenu), {
    focusFirst: contextMenu?.keyboard,
    label: contextMenu?.targetPath ? 'Item actions' : 'Folder actions',
  });

  // Measure once mounted — item count varies a lot per target, so the
  // clamp below keys off the real size instead of a guess. offsetWidth/
  // offsetHeight ignore the ctx-appear transform; getBoundingClientRect
  // reads the mid-animation scale(0.96) and under-measures, which leaves
  // the settled menu hanging below the window's bottom edge.
  useLayoutEffect(() => {
    if (!contextMenu || !menuRef.current) return;
    const w = menuRef.current.offsetWidth;
    const h = menuRef.current.offsetHeight;
    setMenuSize(s => (s.w === w && s.h === h ? s : { w, h }));
  });

  // Close on click outside or Escape
  useEffect(() => {
    if (!contextMenu) return;
    // Escape only closes the menu — stop it here so the window's handler
    // doesn't also treat it as "clear the selection".
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setContextMenu(null);
    };
    const onDown = (e: MouseEvent) => {
      // The Tools submenu is portalled out of the menu's DOM subtree.
      const inSubmenu = (e.target as Element | null)?.closest?.('.ctx-submenu');
      if (menuRef.current && !menuRef.current.contains(e.target as Node) && !inSubmenu) {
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
  const targetIsArchive = Boolean(targetEntry && !targetEntry.is_dir && isArchiveName(targetEntry.name));
  const singleSelected = selected.size === 1;
  // Virtual archive paths aren't writable directories — suppress file ops there.
  const insideArchive = archiveSplit(currentPath) !== null;

  // Tool actions operate on the effective selection — the right-clicked item
  // if it isn't part of the current selection.
  const IMG_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'tiff', 'tif', 'heic', 'heif', 'webp', 'avif']);
  const DOC_EXTS = new Set(['txt', 'md', 'markdown', 'html', 'htm', 'rtf', 'rtfd', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'odt', 'ods', 'odp', 'csv']);
  const MEDIA_EXTS = new Set(['mp4', 'mov', 'mkv', 'avi', 'webm', 'm4v', 'mp3', 'm4a', 'wav', 'flac', 'ogg', 'aac', 'wma', 'aiff', 'mts', 'm2ts', '3gp', 'mpg', 'mpeg', 'wmv', 'flv']);
  const selPaths = targetPath
    ? (selected.has(targetPath) ? [...selected] : [targetPath])
    : [...selected];
  const selEntries = selPaths
    .map(p => entries.find(e => e.path === p))
    .filter((e): e is NonNullable<typeof e> => Boolean(e));
  const files = selEntries.filter(e => !e.is_dir);
  const allImages = files.length > 0 && files.every(e => IMG_EXTS.has(e.ext));
  const pdfs = files.filter(e => e.ext === 'pdf');
  const allPdfs = files.length > 0 && pdfs.length === files.length;
  const convertible = files.filter(e => DOC_EXTS.has(e.ext) || IMG_EXTS.has(e.ext));

  // Clamp to viewport — cap height at the viewport minus margins and let
  // the CSS scroll the overflow (menus on small files can run 600px+).
  const maxH = window.innerHeight - 16;
  const effH = Math.min(menuSize.h || maxH, maxH);
  const effW = Math.max(menuSize.w || 228, 228);
  const style: React.CSSProperties = {
    left: Math.max(8, Math.min(x, window.innerWidth - effW - 8)),
    top:  Math.max(8, Math.min(y, window.innerHeight - effH - 8)),
    maxHeight: maxH,
    overflowY: 'auto',
  };

  const close = () => setContextMenu(null);

  const openWith = async (paths: string[], app: string) => {
    try {
      await invoke('open_with', { paths, app });
    } catch (e) {
      useAppStore.getState().addToast(`Couldn't open: ${String(e)}`, 'error');
    }
  };

  // The system's own "Choose Application" sheet for anything not listed.
  const openWithOther = async (paths: string[]) => {
    try {
      const app = await invoke<string | null>('choose_application');
      if (app) await openWith(paths, app);
    } catch (e) {
      useAppStore.getState().addToast(`Couldn't open: ${String(e)}`, 'error');
    }
  };

  const action = (fn: () => void) => () => { fn(); close(); };

  const Icon = ({ d }: { d: string }) => (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
      <path d={d} />
    </svg>
  );

  const Check = () => <Icon d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" />;

  const basename = (paths: Set<string>) =>
    [...paths][0]?.split('/').filter(Boolean).pop() ?? '';

  const SORT_OPTIONS: { col: SortCol; label: string }[] = [
    { col: 'name', label: 'Name' },
    { col: 'kind', label: 'Kind' },
    { col: 'added', label: 'Date Added' },
    { col: 'modified', label: 'Date Modified' },
    { col: 'created', label: 'Date Created' },
    { col: 'size', label: 'Size' },
  ];

  const GROUP_OPTIONS: { key: GroupBy; label: string }[] = [
    { key: 'none', label: 'None' },
    { key: 'kind', label: 'Kind' },
    { key: 'date', label: 'Date' },
    { key: 'size', label: 'Size' },
    { key: 'name', label: 'Name' },
  ];

  return (
    <div ref={menuRef} className="context-menu" style={style} onContextMenu={e => e.preventDefault()}>
      {targetPath ? (
        /* ── Item context menu ── */
        <>
          <div className="ctx-item" onClick={action(openSelected)}>
            <span className="ctx-item-icon">
              <Icon d="M10.09 15.59L11.5 17l5-5-5-5-1.41 1.41L12.67 11H3v2h9.67l-2.58 2.59zM19 3H5a2 2 0 00-2 2v4h2V5h14v14H5v-4H3v4a2 2 0 002 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2z" />
            </span>
            Open
            <span className="ctx-shortcut">↵</span>
          </div>

          {openWithPath && files.length > 0 && (
            <Submenu label="Open With" icon={<Icon d={OPEN_WITH_ICON} />}>
              {apps === null && <div className="ctx-item disabled">Loading…</div>}
              {apps?.length === 0 && <div className="ctx-item disabled">No apps found</div>}
              {apps && appLabels(apps).map((label, i) => (
                <Fragment key={apps[i].path}>
                  <div
                    className="ctx-item"
                    onClick={action(() => void openWith(files.map(f => f.path), apps[i].path))}
                  >
                    <span className="ctx-item-icon"><AppIcon path={apps[i].path} /></span>
                    <span className="ctx-item-label">{label}</span>
                    {apps[i].is_default && <span className="ctx-shortcut">default</span>}
                  </div>
                  {/* The default stands apart from the alternatives, as in Finder. */}
                  {apps[i].is_default && apps.length > 1 && <div className="ctx-separator" />}
                </Fragment>
              ))}
              <div className="ctx-separator" />
              <div className="ctx-item" onClick={action(() => void openWithOther(files.map(f => f.path)))}>
                <span className="ctx-item-icon" />
                Other…
              </div>
            </Submenu>
          )}

          {targetIsDir && (
            <div className="ctx-item" onClick={action(() => openInTerminal(targetPath))}>
              <span className="ctx-item-icon">
                <Icon d={TERMINAL_ICON} />
              </span>
              Open in Terminal
            </div>
          )}

          {/* Agents on real directories only — virtual archive paths would
              fail the terminal's cd. */}
          {targetIsDir && !insideArchive && archiveSplit(targetPath) === null &&
            agentProfiles.map(p => (
              <div
                key={p.id}
                className="ctx-item"
                onClick={action(() => void launchAgent(p.id, targetPath))}
                title={profileInstalled(p) ? p.command : `${p.command} (not installed)`}
              >
                <span className={`ctx-item-icon${profileInstalled(p) ? '' : ' ctx-icon-dim'}`}>
                  <Icon d={AGENT_ICON} />
                </span>
                Open {p.name} Here
              </div>
            ))}

          {(targetIsDir || targetIsArchive) && (
            <div className="ctx-item" onClick={action(() => void newTab(targetPath))}>
              <span className="ctx-item-icon">
                <Icon d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z" />
              </span>
              Open in New Tab
            </div>
          )}

          {/* Real dirs only — archive internals can't anchor a window. */}
          {targetIsDir && !insideArchive && archiveSplit(targetPath) === null && (
            <div className="ctx-item" onClick={action(() => void invoke('open_new_window', { path: targetPath }))}>
              <span className="ctx-item-icon">
                <Icon d="M19 19H5V5h7V3H5a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7h-2v7zM14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7z" />
              </span>
              Open in New Window
            </div>
          )}

          {singleSelected && targetIsArchive && (
            <>
              <div className="ctx-item" onClick={action(() => void extractArchive(targetPath))}>
                <span className="ctx-item-icon">
                  <Icon d="M20.55 5.22l-1.39-1.68A1.51 1.51 0 0018 3H6a1.5 1.5 0 00-1.16.54L3.45 5.22A1.68 1.68 0 003 6.35V19a2 2 0 002 2h14a2 2 0 002-2V6.35a1.68 1.68 0 00-.45-1.13zM6 5h12l1 1H5l1-1zM5 19V8h14v11H5z" />
                </span>
                Extract Here
              </div>
              <div className="ctx-item" onClick={action(() => openToolModal({ kind: 'archiveInfo', path: targetPath }))}>
                <span className="ctx-item-icon">
                  <Icon d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-6h2v6zm0-8h-2V7h2v2z" />
                </span>
                Inspect Contents…
              </div>
            </>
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

          {!insideArchive && (
            <div className="ctx-item" onClick={action(() => openToolModal({ kind: 'compress', paths: selPaths }))}>
              <span className="ctx-item-icon">
                <Icon d="M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm-2 6h-3v3h-2v-3h-3v-2h3V9h2v3h3v2z" />
              </span>
              Compress {selected.size > 1 ? `${selected.size} Items` : `“${basename(selected)}”`}…
            </div>
          )}

          {/* ── Local tools — the operations people leave the app for ── */}
          {!insideArchive && files.length > 0 && (
            <>
              <div className="ctx-separator" />
              <Submenu label="Tools" icon={<Icon d={TOOLS_ICON} />}>

              {allPdfs && pdfs.length > 1 && (
                <div className="ctx-item" onClick={action(() => void pdfMerge(pdfs.map(e => e.path)))}>
                  <span className="ctx-item-icon">
                    <Icon d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6zM8 12h8v2H8v-2zm0 4h8v2H8v-2zm5-9v5.5L18.5 8H13z" />
                  </span>
                  Merge {pdfs.length} PDFs
                </div>
              )}

              {allPdfs && pdfs.length === 1 && (
                <>
                  <div className="ctx-item" onClick={action(() => openToolModal({ kind: 'pdfExtract', path: pdfs[0].path }))}>
                    <span className="ctx-item-icon">
                      <Icon d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6zm-1 14v-2h-4v-4h2v4h4V9h2v7h-2zM6 20V4h7v5h5v11H6z" />
                    </span>
                    Extract Pages…
                  </div>
                  <div className="ctx-item" onClick={action(() => void pdfRotate(pdfs[0].path, 90))}>
                    <span className="ctx-item-icon">
                      <Icon d="M7.11 8.53L5.7 7.11C4.8 8.27 4.24 9.61 4.07 11h2.02c.14-.87.49-1.72 1.02-2.47zM6.09 13H4.07c.17 1.39.72 2.73 1.62 3.89l1.41-1.42c-.52-.75-.87-1.59-1.01-2.47zm1.01 5.32c1.16.9 2.51 1.45 3.9 1.61v-2.02c-.87-.15-1.71-.49-2.46-1.03l-1.44 1.44zM13 4.07V1L8.45 5.55 13 10V6.09c2.84.48 5 2.94 5 5.91s-2.16 5.43-5 5.91v2.02c3.95-.49 7-3.85 7-7.93s-3.05-7.44-7-7.93z" />
                    </span>
                    Rotate 90°
                  </div>
                  <div className="ctx-item" onClick={action(() => openToolModal({ kind: 'pdfCompress', path: pdfs[0].path }))}>
                    <span className="ctx-item-icon">
                      <Icon d="M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm-2 6h-3v3h-2v-3h-3v-2h3V9h2v3h3v2z" />
                    </span>
                    Compress PDF…
                  </div>
                  <div className="ctx-item" onClick={action(() => void pdfToImages(pdfs[0].path, 'png'))}>
                    <span className="ctx-item-icon">
                      <Icon d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z" />
                    </span>
                    Pages → PNG Images
                  </div>
                  <div className="ctx-item" onClick={action(() => openToolModal({ kind: 'pdfOrganize', path: pdfs[0].path }))}>
                    <span className="ctx-item-icon">
                      <Icon d="M4 11h5V5H4v6zm0 7h5v-6H4v6zm6 0h5v-6h-5v6zm6 0h5v-6h-5v6zm-6-7h5V5h-5v6zm6-6v6h5V5h-5z" />
                    </span>
                    Organize Pages…
                  </div>
                  <div className="ctx-item" onClick={action(() => openToolModal({ kind: 'pdfRedact', path: pdfs[0].path }))}>
                    <span className="ctx-item-icon">
                      <Icon d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6zM7 11h10v3H7v-3zm0 5h6v2H7v-2zm6-7V3.5L18.5 9H13z" />
                    </span>
                    Redact…
                  </div>
                  <div className="ctx-item" onClick={action(() => void ocrSearchable(pdfs[0].path))}>
                    <span className="ctx-item-icon">
                      <Icon d="M15.5 14h-.79l-.28-.27a6.5 6.5 0 10-.7.7l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0A4.5 4.5 0 1114 9.5 4.5 4.5 0 019.5 14z" />
                    </span>
                    Make Searchable (OCR)
                  </div>
                </>
              )}

              {files.length === 1 && (IMG_EXTS.has(files[0].ext) || files[0].ext === 'pdf') && (
                <div className="ctx-item" onClick={action(() => void ocrExtract(files[0].path))}>
                  <span className="ctx-item-icon">
                    <Icon d="M4 5h16v2H4V5zm0 4h16v2H4V9zm0 4h10v2H4v-2zm0 4h10v2H4v-2z" />
                  </span>
                  Extract Text (OCR)
                </div>
              )}

              {files.length === 1 && IMG_EXTS.has(files[0].ext) && (
                <div className="ctx-item" onClick={action(() => void removeBackground(files[0].path))}>
                  <span className="ctx-item-icon">
                    <Icon d="M7.5 5.6L10 7 8.6 4.5 10 2 7.5 3.4 5 2l1.4 2.5L5 7zm12 9.8L17 14l1.4 2.5L17 19l2.5-1.4L22 19l-1.4-2.5L22 14zM22 2l-2.5 1.4L17 2l1.4 2.5L17 7l2.5-1.4L22 7l-1.4-2.5zm-7.63 5.29a1 1 0 00-1.41 0L1.29 18.96a1 1 0 000 1.41l2.34 2.34c.39.39 1.02.39 1.41 0L16.7 11.05a1 1 0 000-1.41l-2.33-2.35zm-1.03 5.49l-2.12-2.12 2.44-2.44 2.12 2.12-2.44 2.44z" />
                  </span>
                  Remove Background
                </div>
              )}

              {files.length === 1 && MEDIA_EXTS.has(files[0].ext) && (
                <>
                  <div className="ctx-item" onClick={action(() => {
                    void ensureMediaTools();
                    openToolModal({ kind: 'media', path: files[0].path });
                  })}>
                    <span className="ctx-item-icon">
                      <Icon d="M8 5v14l11-7L8 5zM19 5h2v14h-2V5z" />
                    </span>
                    Media Tools…
                  </div>
                  <div className="ctx-item" onClick={action(() => openToolModal({ kind: 'transcribe', path: files[0].path }))}>
                    <span className="ctx-item-icon">
                      <Icon d="M12 14a3 3 0 003-3V5a3 3 0 00-6 0v6a3 3 0 003 3zm5-3a5 5 0 01-10 0H5a7 7 0 006 6.92V21h2v-3.08A7 7 0 0019 11h-2z" />
                    </span>
                    Transcribe Speech…
                  </div>
                </>
              )}

              {convertible.length > 0 && convertible.length === files.length && !allPdfs && (
                <div className="ctx-item" onClick={action(() => openToolModal({ kind: 'toPdf', paths: convertible.map(e => e.path) }))}>
                  <span className="ctx-item-icon">
                    <Icon d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6zM8 12h8v2H8v-2zm0 4h8v2H8v-2zm5-9v5.5L18.5 8H13z" />
                  </span>
                  Convert to PDF
                </div>
              )}

              {files.length === 2 && selEntries.length === 2 && (
                <div className="ctx-item" onClick={action(() => openToolModal({ kind: 'compare', paths: [files[0].path, files[1].path] }))}>
                  <span className="ctx-item-icon">
                    <Icon d="M10 3H5a2 2 0 00-2 2v14a2 2 0 002 2h5v-2H5V5h5V3zm9 0h-5v2h5v14h-5v2h5a2 2 0 002-2V5a2 2 0 00-2-2z" />
                  </span>
                  Compare Documents…
                </div>
              )}

              {allImages && (
                <>
                  <div className="ctx-item" onClick={action(() => openToolModal({ kind: 'image', paths: files.map(e => e.path) }))}>
                    <span className="ctx-item-icon">
                      <Icon d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z" />
                    </span>
                    Image Tools…
                  </div>
                  <div className="ctx-item" onClick={action(() => void imagesToPdf(files.map(e => e.path)))}>
                    <span className="ctx-item-icon">
                      <Icon d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6zM6 20V4h7v5h5v11H6z" />
                    </span>
                    Combine into PDF
                  </div>
                </>
              )}

              {selEntries.length > 1 && (
                <div className="ctx-item" onClick={action(() => openToolModal({ kind: 'rename', paths: selPaths }))}>
                  <span className="ctx-item-icon">
                    <Icon d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 000-1.41l-2.34-2.34a1 1 0 00-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z" />
                  </span>
                  Batch Rename {selEntries.length} Items…
                </div>
              )}

              {singleSelected && !targetIsDir && (
                <div className="ctx-item" onClick={action(() => openToolModal({ kind: 'checksums', path: targetPath }))}>
                  <span className="ctx-item-icon">
                    <Icon d="M20 10V8h-4V4h-2v4h-4V4H8v4H4v2h4v4H4v2h4v4h2v-4h4v4h2v-4h4v-2h-4v-4h4zm-6 4h-4v-4h4v4z" />
                  </span>
                  Checksums…
                </div>
              )}

              {files.length === 1 && (
                <>
                  <div className="ctx-separator" />
                  <div className="ctx-item" onClick={action(() => openToolModal({ kind: 'meta', path: files[0].path }))}>
                    <span className="ctx-item-icon">
                      <Icon d="M4 4h16v4H4V4zm0 6h16v2H4v-2zm0 4h16v2H4v-2zm0 4h10v2H4v-2z" />
                    </span>
                    Inspect Metadata…
                  </div>
                  <div className="ctx-item" onClick={action(() => void sanitizeFile(files[0].path))}>
                    <span className="ctx-item-icon">
                      <Icon d="M12 2l8 4v6c0 5-3.5 9.4-8 10-4.5-.6-8-5-8-10V6l8-4zm-1 13.6l5-5-1.4-1.4-3.6 3.6-1.6-1.6-1.4 1.4 3 3z" />
                    </span>
                    Sanitized Copy
                  </div>
                </>
              )}
              </Submenu>
            </>
          )}

          {/* Archive members are read-only — rename and trash can't work
              on virtual paths. */}
          {singleSelected && !insideArchive && (
            <div className="ctx-item" onClick={action(() => singleSelected && setRenaming(targetPath))}>
              <span className="ctx-item-icon">
                <Icon d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 000-1.41l-2.34-2.34a1 1 0 00-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z" />
              </span>
              Rename
              <span className="ctx-shortcut">F2</span>
            </div>
          )}

          {!insideArchive && (
            <div className="ctx-item danger" onClick={action(trashSelected)}>
              <span className="ctx-item-icon">
                <Icon d="M6 19a2 2 0 002 2h8a2 2 0 002-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z" />
              </span>
              Move to Trash
              <span className="ctx-shortcut">⌘⌫</span>
            </div>
          )}

          {!insideArchive && files.length > 0 && files.length === selEntries.length && (
            <div className="ctx-item danger" onClick={action(() => openToolModal({ kind: 'secureDelete', paths: files.map(e => e.path) }))}>
              <span className="ctx-item-icon">
                <Icon d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zm2.46-7.12l1.41-1.41L12 12.59l2.12-2.12 1.41 1.41L13.41 14l2.12 2.12-1.41 1.41L12 15.41l-2.12 2.12-1.41-1.41L10.59 14l-2.13-2.12zM15.5 4l-1-1h-5l-1 1H5v2h14V4z" />
              </span>
              Secure Delete…
            </div>
          )}

          <div className="ctx-separator" />

          {targetIsDir && (
            <div className="ctx-item" onClick={action(() => {
              const name = targetPath.split('/').pop() || targetPath;
              pinToSidebar(targetPath, name);
            })}>
              <span className="ctx-item-icon">
                <Icon d="M16 9V4h1c.55 0 1-.45 1-1s-.45-1-1-1H7c-.55 0-1 .45-1 1s.45 1 1 1h1v5c0 1.66-1.34 3-3 3v2h5.97v7l1 1 1-1v-7H19v-2c-1.66 0-3-1.34-3-3z" />
              </span>
              Pin to Sidebar
            </div>
          )}

          {!insideArchive && (
            <div className="ctx-item" onClick={action(() => openProperties(targetPath))}>
              <span className="ctx-item-icon">
                <Icon d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-6h2v6zm0-8h-2V7h2v2z" />
              </span>
              Properties
              <span className="ctx-shortcut">⌘I</span>
            </div>
          )}

          {/* Everything below needs a real path — none of it can operate on
              an archive member. */}
          {!insideArchive && files.length > 0 && (
            <div className="ctx-item" onClick={action(() => void shareFiles(files.map(e => e.path), 'airdrop'))}>
              <span className="ctx-item-icon">
                <Icon d="M16 5l-1.42 1.42-1.59-1.59V16h-1.98V4.83L9.42 6.42 8 5l4-4 4 4zm4 5v11c0 1.1-.9 2-2 2H6a2 2 0 01-2-2V10c0-1.11.89-2 2-2h3v2H6v11h12V10h-3V8h3a2 2 0 012 2z" />
              </span>
              Share via AirDrop
            </div>
          )}

          {!insideArchive && files.length > 0 && (
            <>
              <div className="ctx-separator" />
              <div className="ctx-item" onClick={action(() => {
                void ensureAiAgents();
                openToolModal({ kind: 'ai', paths: files.map(e => e.path) });
              })}>
                <span className="ctx-item-icon">
                  <Icon d="M12 2l1.5 4.5L18 8l-4.5 1.5L12 14l-1.5-4.5L6 8l4.5-1.5L12 2zm6 10l.9 2.6 2.6.9-2.6.9-.9 2.6-.9-2.6-2.6-.9 2.6-.9.9-2.6zM6 14l.7 2.1 2.1.7-2.1.7L6 19.6l-.7-2.1-2.1-.7 2.1-.7L6 14z" />
                </span>
                Ask AI…
              </div>
              <div className="ctx-item" onClick={action(() => openToolModal({ kind: 'workflow', paths: files.map(e => e.path) }))}>
                <span className="ctx-item-icon">
                  <Icon d="M4 4h6v6H4V4zm10 0h6v6h-6V4zM4 14h6v6H4v-6zm13 0v3h3v2h-3v3h-2v-3h-3v-2h3v-3h2z" />
                </span>
                Workflow…
              </div>
            </>
          )}
        </>
      ) : (
        /* ── Background context menu ── */
        <>
          {/* Archives are read-only — nothing that writes to currentPath
              (paste, create, terminal cd) or stats it can work inside one. */}
          {!insideArchive && (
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
          )}

          {!insideArchive && <div className="ctx-separator" />}

          {!insideArchive && (
          <div className="ctx-item" onClick={action(() => {
            const name = 'New Folder';
            useAppStore.getState().createFolder(name);
          })}>
            <span className="ctx-item-icon">
              <Icon d="M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm-1 8h-3v3h-2v-3h-3v-2h3V9h2v3h3v2z" />
            </span>
            New Folder
          </div>
          )}

          {!insideArchive && (
          <div className="ctx-item" onClick={action(() => {
            useAppStore.getState().createFile('New File.txt');
          })}>
            <span className="ctx-item-icon">
              <Icon d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6zm1 11h-3v3h-2v-3H7v-2h3V8h2v3h3v2z" />
            </span>
            New File
          </div>
          )}

          {!insideArchive && <div className="ctx-separator" />}

          {!insideArchive && (
          <div className="ctx-item" onClick={action(() => openInTerminal(currentPath))}>
            <span className="ctx-item-icon">
              <Icon d={TERMINAL_ICON} />
            </span>
            Open in Terminal
          </div>
          )}

          {!insideArchive &&
            agentProfiles.map(p => (
              <div
                key={p.id}
                className="ctx-item"
                onClick={action(() => void launchAgent(p.id))}
                title={profileInstalled(p) ? p.command : `${p.command} (not installed)`}
              >
                <span className={`ctx-item-icon${profileInstalled(p) ? '' : ' ctx-icon-dim'}`}>
                  <Icon d={AGENT_ICON} />
                </span>
                Open {p.name} Here
              </div>
            ))}

          {!insideArchive && (
            <div className="ctx-item" onClick={action(() => void openDupes(currentPath))}>
              <span className="ctx-item-icon">
                <Icon d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z" />
              </span>
              Find Duplicates Here
            </div>
          )}

          {!insideArchive && (
            <div className="ctx-item" onClick={action(() => openToolModal({ kind: 'find', dir: currentPath }))}>
              <span className="ctx-item-icon">
                <Icon d="M15.5 14h-.79l-.28-.27a6.5 6.5 0 10-.7.7l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0A4.5 4.5 0 1114 9.5 4.5 4.5 0 019.5 14z" />
              </span>
              Search Contents…
            </div>
          )}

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
              <div className="ctx-label">Group by</div>
              {GROUP_OPTIONS.map(opt => (
                <div key={opt.key} className="ctx-item" onClick={action(() => setGroupBy(opt.key))}>
                  <span className="ctx-item-icon">{groupBy === opt.key && <Check />}</span>
                  {opt.label}
                </div>
              ))}
            </>
          )}

          <div
            className="ctx-item"
            onClick={action(() => setDensity(density === 'compact' ? 'comfortable' : 'compact'))}
          >
            <span className="ctx-item-icon">{density === 'compact' && <Check />}</span>
            Compact layout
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
          {/* Inside an archive the "folder" is the archive file — show its
              properties, which is the only real path available. */}
          <div className="ctx-item" onClick={action(() =>
            openProperties(archiveSplit(currentPath)?.archive ?? currentPath)
          )}>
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
