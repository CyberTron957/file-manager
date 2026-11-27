import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { EditorView } from '@codemirror/view';
import { invoke } from '@tauri-apps/api/core';
import type { DirListing, FileEntry } from '../types';
import { useAppStore } from '../store';
import { useRemoteCopy } from '../hooks/useRemoteCopy';
import { isRemote } from '../remote';
import { previewTarget, isDirty } from '../store/selectors';
import { useTextPreview } from '../hooks/useTextPreview';
import { previewKind, isMediaKind, needsTextRead } from '../preview/kind';
import type { CursorInfo } from '../editor/CodeView';
import { FileIcon } from './FileIcon';
import { MediaView, fileVersion } from './MediaView';
import { DocumentView, HtmlSiteView } from './DocumentView';
import { isPinchMessage } from '../preview/frameDoc';
import { PreviewFooter } from './PreviewFooter';
import { getFileType, formatSize, formatDate } from '../utils';
import { MAX_PREVIEW_BYTES } from './previewConstants';

/**
 * CodeMirror and its grammars are a large dependency that only matters once a
 * text file is actually previewed, so the whole editor is a separate chunk.
 */
const CodeView = lazy(() =>
  import('../editor/CodeView').then(m => ({ default: m.CodeView }))
);

/** marked + DOMPurify are only needed for Markdown, so they load on demand too. */
const MarkdownView = lazy(() =>
  import('./MarkdownView').then(m => ({ default: m.MarkdownView }))
);

/**
 * What a folder holds: item count (one shallow listing) and, once the
 * details view's size walk has reached it, the recursive size.
 */
function FolderSummary({ entry }: { entry: FileEntry }) {
  const size = useAppStore(s => s.folderSizes[entry.path]);
  const showHidden = useAppStore(s => s.showHidden);
  const [count, setCount] = useState<number | 'error' | null>(null);

  useEffect(() => {
    let dead = false;
    setCount(null);
    try {
      invoke<DirListing>('list_directory', { path: entry.path, showHidden })
        .then(l => { if (!dead) setCount(l.entries.length); })
        .catch(() => { if (!dead) setCount('error'); });
    } catch {
      setCount('error');
    }
    return () => { dead = true; };
  }, [entry.path, showHidden]);

  let hint = 'Folder';
  if (count === 'error') hint = "Folder · can't read its contents";
  else if (count !== null) {
    hint = count === 0 ? 'Empty folder' : `${count} item${count === 1 ? '' : 's'}`;
    if (count > 0 && size != null) hint += ` · ${formatSize(size, false)}`;
  }
  return (
    <div className="preview-empty">
      <FileIcon type="folder" size={48} />
      <div className="preview-empty-title">{entry.name}</div>
      <div className="preview-empty-hint">{hint}</div>
    </div>
  );
}

/** Zoom stops, as fractions of the fitted size — the same ladder as Preview. */
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];
const ZOOM_MIN = ZOOM_STEPS[0];
const ZOOM_MAX = ZOOM_STEPS[ZOOM_STEPS.length - 1];

function stepZoom(z: number, dir: 1 | -1): number {
  if (dir > 0) return ZOOM_STEPS.find(s => s > z + 0.001) ?? ZOOM_MAX;
  return [...ZOOM_STEPS].reverse().find(s => s < z - 0.001) ?? ZOOM_MIN;
}

const clampZoom = (z: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));

export interface PreviewPaneProps {
  /** What the × button does; defaults to closing Quick Look in this window. */
  onClose?: () => void;
  /**
   * The pane fills its own window: ⌘+ / ⌘− / ⌘0 zoom (in a file window those
   * keys size the icons), and the header leaves room for the window buttons
   * and drags the window.
   */
  standalone?: boolean;
  /** Header press on empty space — the standalone window starts a move. */
  onHeaderDrag?: (e: React.MouseEvent) => void;
}

/**
 * The docked preview panel.
 *
 * Routing happens on the file's kind: media renders straight from disk through
 * the asset protocol, Markdown offers rendered and source views, and everything
 * else goes through the text reader, which decides between source and a
 * "binary file" card.
 */
export function PreviewPane({ onClose, standalone = false, onHeaderDrag }: PreviewPaneProps = {}) {
  // `previewTarget` returns an entry already held in `entries`, so the
  // reference is stable between renders and this selector will not loop.
  const selected = useAppStore(previewTarget);
  // A server file is previewed from a local copy; the header still shows the real one.
  const remoteCopy = useRemoteCopy(selected);
  const head = selected;
  const target = remoteCopy.pending || remoteCopy.error ? null : (remoteCopy.entry ?? selected);
  const togglePreview = useAppStore(s => s.togglePreview);

  const kind = target ? previewKind(target) : 'text';
  const isMedia = Boolean(target) && !target!.is_dir && isMediaKind(kind);

  /** Rendered by default for Markdown and HTML; a toggle switches to source. */
  const [showSource, setShowSource] = useState(false);
  const isHtml = Boolean(target) && !target!.is_dir && kind === 'text' && /^(html?|xhtml)$/i.test(target!.ext);

  // Media never goes through the text reader — no point pulling a 40 MB video
  // through IPC to decide it is not text.
  const previewPath =
    target && !target.is_dir && needsTextRead(kind) ? target.path : null;
  const { status, data, error } = useTextPreview(previewPath, target ? fileVersion(target) : undefined);

  const editing = useAppStore(s => s.editing);
  const toggleEditing = useAppStore(s => s.toggleEditing);
  const buffer = useAppStore(s => (previewPath ? s.buffers[previewPath] : undefined));
  const dirty = useAppStore(s => isDirty(s, previewPath));
  const saving = useAppStore(s => s.savingPath === previewPath);
  const openBuffer = useAppStore(s => s.openBuffer);
  const updateBuffer = useAppStore(s => s.updateBuffer);
  const revertBuffer = useAppStore(s => s.revertBuffer);
  const saveBuffer = useAppStore(s => s.saveBuffer);

  const isText = status === 'ready' && data !== null && !data.is_binary;
  /**
   * A truncated read holds only the first slice of the file, so writing it back
   * would delete everything past the cap. Such files are never editable, and no
   * buffer is created for them at all — the guard is structural, not just a
   * disabled button.
   */
  const editable = isText && !data!.truncated && !isRemote(selected?.path);

  useEffect(() => {
    if (!previewPath || !editable || !data) return;
    openBuffer(previewPath, data.content, data.modified);
  }, [previewPath, editable, data, openBuffer]);

  // Prefer the buffer so unsaved edits survive navigating away and back.
  const shownContent = buffer?.text ?? data?.content ?? '';

  // Editing Markdown implies looking at the source.
  const markdownRendered = kind === 'markdown' && !showSource && !editing;
  // HTML shows as the website it is; Source (or editing) shows the markup.
  const htmlRendered = isHtml && !showSource && !editing;
  const rendered = markdownRendered || htmlRendered;

  // The live editor, for the footer's find and go-to-line buttons. A ref rather
  // than state: the view identity never changes, and storing it would re-render
  // the panel on editor mount for no benefit.
  const viewRef = useRef<EditorView | null>(null);
  const [cursor, setCursor] = useState<CursorInfo | null>(null);
  const [language, setLanguage] = useState('');

  // Position and language are meaningless across a file switch, and stale text
  // would be worse than none while the next document loads.
  useEffect(() => {
    setCursor(null);
    setLanguage('');
  }, [previewPath]);

  const onViewReady = useCallback((v: EditorView | null) => {
    viewRef.current = v;
  }, []);

  const runFind = useCallback(async () => {
    const { runFind: run } = await import('../editor/CodeView');
    run(viewRef.current);
  }, []);

  const runGoToLine = useCallback(async () => {
    const { runGoToLine: run } = await import('../editor/CodeView');
    run(viewRef.current);
  }, []);

  const save = () => {
    if (previewPath) void saveBuffer(previewPath);
    return true;
  };

  // ── Zoom ────────────────────────────────────────────────
  // 1 = fitted. Every file opens fitted, as in Finder's Quick Look.
  const [zoom, setZoom] = useState(1);
  useEffect(() => { setZoom(1); }, [target?.path]);
  // Everything that has something to look at zooms; only audio doesn't.
  const zoomable = Boolean(target) && !target!.is_dir && kind !== 'audio' &&
    (isMedia || kind === 'document' || (status === 'ready' && data !== null));
  const zoomBy = useCallback((dir: 1 | -1) => setZoom(z => stepZoom(z, dir)), []);
  // CodeMirror caches line heights; a font-size change needs a re-measure.
  useEffect(() => { viewRef.current?.requestMeasure(); }, [zoom]);

  useEffect(() => {
    if (!standalone || !zoomable) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === '=' || e.key === '+') zoomBy(1);
      else if (e.key === '-' || e.key === '_') zoomBy(-1);
      else if (e.key === '0') setZoom(1);
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [standalone, zoomable, zoomBy]);

  // Trackpad pinch: WebKit's gesture events, and ctrl+wheel (how a pinch
  // arrives in other engines and from some mice). Framed previews (Office
  // files, HTML) forward theirs by postMessage — see preview/frameDoc.ts.
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = bodyRef.current;
    if (!el || !zoomable) return;
    let start = 1;
    const begin = () => setZoom(z => (start = z));
    const pinch = (scale: number) => { if (scale > 0) setZoom(clampZoom(start * scale)); };
    const wheel = (dy: number) => setZoom(z => clampZoom(z * Math.exp(-dy / 100)));
    const onStart = (e: Event) => { e.preventDefault(); begin(); };
    const onChange = (e: Event) => {
      e.preventDefault();
      pinch((e as unknown as { scale: number }).scale);
    };
    const onEnd = (e: Event) => e.preventDefault();
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      wheel(e.deltaY);
    };
    const onMessage = (e: MessageEvent) => {
      if (!isPinchMessage(e.data)) return;
      const frame = [...el.querySelectorAll('iframe')].some(f => f.contentWindow === e.source);
      if (!frame) return;
      const d = e.data;
      if (d.__pz === 'start') begin();
      else if (d.__pz === 'change') pinch(d.v);
      else if (d.__pz === 'wheel') wheel(d.v);
      else if (d.__pz === 'key') {
        if (d.v === '=' || d.v === '+') zoomBy(1);
        else if (d.v === '-' || d.v === '_') zoomBy(-1);
        else if (d.v === '0') setZoom(1);
      }
    };
    el.addEventListener('gesturestart', onStart);
    el.addEventListener('gesturechange', onChange);
    el.addEventListener('gestureend', onEnd);
    el.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('message', onMessage);
    return () => {
      el.removeEventListener('gesturestart', onStart);
      el.removeEventListener('gesturechange', onChange);
      el.removeEventListener('gestureend', onEnd);
      el.removeEventListener('wheel', onWheel);
      window.removeEventListener('message', onMessage);
    };
  }, [zoomable, zoomBy]);
  const zoomed = zoomable && Math.abs(zoom - 1) > 0.001;

  return (
    <aside className={`preview-pane${standalone ? ' is-standalone' : ''}`} aria-label="Preview">
      <div
        className="preview-header"
        onMouseDown={e => {
          if (e.button !== 0 || (e.target as HTMLElement).closest('button, input, a')) return;
          onHeaderDrag?.(e);
        }}
      >
        {head ? (
          <>
            <span className="preview-icon">
              <FileIcon type={getFileType(head)} size={15} />
            </span>
            <div className="preview-titles">
              <div className="preview-title" title={head.path}>
                {head.name}
                {dirty && <span className="preview-dirty-dot" title="Unsaved changes">●</span>}
              </div>
              <div className="preview-subtitle">
                {head.is_dir ? 'Folder' : formatSize(head.size, false)}
                <span className="preview-dot">·</span>
                {formatDate(head.modified)}
                {isText && (
                  <>
                    <span className="preview-dot">·</span>
                    {data!.line_count} line{data!.line_count === 1 ? '' : 's'}
                  </>
                )}
              </div>
            </div>
          </>
        ) : (
          <div className="preview-titles">
            <div className="preview-title preview-title-muted">Preview</div>
          </div>
        )}

        {kind === 'markdown' && isText && !editing && (
          <button
            className="preview-action preview-action-ghost"
            onClick={() => setShowSource(v => !v)}
            title={showSource ? 'Show rendered Markdown' : 'Show Markdown source'}
          >
            {showSource ? 'Rendered' : 'Source'}
          </button>
        )}

        {isHtml && isText && !editing && (
          <button
            className="preview-action preview-action-ghost"
            onClick={() => setShowSource(v => !v)}
            title={showSource ? 'Show the page as a website' : 'Show the HTML source'}
            aria-pressed={!showSource}
          >
            {showSource ? 'Website' : 'Source'}
          </button>
        )}

        {editable && (
          <>
            {dirty && (
              <button
                className="preview-action"
                onClick={save}
                disabled={saving}
                title="Save (⌘S)"
              >
                {saving ? 'Saving…' : 'Save'}
              </button>
            )}
            {dirty && !saving && (
              <button
                className="preview-action preview-action-ghost"
                onClick={() => previewPath && revertBuffer(previewPath)}
                title="Discard unsaved changes"
              >
                Revert
              </button>
            )}
            <button
              className="preview-close"
              onClick={toggleEditing}
              title={editing ? 'Done editing (⌘E)' : 'Edit (⌘E)'}
              aria-label={editing ? 'Stop editing' : 'Edit file'}
              aria-pressed={editing}
              style={{ color: editing ? 'var(--accent)' : undefined }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
                <path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 000-1.41l-2.34-2.34a1 1 0 00-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z" />
              </svg>
            </button>
          </>
        )}

        {zoomable && (
          <div className="preview-zoom" role="group" aria-label="Zoom">
            <button
              className="preview-zoom-btn"
              onClick={() => zoomBy(-1)}
              disabled={zoom <= ZOOM_MIN + 0.001}
              title={standalone ? 'Zoom out (⌘−)' : 'Zoom out'}
              aria-label="Zoom out"
            >−</button>
            <button
              className="preview-zoom-level"
              onClick={() => setZoom(1)}
              title={standalone ? 'Fit (⌘0)' : 'Fit'}
              aria-label={`Zoom ${Math.round(zoom * 100)}%, click to fit`}
            >{Math.round(zoom * 100)}%</button>
            <button
              className="preview-zoom-btn"
              onClick={() => zoomBy(1)}
              disabled={zoom >= ZOOM_MAX - 0.001}
              title={standalone ? 'Zoom in (⌘+)' : 'Zoom in'}
              aria-label="Zoom in"
            >+</button>
          </div>
        )}

        <button
          className="preview-close"
          onClick={onClose ?? togglePreview}
          title="Close preview (Space)"
          aria-label="Close preview"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
            <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" />
          </svg>
        </button>
      </div>

      <ConflictBanner path={previewPath} />

      <div
        ref={bodyRef}
        className={`preview-body${zoomed ? ' is-zoomed' : ''}`}
        style={zoomed ? { ['--pz' as string]: zoom } : undefined}
      >
        {remoteCopy.pending && (
          <div className="preview-empty">
            <div className="preview-empty-hint">Downloading from the server…</div>
          </div>
        )}
        {remoteCopy.error && (
          <div className="preview-empty">
            <div className="preview-empty-title">Can't preview this file</div>
            <div className="preview-empty-hint">{remoteCopy.error}</div>
          </div>
        )}
        {!head && (
          <div className="preview-empty">
            <svg width="34" height="34" viewBox="0 0 24 24" fill="currentColor" opacity="0.35">
              <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6zm4 18H6V4h7v5h5v11z" />
            </svg>
            <div className="preview-empty-title">Nothing selected</div>
            <div className="preview-empty-hint">Select a file to preview it here</div>
          </div>
        )}

        {target?.is_dir && <FolderSummary key={target.path} entry={target} />}

        {target && !target.is_dir && isMedia && (
          <MediaView
            entry={target}
            kind={kind as 'image' | 'video' | 'audio' | 'pdf'}
            zoom={zoomed ? zoom : 1}
          />
        )}

        {target && !target.is_dir && !isMedia && status === 'loading' && (
          <div className="preview-empty">
            <div className="preview-empty-hint">Loading…</div>
          </div>
        )}

        {target && !target.is_dir && !isMedia && status === 'error' && (
          <div className="preview-empty">
            <div className="preview-empty-title">Can't preview this file</div>
            <div className="preview-empty-hint">{error}</div>
          </div>
        )}

        {target && !target.is_dir && kind === 'document' && (
          <DocumentView entry={target} zoom={zoomed ? zoom : 1} />
        )}

        {/* Binary to the text reader — Quick Look may still know the format. */}
        {target && !target.is_dir && !isMedia && status === 'ready' && data?.is_binary && (
          <DocumentView entry={target} zoom={zoomed ? zoom : 1} />
        )}

        {isText && markdownRendered && (
          <Suspense fallback={
            <div className="preview-empty"><div className="preview-empty-hint">Rendering…</div></div>
          }>
            <MarkdownView content={shownContent} path={target!.path} />
          </Suspense>
        )}

        {isText && htmlRendered && (
          <HtmlSiteView
            entry={target!}
            html={shownContent}
            truncated={data!.truncated}
            zoom={zoomed ? zoom : 1}
          />
        )}

        {isText && !rendered && (
          <div className="preview-code-wrap">
            <Suspense fallback={
              <div className="preview-empty"><div className="preview-empty-hint">Loading editor…</div></div>
            }>
              <CodeView
                content={shownContent}
                filename={target!.name}
                editable={editable && editing}
                onChange={text => previewPath && updateBuffer(previewPath, text)}
                onSave={save}
                onViewReady={onViewReady}
                onCursorChange={setCursor}
                onLanguageChange={setLanguage}
              />
            </Suspense>
            {data!.truncated && (
              <div className="preview-truncated-note">
                Showing the first {formatSize(MAX_PREVIEW_BYTES, false)} of {formatSize(data!.total_size, false)}.
                This file is read-only because saving it would discard the rest.
              </div>
            )}
          </div>
        )}
      </div>

      {isText && !rendered && (
        <PreviewFooter
          language={language}
          lineCount={data!.line_count}
          cursor={cursor}
          dirty={dirty}
          truncated={data!.truncated}
          onFind={runFind}
          onGoToLine={runGoToLine}
        />
      )}
    </aside>
  );
}

/**
 * Shown when a save was refused because the file changed on disk. Overwriting
 * is offered, but only as an explicit choice.
 */
function ConflictBanner({ path }: { path: string | null }) {
  const conflict = useAppStore(s => s.conflict);
  const saveBuffer = useAppStore(s => s.saveBuffer);
  const dismissConflict = useAppStore(s => s.dismissConflict);

  if (!conflict || !path || conflict.path !== path) return null;

  return (
    <div className="preview-conflict" role="alert">
      <div className="preview-conflict-text">
        This file changed on disk at {formatDate(conflict.diskModified)}. Saving now
        would overwrite those changes.
      </div>
      <div className="preview-conflict-actions">
        <button
          className="preview-action preview-action-danger"
          onClick={() => void saveBuffer(path, true)}
        >
          Overwrite
        </button>
        <button className="preview-action preview-action-ghost" onClick={dismissConflict}>
          Cancel
        </button>
      </div>
    </div>
  );
}
