import { crossesPlaces } from '../remote';
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { listen } from '@tauri-apps/api/event';
import { useAppStore, usePaneStore, usePanes } from '../store';
import { formatSize, formatDate, sortEntries, getFileType, groupEntries, entryDate, dateFieldFor, DATE_FIELDS, gitBadge, iconCellGeometry, middleEllipsis, iconLabelBudget } from '../utils';
import type { FileTypeClass } from '../utils';
import { FileIcon } from './FileIcon';
import { TagDots } from './tools/FileTools';
import '../styles/columns.css';
import { thumbable, useThumb } from '../thumbs';
import { displayName, SPACING_ROW, usePrefs } from '../prefs';

// ── Lazy thumbnails (icon view) ───────────────────────────
// Non-thumbable types (and dirs) skip straight to the file icon; hook order
// is kept stable by splitting the thumbable check from the hook-using cell.
function LazyThumb({ entry, type, size }: { entry: FileEntry; type: FileTypeClass; size: number }) {
  if (!thumbable(entry)) return <FileIcon type={type} size={size} />;
  return <ThumbCell entry={entry} type={type} size={size} />;
}

function ThumbCell({ entry, type, size }: { entry: FileEntry; type: FileTypeClass; size: number }) {
  const src = useThumb(entry, size);
  if (!src) return <FileIcon type={type} size={size} />;
  return <img className="ql-thumb" src={src} width={size} height={size} alt="" draggable={false} />;
}
import { armRowDrag, currentModifiers, dropPointToClient, pinDroppedPaths, refreshDropInset, samePaths } from '../dnd';
import type { DropTarget } from '../store/slices/dnd';
import type { DateField, FileEntry, SortCol } from '../types';

// Geometry constants. These must stay in sync with index.css — the
// virtualizer computes positions arithmetically rather than measuring, so a
// mismatch would show up as drift while scrolling. Icon cells are derived
// from the user's iconSize via iconCellGeometry() and pushed to CSS as
// --icon-cell-h, so only the fixed values below live here.
// .file-row height / --row-h, per density (see styles/density.css), before
// Settings' spacing adds SPACING_ROW (styles/layout.css).
const ROW_H = { compact: 24, comfortable: 30 } as const;

/** The date column's title follows the date the folder is sorted by. */
const DATE_HEADERS: Record<DateField, string> = { modified: 'Modified', created: 'Created', opened: 'Last Opened', added: 'Date Added' };
/** Finder's wording for the date-column picker. */
const DATE_MENU_LABELS: Record<DateField, string> = {
  modified: 'Date Modified', created: 'Date Created', opened: 'Date Last Opened', added: 'Date Added',
};
const LIST_ROW_H = 24;   // .list-item height
const ICON_GAP = 4;
const ICON_PAD = 12;

const OVERSCAN = 6;
const SPRING_LOAD_MS = 650;
const TYPEAHEAD_RESET_MS = 900;
const EDGE_SCROLL_ZONE = 28;
const EDGE_SCROLL_STEP = 14;

// ── Viewport tracking ─────────────────────────────────────

interface Viewport {
  scrollTop: number;
  height: number;
  width: number;
  scrollbar: number;
}

/**
 * Tracks scroll offset and size of the scroll container. Deliberately does not
 * measure individual rows: with fixed-height cells, arithmetic is both faster
 * and immune to layout thrash on large directories.
 */
function useViewport(ref: React.RefObject<HTMLDivElement | null>): Viewport {
  const [vp, setVp] = useState<Viewport>({ scrollTop: 0, height: 0, width: 0, scrollbar: 0 });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const read = () => {
      setVp(prev => {
        const next: Viewport = {
          scrollTop: el.scrollTop,
          height: el.clientHeight,
          width: el.clientWidth,
          scrollbar: el.offsetWidth - el.clientWidth,
        };
        if (
          next.scrollTop === prev.scrollTop &&
          next.height === prev.height &&
          next.width === prev.width &&
          next.scrollbar === prev.scrollbar
        ) return prev;
        return next;
      });
    };

    read();
    el.addEventListener('scroll', read, { passive: true });
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => {
      el.removeEventListener('scroll', read);
      ro.disconnect();
    };
  }, [ref]);

  return vp;
}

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
  const committed = useRef(false);

  useEffect(() => {
    const el = inputRef.current;
    if (el) {
      el.focus();
      el.setSelectionRange(0, baseName.length);
    }
  }, []);

  const commit = () => {
    if (committed.current) return;
    committed.current = true;
    const trimmed = val.trim();
    if (trimmed && trimmed !== entry.name) onCommit(trimmed);
    else onCancel();
  };

  const cancel = () => {
    if (committed.current) return;
    committed.current = true;
    onCancel();
  };

  return (
    <input
      ref={inputRef}
      className="rename-input"
      value={val}
      onChange={e => setVal(e.target.value)}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); commit(); }
        if (e.key === 'Escape') { e.preventDefault(); cancel(); }
      }}
      onBlur={commit}
      onClick={e => e.stopPropagation()}
      onDoubleClick={e => e.stopPropagation()}
      onMouseDown={e => e.stopPropagation()}
      spellCheck={false}
    />
  );
}

// ── Row handlers shared by every cell ─────────────────────

interface RowHandlers {
  onClick: (e: React.MouseEvent, entry: FileEntry) => void;
  onDoubleClick: (e: React.MouseEvent, entry: FileEntry) => void;
  onContextMenu: (e: React.MouseEvent, entry: FileEntry) => void;
  onMouseDown: (e: React.MouseEvent, entry: FileEntry) => void;
  onRenameCommit: (entry: FileEntry, name: string) => void;
  onRenameCancel: () => void;
}

interface CellProps {
  entry: FileEntry;
  isDropTarget: boolean;
  h: RowHandlers;
}

/**
 * Each cell subscribes to only its own slice of selection state. This is what
 * keeps selecting a file O(1) instead of re-rendering every row in the
 * directory.
 */
function useCellState(path: string) {
  const selected = useAppStore(s => s.selected.has(path));
  const isCut = useAppStore(s => s.clipboard?.op === 'cut' && s.clipboard.paths.includes(path));
  const renaming = useAppStore(s => s.renamingPath === path);
  const isCursor = useAppStore(s => s.cursorPath === path);
  // Git badge: the path's own porcelain code, or a dirty-dot when a folder
  // contains changes deeper down.
  const gitXy = useAppStore(s => s.gitStatus[path]);
  const gitDirty = useAppStore(s => s.gitDirtyDirs.has(path));
  const dirSize = useAppStore(s => s.folderSizes[path]);
  // The date column shows the date the folder is sorted by, else the
  // field picked from the column header.
  const dateField = useAppStore(s => dateFieldFor(s.sortCol, s.dateColumn));
  // Settings → Appearance: redraw when names, sizes or dates should read
  // differently (formatSize/formatDate/displayName read the prefs).
  usePrefs(p => `${p.showExtensions}${p.sizeUnits}${p.relativeDates}${p.dateFormat}${p.clock24}`);
  return { selected, isCut, renaming, isCursor, gitXy, gitDirty, dirSize, dateField };
}

function sizeText(entry: FileEntry, dirSize: number | undefined): string {
  if (!entry.is_dir) return formatSize(entry.size, false);
  return dirSize != null ? formatSize(dirSize, false) : '—';
}

/** DOM id for a row, so the list can point aria-activedescendant at it. */
export function rowId(path: string): string {
  return 'row-' + encodeURIComponent(path);
}

const KIND_WORDS: Record<FileTypeClass, string> = {
  folder: 'folder', code: 'source code', image: 'image', video: 'video', audio: 'audio',
  doc: 'document', pdf: 'PDF document', zip: 'archive', config: 'configuration file', file: 'file',
};

/** What VoiceOver reads for a row: name, kind, size and date in one phrase. */
const DATE_WORDS: Record<DateField, string> = { modified: 'modified', created: 'created', opened: 'last opened', added: 'added' };

function rowLabel(entry: FileEntry, dirSize: number | undefined, isCut: boolean, dateField: DateField = 'modified'): string {
  const parts = [entry.name, KIND_WORDS[getFileType(entry)]];
  const size = sizeText(entry, dirSize);
  if (size !== '—') parts.push(size);
  parts.push(`${DATE_WORDS[dateField]} ${formatDate(entryDate(entry, dateField))}`);
  if (entry.is_symlink) parts.push('alias');
  if (isCut) parts.push('cut');
  return parts.join(', ');
}

/** ARIA props shared by every row flavour — they're options in a listbox. */
function rowAria(entry: FileEntry, st: { selected: boolean; isCut: boolean; dirSize?: number; dateField?: DateField }) {
  return {
    id: rowId(entry.path),
    role: 'option' as const,
    'aria-selected': st.selected,
    'aria-label': rowLabel(entry, st.dirSize, st.isCut, st.dateField),
  };
}

function GitMark({ entry, gitXy, gitDirty }: { entry: FileEntry; gitXy?: string; gitDirty: boolean }) {
  const badge = gitBadge(gitXy);
  if (badge) return <span className={`git-badge ${badge.cls}`} title={`git: ${gitXy}`}>{badge.ch}</span>;
  if (entry.is_dir && gitDirty) {
    return <span className="git-badge git-dirty" title="contains changes">●</span>;
  }
  return null;
}

function cellClass(
  base: string,
  entry: FileEntry,
  s: { selected: boolean; isCut: boolean; isCursor: boolean },
  isDropTarget: boolean
) {
  return [
    base,
    s.selected && 'selected',
    s.isCut && 'cut-item',
    s.isCursor && 'cursor-row',
    isDropTarget && 'drop-target',
    entry.is_dir && 'is-dir',
    entry.is_hidden && 'is-hidden',
  ].filter(Boolean).join(' ');
}

const DetailsRow = memo(function DetailsRow({ entry, isDropTarget, h }: CellProps) {
  const st = useCellState(entry.path);
  return (
    <div
      className={cellClass('file-row', entry, st, isDropTarget)}
      {...rowAria(entry, st)}
      data-path={entry.path}
      onMouseDown={e => h.onMouseDown(e, entry)}
      onClick={e => h.onClick(e, entry)}
      onDoubleClick={e => h.onDoubleClick(e, entry)}
      onContextMenu={e => h.onContextMenu(e, entry)}
      title={entry.path}
    >
      <div className="file-name-cell">
        <span className="file-type-icon"><FileIcon type={getFileType(entry)} size={15} /></span>
        {st.renaming ? (
          <RenameInput entry={entry} onCommit={n => h.onRenameCommit(entry, n)} onCancel={h.onRenameCancel} />
        ) : (
          <span className={`file-name-text${st.gitXy ? ' ' + (gitBadge(st.gitXy)?.cls ?? '') : ''}`}>{displayName(entry.name, entry.is_dir)}</span>
        )}
        {entry.is_symlink && <span className="file-symlink-badge">→</span>}
        <TagDots tags={entry.tags} />
        <GitMark entry={entry} gitXy={st.gitXy} gitDirty={st.gitDirty} />
      </div>
      <div className="file-meta-cell">{sizeText(entry, st.dirSize)}</div>
      <div className="file-meta-cell">{formatDate(entryDate(entry, st.dateField))}</div>
    </div>
  );
});

const ListRow = memo(function ListRow({ entry, isDropTarget, h }: CellProps) {
  const st = useCellState(entry.path);
  return (
    <div
      className={cellClass('list-item', entry, st, isDropTarget)}
      {...rowAria(entry, st)}
      data-path={entry.path}
      onMouseDown={e => h.onMouseDown(e, entry)}
      onClick={e => h.onClick(e, entry)}
      onDoubleClick={e => h.onDoubleClick(e, entry)}
      onContextMenu={e => h.onContextMenu(e, entry)}
      title={entry.path}
    >
      <span className="list-item-icon" style={{ flexShrink: 0, display: 'flex' }}><FileIcon type={getFileType(entry)} size={14} /></span>
      {st.renaming ? (
        <RenameInput entry={entry} onCommit={n => h.onRenameCommit(entry, n)} onCancel={h.onRenameCancel} />
      ) : (
        <span className="list-item-name">{displayName(entry.name, entry.is_dir)}</span>
      )}
      <TagDots tags={entry.tags} />
      <GitMark entry={entry} gitXy={st.gitXy} gitDirty={st.gitDirty} />
    </div>
  );
});

/**
 * Explorer-style group separator in details view. Headers occupy the same
 * ROW_H as file rows so the virtualizer's fixed-height arithmetic stays
 * exact — no measured heights anywhere in the list.
 */
const GroupHeader = memo(function GroupHeader({ label, count }: { label: string; count: number }) {
  return (
    <div
      className="group-header"
      role="presentation"
      // Headers are inert: they must not start a rubber-band or take clicks.
      onMouseDown={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
    >
      <span className="group-header-label">{label}</span>
      <span className="group-header-count">{count}</span>
      <span className="group-header-rule" />
    </div>
  );
});

/** A unit of the details view's virtual space — a row or a group header. */
type VisualRow = { kind: 'header'; label: string; count: number } | { kind: 'row'; entry: FileEntry };

/**
 * Let a long label wrap after separators ("IMG_0042.HEIC." / "jpg") instead
 * of mid-word ("IMG_0042.HEI" / "C.jpg"): a <wbr> after each . _ - space.
 */
function breakable(name: string): ReactNode {
  const parts = name.split(/(?<=[._\-\s])/);
  if (parts.length < 2) return name;
  return parts.map((p, i) => <Fragment key={i}>{p}{i < parts.length - 1 && <wbr />}</Fragment>);
}

const IconCell = memo(function IconCell({ entry, isDropTarget, h }: CellProps) {
  const st = useCellState(entry.path);
  const iconSize = useAppStore(s => s.iconSize);
  return (
    <div
      className={cellClass('icon-item', entry, st, isDropTarget)}
      {...rowAria(entry, st)}
      data-path={entry.path}
      onMouseDown={e => h.onMouseDown(e, entry)}
      onClick={e => h.onClick(e, entry)}
      onDoubleClick={e => h.onDoubleClick(e, entry)}
      onContextMenu={e => h.onContextMenu(e, entry)}
      title={entry.path}
    >
      {entry.is_dir
        ? <FileIcon type={getFileType(entry)} size={iconSize} />
        : <LazyThumb entry={entry} type={getFileType(entry)} size={iconSize} />}
      {st.renaming ? (
        <RenameInput entry={entry} onCommit={n => h.onRenameCommit(entry, n)} onCancel={h.onRenameCancel} />
      ) : (
        <div className="icon-item-label">{breakable(middleEllipsis(displayName(entry.name, entry.is_dir), iconLabelBudget(iconCellGeometry(iconSize).minW)))}<TagDots tags={entry.tags} /></div>
      )}
      <GitMark entry={entry} gitXy={st.gitXy} gitDirty={st.gitDirty} />
    </div>
  );
});

// ── Column header with resize handle ──────────────────────

function SortHeader({ col, label, active, dir, onSort, onResize, onAutoFit, resizable, onPick, pickLabel }: {
  col: SortCol;
  label: string;
  active: boolean;
  dir: 'asc' | 'desc';
  onSort: (col: SortCol) => void;
  onResize?: (e: React.MouseEvent) => void;
  onAutoFit?: () => void;
  resizable: boolean;
  /** Offers a menu of what the column shows (chevron, or right-click). */
  onPick?: (at: { left: number; top: number }) => void;
  pickLabel?: string;
}) {
  return (
    <div
      className={`col-header${active ? ' sorted' : ''}${onPick ? ' has-pick' : ''}`}
      onClick={() => onSort(col)}
      onContextMenu={onPick ? e => {
        e.preventDefault();
        e.stopPropagation();
        onPick({ left: e.clientX, top: e.clientY });
      } : undefined}
    >
      {/* The whole header stays clickable; the button gives keyboard and
          VoiceOver users a real control that announces the sort state. */}
      <button
        type="button"
        className="col-header-btn"
        tabIndex={-1}
        aria-label={active
          ? `${label}, sorted ${dir === 'asc' ? 'ascending' : 'descending'}`
          : `Sort by ${label}`}
        onClick={e => { e.stopPropagation(); onSort(col); }}
      >
        <span className="col-header-label">{label}</span>
        {active && <span className="sort-arrow" aria-hidden="true">{dir === 'asc' ? '↑' : '↓'}</span>}
      </button>
      {onPick && (
        <button
          type="button"
          className="col-header-pick"
          aria-label={pickLabel ?? `Choose what the ${label} column shows`}
          aria-haspopup="menu"
          title={pickLabel}
          onClick={e => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            onPick({ left: r.right, top: r.bottom + 4 });
          }}
        >
          <svg width="9" height="9" viewBox="0 0 10 10" aria-hidden="true"><path d="M1.5 3.5L5 7l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
      )}
      {resizable && (
        <div
          className="col-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label={`Resize ${label} column`}
          onMouseDown={e => { e.stopPropagation(); onResize?.(e); }}
          onClick={e => e.stopPropagation()}
          onDoubleClick={e => { e.stopPropagation(); onAutoFit?.(); }}
        />
      )}
    </div>
  );
}

// ── Date column picker ────────────────────────────────────

/**
 * Finder's "which date" menu for the date column. Keys are handled in the
 * capture phase so arrows/Enter never reach the file list behind it.
 */
function DateColumnMenu({ at, current, onPick, onClose }: {
  at: { left: number; top: number };
  current: DateField;
  onPick: (f: DateField) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState(() => Math.max(0, DATE_FIELDS.indexOf(current)));
  const focusRef = useRef(focus);
  focusRef.current = focus;
  const [pos, setPos] = useState(at);

  // Keep it on screen: right-align to the anchor, clamp to the window.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    setPos({
      left: Math.max(8, Math.min(at.left - w, window.innerWidth - w - 8)),
      top: Math.max(8, Math.min(at.top, window.innerHeight - h - 8)),
    });
    el.focus();
  }, [at]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) onClose(); };
    const onKey = (e: KeyboardEvent) => {
      const n = DATE_FIELDS.length;
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        // Update the ref now: keys can arrive faster than React re-renders.
        focusRef.current = (focusRef.current + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
        setFocus(focusRef.current);
      }
      else if (e.key === 'Enter' || e.key === ' ') {
        onPick(DATE_FIELDS[focusRef.current]);
        onClose();
      } else if (e.key !== 'Tab') return;
      e.preventDefault();
      e.stopPropagation();
    };
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', onClose);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', onClose);
      window.removeEventListener('resize', onClose);
    };
  }, [onPick, onClose]);

  return createPortal(
    <div
      ref={ref}
      className="context-menu col-date-menu"
      role="menu"
      aria-label="Date column shows"
      tabIndex={-1}
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={e => e.preventDefault()}
    >
      {DATE_FIELDS.map((f, i) => (
        <div
          key={f}
          className={`ctx-item${i === focus ? ' focused' : ''}`}
          role="menuitemradio"
          aria-checked={f === current}
          onMouseEnter={() => { focusRef.current = i; setFocus(i); }}
          onClick={() => { onPick(f); onClose(); }}
        >
          <span className="ctx-item-icon">
            {f === current && (
              <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" /></svg>
            )}
          </span>
          {DATE_MENU_LABELS[f]}
        </div>
      ))}
    </div>,
    document.body,
  );
}

// ── Text measurement for auto-fit ─────────────────────────

let measureCtx: CanvasRenderingContext2D | null = null;
function measureText(text: string, font: string): number {
  if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
  if (!measureCtx) return text.length * 7;
  measureCtx.font = font;
  return measureCtx.measureText(text).width;
}

// ── Main FileList component ───────────────────────────────

export function FileList() {
  // This pane's store: handlers below act on the pane they belong to, even
  // when another pane is the active one (see store/panes.ts).
  const store = usePaneStore();
  // Only subscribe to what affects layout. Selection state is read
  // imperatively in handlers and subscribed per-cell, so selecting a file
  // never re-renders the whole list.
  const entries = useAppStore(s => s.entries);
  const loading = useAppStore(s => s.loading);
  const error = useAppStore(s => s.error);
  const viewMode = useAppStore(s => s.viewMode);
  const sortCol = useAppStore(s => s.sortCol);
  const sortDir = useAppStore(s => s.sortDir);
  const foldersFirst = useAppStore(s => s.foldersFirst);
  const searchQuery = useAppStore(s => s.searchQuery);
  const columnWidths = useAppStore(s => s.columnWidths);
  const currentPath = useAppStore(s => s.currentPath);
  const setSortCol = useAppStore(s => s.setSortCol);
  const groupBy = useAppStore(s => s.groupBy);
  const dateColumn = useAppStore(s => s.dateColumn);
  const setDateColumn = useAppStore(s => s.setDateColumn);
  const shownDate = dateFieldFor(sortCol, dateColumn);
  const [dateMenuAt, setDateMenuAt] = useState<{ left: number; top: number } | null>(null);
  const closeDateMenu = useCallback(() => setDateMenuAt(null), []);

  const scrollRef = useRef<HTMLDivElement>(null);
  const vp = useViewport(scrollRef);

  const dropTarget = useAppStore(s => s.dropTarget);
  const dragActive = useAppStore(s => s.dragPaths.length > 0);
  const [rbRect, setRbRect] = useState<{ x: number; y: number; w: number; h: number } | null>(null);

  // ── Sorted + filtered view of the directory ────────────
  const displayEntries = useMemo(() => {
    const sorted = sortEntries(entries, sortCol, sortDir, foldersFirst);
    if (!searchQuery) return sorted;
    const q = searchQuery.toLowerCase();
    return sorted.filter(e => e.name.toLowerCase().includes(q));
  }, [entries, sortCol, sortDir, foldersFirst, searchQuery]);


  // ── Grouping (details view only) ───────────────────────
  // In grouped mode the virtual list is a stream of headers + rows, all at
  // ROW_H, so the arithmetic virtualizer is untouched.
  const grouped = viewMode === 'details' && groupBy !== 'none';
  const visualRows = useMemo<VisualRow[]>(() => {
    if (!grouped) return [];
    const rows: VisualRow[] = [];
    for (const g of groupEntries(displayEntries, groupBy, Date.now(), shownDate)) {
      rows.push({ kind: 'header', label: g.label, count: g.entries.length });
      for (const e of g.entries) rows.push({ kind: 'row', entry: e });
    }
    return rows;
  }, [grouped, displayEntries, groupBy, shownDate]);
  const visualRowsRef = useRef(visualRows);
  visualRowsRef.current = visualRows;

  // Handlers read the current list through a ref so they can stay stable and
  // avoid invalidating every memoized cell on each keystroke. Grouping
  // reorders rows on screen, so arrows, type-ahead and shift-ranges must walk
  // the grouped order — not the flat sort — or ↓ jumps across groups.
  const navEntries = useMemo(
    () => grouped
      ? visualRows.flatMap(r => (r.kind === 'row' ? [r.entry] : []))
      : displayEntries,
    [grouped, visualRows, displayEntries],
  );
  const displayRef = useRef(navEntries);
  displayRef.current = navEntries;

  // path → virtual index for scroll-into-view under grouping.
  const visualIndex = useMemo(() => {
    if (!grouped) return null;
    const m = new Map<string, number>();
    visualRows.forEach((r, i) => { if (r.kind === 'row') m.set(r.entry.path, i); });
    return m;
  }, [grouped, visualRows]);
  const visualIndexRef = useRef(visualIndex);
  visualIndexRef.current = visualIndex;

  // ── Virtualization geometry ────────────────────────────
  const isIcons = viewMode === 'icons';
  const iconSize = useAppStore(s => s.iconSize);
  const icon = iconCellGeometry(iconSize);
  // Icons pitch includes the grid's row gap — the cells are icon.h tall but
  // each row occupies icon.h + ICON_GAP of scroll space.
  const density = useAppStore(s => s.density);
  const rowExtra = SPACING_ROW[usePrefs(p => p.spacing)];
  const cellH = isIcons ? icon.h + ICON_GAP : (viewMode === 'list' ? LIST_ROW_H : ROW_H[density]) + rowExtra;
  const topPad = isIcons ? ICON_PAD : 0;
  const perRow = isIcons
    ? Math.max(1, Math.floor((vp.width - ICON_PAD * 2 + ICON_GAP) / (icon.minW + ICON_GAP)))
    : 1;

  const rowCount = grouped ? visualRows.length : Math.ceil(displayEntries.length / perRow);
  const totalHeight = rowCount * cellH + topPad * 2;

  const viewportH = vp.height || 700; // sane default before first measure
  const firstRow = Math.max(0, Math.floor((vp.scrollTop - topPad) / cellH) - OVERSCAN);
  const lastRow = Math.min(rowCount - 1, Math.ceil((vp.scrollTop - topPad + viewportH) / cellH) + OVERSCAN);
  const startIndex = firstRow * perRow;
  const virtualCount = grouped ? visualRows.length : displayEntries.length;
  const endIndex = Math.min(virtualCount, (lastRow + 1) * perRow);
  const visible: (FileEntry | VisualRow)[] = endIndex > startIndex
    ? grouped
      ? visualRows.slice(startIndex, endIndex)
      : displayEntries.slice(startIndex, endIndex)
    : [];
  const offsetY = topPad + firstRow * cellH;

  const geomRef = useRef({ perRow, cellH, topPad, count: 0, viewportH });
  geomRef.current = { perRow, cellH, topPad, count: displayEntries.length, viewportH };

  // Give the list keyboard focus after navigating, so arrows work without a
  // click first — but never steal focus from the search or path inputs.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const active = document.activeElement;
    // Arrowing through the tab strip switches folders too; focus stays put.
    const keep = active instanceof HTMLElement &&
      (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.closest('[role="tablist"]'));
    if (!keep) el.focus({ preventScroll: true });
  }, [currentPath]);

  // ── Scroll the keyboard cursor into view ───────────────
  const scrollPathIntoView = useCallback((path: string) => {
    const el = scrollRef.current;
    if (!el) return;
    // Grouped mode: the virtual index includes header rows, so look the path
    // up in the precomputed map rather than the flat entry list.
    const idx = visualIndexRef.current?.get(path)
      ?? displayRef.current.findIndex(e => e.path === path);
    if (idx < 0) return;
    const { perRow: pr, cellH: ch, topPad: tp } = geomRef.current;
    const top = tp + Math.floor(idx / pr) * ch;
    const bottom = top + ch;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight;
  }, []);

  // Reset scroll when the directory changes — unless navigation landed on a
  // row (going up selects the folder just left), which must stay in view.
  useEffect(() => {
    if (!scrollRef.current) return;
    scrollRef.current.scrollTop = 0;
    const cursor = store.getState().cursorPath;
    if (cursor) scrollPathIntoView(cursor);
  }, [currentPath, scrollPathIntoView]);

  // VoiceOver follows the keyboard cursor through aria-activedescendant —
  // focus stays on the list itself, since virtualized rows come and go. Only
  // point at a row that's actually rendered; a dangling id reads as nothing.
  const syncActiveDescendant = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const cursor = store.getState().cursorPath;
    const id = cursor ? rowId(cursor) : null;
    if (id && document.getElementById(id)) el.setAttribute('aria-activedescendant', id);
    else el.removeAttribute('aria-activedescendant');
  }, []);
  useLayoutEffect(syncActiveDescendant);

  // Subscribing instead of using state keeps cursor moves from re-rendering.
  useEffect(() => {
    return store.subscribe((s, prev) => {
      if (s.cursorPath === prev.cursorPath) return;
      if (s.cursorPath) scrollPathIntoView(s.cursorPath);
      // The scroll above re-renders the window on the next frame.
      requestAnimationFrame(syncActiveDescendant);
    });
  }, [store, scrollPathIntoView, syncActiveDescendant]);

  // ── Selection movement ─────────────────────────────────
  const moveTo = useCallback((targetIdx: number, extend: boolean) => {
    const list = displayRef.current;
    if (!list.length) return;
    const idx = Math.max(0, Math.min(list.length - 1, targetIdx));
    const s = store.getState();
    const nextPath = list[idx].path;

    if (extend) {
      const anchor = s.anchorPath ?? nextPath;
      const a = list.findIndex(x => x.path === anchor);
      if (a < 0) { s.select(nextPath); return; }
      const [lo, hi] = a <= idx ? [a, idx] : [idx, a];
      s.selectTo(list.slice(lo, hi + 1).map(x => x.path), nextPath);
    } else {
      s.select(nextPath);
    }
    scrollPathIntoView(nextPath);
  }, [scrollPathIntoView]);

  const currentIndex = useCallback(() => {
    const list = displayRef.current;
    const s = store.getState();
    const ref = s.cursorPath ?? [...s.selected][0];
    return ref ? list.findIndex(x => x.path === ref) : -1;
  }, []);

  // ── Type-ahead ─────────────────────────────────────────
  const typeahead = useRef({ buffer: '', at: 0 });
  const jumpToPrefix = useCallback((ch: string) => {
    const now = Date.now();
    const t = typeahead.current;
    t.buffer = now - t.at > TYPEAHEAD_RESET_MS ? ch : t.buffer + ch;
    t.at = now;

    const list = displayRef.current;
    const prefix = t.buffer.toLowerCase();
    const cur = currentIndex();
    let idx = -1;

    // The same letter repeated cycles through its matches, wrapping around —
    // 'rrr' must not pin the selection to the first 'r*' row forever.
    if (t.buffer.length > 1 && t.buffer.split('').every(c => c === t.buffer[0])) {
      const from = cur < 0 ? 0 : cur + 1;
      for (let i = 0; i < list.length; i++) {
        const j = (from + i) % list.length;
        if (list[j].name.toLowerCase().startsWith(prefix[0])) { idx = j; break; }
      }
    } else {
      idx = list.findIndex(e => e.name.toLowerCase().startsWith(prefix));
      // A failed multi-letter prefix falls back to the last letter alone.
      if (t.buffer.length > 1 && idx < 0) {
        t.buffer = ch;
        idx = list.findIndex(e => e.name.toLowerCase().startsWith(ch.toLowerCase()));
      }
    }
    if (idx >= 0) moveTo(idx, false);
  }, [moveTo, currentIndex]);

  // ── Keyboard navigation ────────────────────────────────
  // Only movement lives here; App owns global shortcuts (open, rename,
  // trash, clipboard) so nothing fires twice.
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if ((e.target as HTMLElement).tagName === 'INPUT') return;
    // ⌘↑/⌘↓/⌥←/⌥→ are app-level (go up, open, back/forward). Plain and
    // shift-modified arrows belong to this list; anything else bubbles up to
    // the window handler instead of being eaten as a cursor move.
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    const { perRow: pr, viewportH: vh, cellH: ch } = geomRef.current;
    const list = displayRef.current;
    const idx = currentIndex();
    const extend = e.shiftKey;
    const pageStep = Math.max(1, Math.floor(vh / ch) - 1) * pr;

    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault(); e.stopPropagation();
        moveTo(idx < 0 ? 0 : idx + pr, extend);
        return;
      case 'ArrowUp':
        e.preventDefault(); e.stopPropagation();
        moveTo(idx < 0 ? list.length - 1 : idx - pr, extend);
        return;
      case 'ArrowRight':
        if (pr === 1) return;
        e.preventDefault(); e.stopPropagation();
        moveTo(idx < 0 ? 0 : idx + 1, extend);
        return;
      case 'ArrowLeft':
        if (pr === 1) return;
        e.preventDefault(); e.stopPropagation();
        moveTo(idx < 0 ? 0 : idx - 1, extend);
        return;
      case 'Home':
        e.preventDefault(); e.stopPropagation();
        moveTo(0, extend);
        return;
      case 'End':
        e.preventDefault(); e.stopPropagation();
        moveTo(list.length - 1, extend);
        return;
      case 'PageDown':
        e.preventDefault(); e.stopPropagation();
        moveTo(idx < 0 ? 0 : idx + pageStep, extend);
        return;
      case 'PageUp':
        e.preventDefault(); e.stopPropagation();
        moveTo(idx < 0 ? 0 : idx - pageStep, extend);
        return;
    }

    // Type-ahead: single printable character, no modifiers.
    // '/' is excluded so it stays available as the focus-search shortcut.
    if (
      e.key.length === 1 &&
      e.key !== '/' &&
      !e.metaKey && !e.ctrlKey && !e.altKey &&
      /\S/.test(e.key)
    ) {
      e.preventDefault();
      e.stopPropagation();
      jumpToPrefix(e.key);
    }
  }, [currentIndex, moveTo, jumpToPrefix]);

  // ── Rubber-band selection ──────────────────────────────
  // Uses index arithmetic rather than DOM hit-testing so it still selects
  // rows that virtualization has not rendered.
  const rb = useRef<{
    x: number; y: number;
    additive: boolean;
    base: string[];
    pointer: { x: number; y: number };
  } | null>(null);
  const edgeTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const indicesInRect = useCallback((r: { x: number; y: number; w: number; h: number }): string[] => {
    const list = displayRef.current;
    const { perRow: pr, cellH: ch, topPad: tp } = geomRef.current;
    const top = r.y;
    const bottom = r.y + r.h;

    const rowFrom = Math.max(0, Math.floor((top - tp) / ch));
    const rowTo = Math.floor((bottom - tp) / ch);
    if (rowTo < 0) return [];

    const out: string[] = [];

    if (pr === 1) {
      // Grouped details rows are a header/entry stream — skip the headers.
      const vrows = visualRowsRef.current;
      if (vrows.length) {
        for (let i = rowFrom; i <= rowTo && i < vrows.length; i++) {
          const r = vrows[i];
          if (r.kind === 'row') out.push(r.entry.path);
        }
        return out;
      }
      for (let i = rowFrom; i <= rowTo && i < list.length; i++) out.push(list[i].path);
      return out;
    }

    // Icons view: also constrain by column so a narrow band doesn't grab a
    // whole row of icons.
    const contentW = (scrollRef.current?.clientWidth ?? 0) - ICON_PAD * 2;
    const cellW = (contentW - (pr - 1) * ICON_GAP) / pr;
    for (let row = rowFrom; row <= rowTo; row++) {
      for (let col = 0; col < pr; col++) {
        const i = row * pr + col;
        if (i >= list.length) break;
        const cellX = ICON_PAD + col * (cellW + ICON_GAP);
        if (cellX + cellW >= r.x && cellX <= r.x + r.w) out.push(list[i].path);
      }
    }
    return out;
  }, []);

  const updateRubberBand = useCallback(() => {
    const el = scrollRef.current;
    const state = rb.current;
    if (!el || !state) return;

    const box = el.getBoundingClientRect();
    const px = state.pointer.x;
    const py = state.pointer.y;

    // Auto-scroll when the pointer sits near an edge.
    if (py < box.top + EDGE_SCROLL_ZONE) el.scrollTop -= EDGE_SCROLL_STEP;
    else if (py > box.bottom - EDGE_SCROLL_ZONE) el.scrollTop += EDGE_SCROLL_STEP;

    const curX = px - box.left + el.scrollLeft;
    const curY = py - box.top + el.scrollTop;

    const rect = {
      x: Math.min(curX, state.x),
      y: Math.min(curY, state.y),
      w: Math.abs(curX - state.x),
      h: Math.abs(curY - state.y),
    };
    setRbRect(rect);

    const hit = indicesInRect(rect);
    const next = state.additive ? new Set([...state.base, ...hit]) : new Set(hit);
    // No cursor while banding, so auto-scroll-into-view can't fight the drag.
    store.getState().selectTo([...next], null);
  }, [indicesInRect]);

  const handleContainerMouseDown = useCallback((e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest('.file-row, .icon-item, .list-item, .rename-input, .group-header')) return;

    const el = scrollRef.current;
    if (!el) return;
    const box = el.getBoundingClientRect();
    const s = store.getState();
    const additive = e.shiftKey || e.metaKey || e.ctrlKey;

    rb.current = {
      x: e.clientX - box.left + el.scrollLeft,
      y: e.clientY - box.top + el.scrollTop,
      additive,
      base: additive ? [...s.selected] : [],
      pointer: { x: e.clientX, y: e.clientY },
    };
    if (!additive) s.clearSelection();
  }, []);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!rb.current) return;
      rb.current.pointer = { x: e.clientX, y: e.clientY };

      // Keep updating while parked in an edge zone, not just on movement.
      const el = scrollRef.current;
      if (el) {
        const box = el.getBoundingClientRect();
        const inEdge = e.clientY < box.top + EDGE_SCROLL_ZONE || e.clientY > box.bottom - EDGE_SCROLL_ZONE;
        if (inEdge && !edgeTimer.current) {
          edgeTimer.current = setInterval(updateRubberBand, 30);
        } else if (!inEdge && edgeTimer.current) {
          clearInterval(edgeTimer.current);
          edgeTimer.current = null;
        }
      }
      updateRubberBand();
    };

    const onUp = () => {
      rb.current = null;
      setRbRect(null);
      if (edgeTimer.current) { clearInterval(edgeTimer.current); edgeTimer.current = null; }
    };

    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    return () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      if (edgeTimer.current) clearInterval(edgeTimer.current);
    };
  }, [updateRubberBand]);

  // ── Drag & drop ────────────────────────────────────────
  // File drags run as real OS sessions (start_file_drag) so they can leave
  // the window carrying genuine file URLs. Drops coming back — ours or
  // foreign — arrive through the webview drag-drop events below, which only
  // report a cursor position, so targets are resolved by DOM hit-testing.
  const spring = useRef<{ path: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const dragScroll = useRef<{ timer: ReturnType<typeof setInterval> | null; pos: { x: number; y: number } }>({
    timer: null,
    pos: { x: 0, y: 0 },
  });

  const cancelSpring = useCallback(() => {
    if (spring.current) {
      clearTimeout(spring.current.timer);
      spring.current = null;
    }
  }, []);

  /** Spring-loaded folders: hover a folder mid-drag to navigate into it. */
  const scheduleSpring = useCallback((path: string) => {
    if (spring.current?.path === path) return;
    cancelSpring();
    spring.current = {
      path,
      timer: setTimeout(() => {
        spring.current = null;
        store.getState().navigate(path);
      }, SPRING_LOAD_MS),
    };
  }, [cancelSpring]);

  const stopDragScroll = useCallback(() => {
    if (dragScroll.current.timer) {
      clearInterval(dragScroll.current.timer);
      dragScroll.current.timer = null;
    }
  }, []);

  const handlers = useMemo<RowHandlers>(() => ({
    onClick: (e, entry) => {
      e.stopPropagation();
      const s = store.getState();
      const list = displayRef.current;

      if (e.shiftKey && s.anchorPath) {
        const a = list.findIndex(x => x.path === s.anchorPath);
        const b = list.findIndex(x => x.path === entry.path);
        if (a >= 0 && b >= 0) {
          const [lo, hi] = a < b ? [a, b] : [b, a];
          s.selectTo(list.slice(lo, hi + 1).map(x => x.path), entry.path);
          return;
        }
      }
      s.select(entry.path, e.metaKey || e.ctrlKey);
    },

    onDoubleClick: (e, entry) => {
      e.stopPropagation();
      const s = store.getState();
      if (entry.is_dir) s.navigate(entry.path);
      else s.openPath(entry.path);
    },

    onContextMenu: (e, entry) => {
      e.preventDefault();
      e.stopPropagation();
      const s = store.getState();
      if (!s.selected.has(entry.path)) s.select(entry.path);
      s.setContextMenu({ x: e.clientX, y: e.clientY, targetPath: entry.path });
    },

    // Pressing a row arms a drag; crossing the threshold starts a native
    // OS session so the files can leave the window.
    onMouseDown: (e, entry) => armRowDrag(e, entry.path),

    // The input unmounts on either path, which would drop keyboard focus on
    // <body> — hand it back to the list so arrows keep working.
    onRenameCommit: (entry, name) => {
      scrollRef.current?.focus({ preventScroll: true });
      return store.getState().renameItem(entry.path, name);
    },
    onRenameCancel: () => {
      store.getState().setRenaming(null);
      scrollRef.current?.focus({ preventScroll: true });
    },
  }), []);

  // ── Native drag & drop events ──────────────────────────
  // One pipeline serves drags we started and drags arriving from other apps.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let unlistenEnd: (() => void) | undefined;
    let cancelled = false;
    let endTimer: ReturnType<typeof setTimeout> | null = null;

    // Drag positions need the title-bar inset of this window (see
    // dropPointToClient); it only changes when the window is resized.
    void refreshDropInset();
    const onResize = () => void refreshDropInset();
    window.addEventListener('resize', onResize);

    // With several panes, each pane's list handles drags over itself; one
    // over the sidebar or the path bar is the active pane's.
    const owns = (pos: { x: number; y: number }) => {
      const pane = document.elementFromPoint(pos.x, pos.y)?.closest('[data-pane]') as HTMLElement | null;
      const me = store.getState().paneId ?? 0;
      return pane ? pane.dataset.pane === String(me) : usePanes.getState().active === me;
    };

    // All positions below are CSS client pixels (see dropPointToClient).
    const hitTarget = (pos: { x: number; y: number }): DropTarget => {
      const el = document.elementFromPoint(pos.x, pos.y) as HTMLElement | null;
      if (!el) return null;

      const st = store.getState();
      // A folder can't be dropped on itself or one of its descendants —
      // copying a directory into its own subtree would recurse.
      const selfOrChild = (p: string) =>
        st.dragPaths.some(dp => p === dp || p.startsWith(dp + '/'));

      // Explicit drop zones first: sidebar locations and breadcrumb parts.
      const zone = el.closest('[data-drop-path]') as HTMLElement | null;
      if (zone?.dataset.dropPath) {
        const p = zone.dataset.dropPath;
        return selfOrChild(p) ? null : { kind: 'dir', path: p };
      }

      const row = el.closest('[data-path]') as HTMLElement | null;
      if (row?.dataset.path) {
        const entry = st.entries.find(en => en.path === row.dataset.path);
        // Hovering a file row counts as hovering the list background.
        if (entry?.is_dir && !selfOrChild(entry.path)) {
          return { kind: 'dir', path: entry.path };
        }
        return { kind: 'cwd' };
      }

      if (el.closest('.sidebar')) return { kind: 'pin' };
      if (el.closest('.file-list, .file-list-header')) return { kind: 'cwd' };
      return null;
    };

    const hover = (pos: { x: number; y: number }) => {
      const target = hitTarget(pos);
      store.getState().setDropTarget(target);
      if (target?.kind === 'dir') scheduleSpring(target.path);
      else cancelSpring();
    };

    // Keeps the list scrolling while the pointer is parked in an edge zone —
    // native 'over' events stop firing when the cursor doesn't move.
    const tickDragScroll = () => {
      const el = scrollRef.current;
      if (!el) return;
      const pos = dragScroll.current.pos;
      const y = pos.y;
      const box = el.getBoundingClientRect();
      let scrolled = false;
      if (y < box.top + EDGE_SCROLL_ZONE) { el.scrollTop -= EDGE_SCROLL_STEP; scrolled = true; }
      else if (y > box.bottom - EDGE_SCROLL_ZONE) { el.scrollTop += EDGE_SCROLL_STEP; scrolled = true; }
      // Rows moved under a stationary cursor, so re-resolve the hover target.
      if (scrolled) hover(pos);
    };

    const trackDragScroll = (pos: { x: number; y: number }) => {
      dragScroll.current.pos = pos;
      const el = scrollRef.current;
      const y = pos.y;
      const overList = Boolean(
        document.elementFromPoint(pos.x, y)?.closest('.file-list')
      );
      const box = el?.getBoundingClientRect();
      const inZone = Boolean(overList && box &&
        (y < box.top + EDGE_SCROLL_ZONE || y > box.bottom - EDGE_SCROLL_ZONE));
      if (inZone && !dragScroll.current.timer) {
        dragScroll.current.timer = setInterval(tickDragScroll, 40);
      } else if (!inZone && dragScroll.current.timer) {
        stopDragScroll();
      }
    };

    const handleDrop = async (paths: string[], pos: { x: number; y: number } | null) => {
      const s = store.getState();
      // Resolve against where the drop actually happened; the last hover is
      // only a fallback for a drop event without a position.
      const target = pos ? hitTarget(pos) : s.dropTarget;
      // Trust the internal marker only when the dropped paths are the ones
      // we sent out — anything else is a foreign drag and stays a copy.
      const internal = s.internalDrag && samePaths(s.dragPaths, paths);
      s.endDrag();
      if (!paths.length || !target) return;

      if (target.kind === 'pin') {
        void pinDroppedPaths(paths);
        return;
      }

      const dest = target.kind === 'dir' ? target.path : s.currentPath;
      // Exclude the destination itself and any dragged ancestor of it.
      const sources = paths.filter(p => p !== dest && !dest.startsWith(p + '/'));
      if (!dest || !sources.length) return;

      // Foreign drops always copy: pulling files out of another app's folder
      // without asking would be destructive. Internal drops move by default;
      // Option copies — queried live because drop events carry no modifiers.
      // Between this Mac and a server (or two servers) a drop copies, as
      // Finder does between disks; ⌘ makes it a move.
      const mods = internal ? await currentModifiers() : null;
      const copy = !mods ? true : sources.some(p => crossesPlaces(p, dest)) ? !mods.meta : mods.alt;
      s.transfer(sources, dest, copy);
    };

    getCurrentWebview()
      .onDragDropEvent(event => {
        const payload: any = event.payload;
        const s = store.getState();

        if (payload.type === 'enter' && !s.internalDrag) {
          // A foreign drag arriving: record its paths so hit-testing can
          // exclude the dragged folders themselves as targets.
          s.beginDrag(payload.paths ?? [], false);
        }

        if (payload.type === 'enter' || payload.type === 'over') {
          if (!payload.position) return;
          const pos = dropPointToClient(payload.position);
          if (!owns(pos)) { stopDragScroll(); return; }
          hover(pos);
          trackDragScroll(pos);
          return;
        }

        stopDragScroll();
        cancelSpring();

        if (payload.type === 'drop') {
          const pos = payload.position ? dropPointToClient(payload.position) : null;
          if (pos ? !owns(pos) : usePanes.getState().active !== (store.getState().paneId ?? 0)) return;
          void handleDrop(payload.paths ?? [], pos);
          return;
        }

        // 'leave' or a cancelled drag: a foreign session ends here; ours may
        // still re-enter, so it stays live until native-drag-ended fires.
        if (!s.internalDrag) s.endDrag();
        else s.clearDropTarget();
      })
      .then(fn => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {
        // Native drag-drop unavailable (e.g. running in a plain browser).
      });

    // The backend reports when an OS drag we started finishes, wherever it
    // landed — this is what finally retires the session state. AppKit
    // reports the end *before* the webview delivers a drop inside our own
    // window, so retiring at once made every internal drop look foreign
    // (a copy, not a move) or lose its target. Give the drop a moment to land;
    // the identity check keeps a newer drag from being cancelled.
    listen('native-drag-ended', () => {
      const session = store.getState().dragPaths;
      if (endTimer) clearTimeout(endTimer);
      endTimer = setTimeout(() => {
        endTimer = null;
        const s = store.getState();
        if (s.dragPaths === session) s.endDrag();
      }, 400);
    })
      .then(fn => {
        if (cancelled) fn();
        else unlistenEnd = fn;
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      unlisten?.();
      unlistenEnd?.();
      if (endTimer) clearTimeout(endTimer);
      window.removeEventListener('resize', onResize);
      stopDragScroll();
      cancelSpring();
    };
  }, [store, scheduleSpring, cancelSpring, stopDragScroll]);

  // ── Column resizing ───────────────────────────────────
  const resizeCol = useCallback((col: 'size' | 'modified', e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = store.getState().columnWidths[col];
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    // Dragging the divider right should widen the column, which means
    // growing it as the pointer moves left-to-right against the name column.
    const onMove = (ev: MouseEvent) => {
      store.getState().setColumnWidth(col, startW - (ev.clientX - startX));
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }, []);

  const autoFit = useCallback((col: 'size' | 'modified') => {
    const list = displayRef.current;
    const font = '11.5px ui-monospace, SFMono-Regular, Menlo, monospace';
    const sizes = store.getState().folderSizes;
    let widest = 0;
    for (const e of list) {
      const st = store.getState();
      const field = dateFieldFor(st.sortCol, st.dateColumn);
      const text = col === 'size' ? sizeText(e, sizes[e.path]) : formatDate(entryDate(e, field));
      const w = measureText(text, font);
      if (w > widest) widest = w;
    }
    // 20px covers the cell's horizontal padding.
    store.getState().setColumnWidth(col, Math.ceil(widest) + 20);
  }, []);

  // ── Render ─────────────────────────────────────────────
  const colVars = {
    ['--col-size' as any]: `${columnWidths.size}px`,
    ['--col-modified' as any]: `${columnWidths.modified}px`,
  };
  // A narrow list (a side panel open in a small window) drops the date
  // column rather than slicing it off mid-word at the edge; each row's
  // accessible label still reads the date. 140 = the name column's minimum
  // (minmax in the grid), 12 = the rows' side margins.
  const noDateCol = viewMode === 'details' && vp.width > 0 &&
    vp.width < 140 + columnWidths.size + columnWidths.modified + 12;

  const showEmpty = !loading && !error && displayEntries.length === 0;
  const folderLabel = currentPath === '/' ? 'Macintosh HD' : currentPath.split('/').filter(Boolean).pop() ?? currentPath;

  const containerClass = [
    'file-list',
    isIcons && 'icons-view',
    viewMode === 'list' && 'list-view',
    noDateCol && 'no-date-col',
    dragActive && 'dragging',
    dropTarget?.kind === 'cwd' && 'bg-drop-target',
  ].filter(Boolean).join(' ');

  return (
    <>
      {viewMode === 'details' && (
        <div
          className={`file-list-header${noDateCol ? ' no-date-col' : ''}`}
          // Rows sit 6px in from each edge (.file-row margin); match it so
          // the column titles line up with the values beneath them.
          style={{ ...colVars, paddingLeft: 6, paddingRight: 6 + vp.scrollbar }}
        >
          <SortHeader
            col="name" label="Name" active={sortCol === 'name'} dir={sortDir}
            onSort={setSortCol} resizable={false}
          />
          <SortHeader
            col="size" label="Size" active={sortCol === 'size'} dir={sortDir}
            onSort={setSortCol} resizable
            onResize={e => resizeCol('size', e)}
            onAutoFit={() => autoFit('size')}
          />
          <SortHeader
            col={shownDate} label={DATE_HEADERS[shownDate]}
            active={sortCol === shownDate} dir={sortDir}
            onSort={setSortCol} resizable
            onResize={e => resizeCol('modified', e)}
            onAutoFit={() => autoFit('modified')}
            onPick={setDateMenuAt}
            pickLabel="Choose which date this column shows"
          />
          {dateMenuAt && (
            <DateColumnMenu at={dateMenuAt} current={shownDate} onPick={setDateColumn} onClose={closeDateMenu} />
          )}
        </div>
      )}

      <div
        ref={scrollRef}
        className={containerClass}
        style={{ ...colVars, ['--icon-cell-h' as any]: `${icon.h}px` }}
        tabIndex={0}
        role="listbox"
        aria-multiselectable="true"
        aria-label={`${folderLabel}, ${displayEntries.length} ${displayEntries.length === 1 ? 'item' : 'items'}${searchQuery ? ` matching “${searchQuery}”` : ''}`}
        aria-orientation={isIcons ? 'horizontal' : 'vertical'}
        aria-busy={loading || undefined}
        onKeyDown={handleKeyDown}
        onMouseDown={handleContainerMouseDown}
        onContextMenu={e => {
          e.preventDefault();
          store.getState().setContextMenu({ x: e.clientX, y: e.clientY, targetPath: null });
        }}
      >
        {loading && (
          <div className="loading-wrap"><div className="spinner" /></div>
        )}

        {error && !loading && (
          <div className="error-banner" role="alert">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z" />
            </svg>
            {error}
          </div>
        )}

        {showEmpty && (
          <div className="empty-state" role="status">
            <svg width="40" height="40" viewBox="0 0 24 24" fill="currentColor">
              <path d="M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm0 12H4V8h16v10z" />
            </svg>
            <p>{searchQuery ? `No results for “${searchQuery}”` : 'This folder is empty'}</p>
            {searchQuery && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => {
                const s = store.getState();
                s.setSearchQuery('');
                s.openToolModal({ kind: 'find', dir: currentPath, mode: 'file', query: searchQuery });
              }}>Search This Mac</button>
            )}
          </div>
        )}

        {!loading && !error && displayEntries.length > 0 && (
          <div className="virtual-canvas" role="presentation" style={{ height: totalHeight }}>
            <div
              role="presentation"
              className={`virtual-window ${isIcons ? 'icons-grid' : ''}`}
              style={{
                transform: `translateY(${offsetY}px)`,
                ['--icon-cols' as any]: perRow,
              }}
            >
              {visible.map(item => {
                if (grouped) {
                  const r = item as VisualRow;
                  return r.kind === 'header' ? (
                    <GroupHeader key={`g:${r.label}`} label={r.label} count={r.count} />
                  ) : (
                    <DetailsRow
                      key={r.entry.path}
                      entry={r.entry}
                      isDropTarget={dropTarget?.kind === 'dir' && dropTarget.path === r.entry.path}
                      h={handlers}
                    />
                  );
                }
                const entry = item as FileEntry;
                return isIcons ? (
                  <IconCell key={entry.path} entry={entry} isDropTarget={dropTarget?.kind === 'dir' && dropTarget.path === entry.path} h={handlers} />
                ) : viewMode === 'list' ? (
                  <ListRow key={entry.path} entry={entry} isDropTarget={dropTarget?.kind === 'dir' && dropTarget.path === entry.path} h={handlers} />
                ) : (
                  <DetailsRow key={entry.path} entry={entry} isDropTarget={dropTarget?.kind === 'dir' && dropTarget.path === entry.path} h={handlers} />
                );
              })}
            </div>

            {rbRect && (
              <div
                className="rubber-band"
                style={{ left: rbRect.x, top: rbRect.y, width: rbRect.w, height: rbRect.h }}
              />
            )}
          </div>
        )}
      </div>
    </>
  );
}
