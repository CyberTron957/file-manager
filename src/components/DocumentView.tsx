import { useCallback, useEffect, useRef, useState } from 'react';
import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import type { FileEntry } from '../types';
import { FileIcon } from './FileIcon';
import { PdfEmbed, fileVersion } from './MediaView';
import { PdfPagesView } from './PdfPagesView';
import { getFileType, formatSize } from '../utils';
import { framedDocument } from '../preview/frameDoc';

/** What the `quicklook_preview` command returns. */
interface QuickLookPreview {
  file: string;
  kind: 'html' | 'pdf' | 'image' | 'text';
}

/**
 * Quick Look lays slides out at a fixed 960 px (plus margins). In a panel
 * narrower than that, a presentation is scaled down whole — like Finder's
 * Quick Look — instead of showing a cropped corner of each slide. Documents
 * and spreadsheets reflow or scroll on their own, so they keep 1:1 text.
 */
const SLIDE_PAGE_W = 980;
const SLIDE_EXTS = new Set(['ppt', 'pptx', 'pps', 'ppsx', 'pot', 'potx', 'key', 'odp']);

/**
 * The content-box size of whichever element the returned ref lands on. A
 * callback ref, because the measured box only mounts once the preview is
 * ready — an effect keyed on a ref object would miss it.
 */
function useBoxSize(): [(el: HTMLElement | null) => void, { w: number; h: number } | null] {
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const ro = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: HTMLElement | null) => {
    ro.current?.disconnect();
    ro.current = null;
    if (!el || typeof ResizeObserver === 'undefined') return;
    ro.current = new ResizeObserver(([e]) => {
      const w = e.contentRect.width, h = e.contentRect.height;
      setSize(prev => (prev && prev.w === w && prev.h === h ? prev : { w, h }));
    });
    ro.current.observe(el);
  }, []);
  useEffect(() => () => ro.current?.disconnect(), []);
  return [ref, size];
}

type State =
  | { status: 'loading' }
  | { status: 'ready'; preview: QuickLookPreview }
  | { status: 'none' }
  | { status: 'error'; message: string };

/**
 * An `asset:` URL whose directory part survives relative resolution.
 *
 * `convertFileSrc` encodes the whole path as one segment (`/%2FUsers%2F…`),
 * so a page loaded from it resolves `Attachment1.pdf` against the server root.
 * Quick Look's HTML previews reference their slides and stylesheets that way,
 * so only the leading slash is folded into the first segment here and the rest
 * keep real separators. The asset handler percent-decodes the whole path, so
 * both spellings name the same file.
 */
export function dirAwareAssetUrl(path: string): string | null {
  try {
    const [, first = '', ...rest] = path.split('/');
    const head = convertFileSrc('/' + first);
    return [head, ...rest.map(encodeURIComponent)].join('/');
  } catch {
    return null;
  }
}

/**
 * Slides, documents and spreadsheets, rendered by the system's Quick Look
 * generators (the ones Finder's Space bar uses) and shown from the dumped
 * preview bundle.
 *
 * Also the last resort for files the text reader calls binary: Quick Look
 * knows many formats this app doesn't. When it has nothing either, the
 * familiar "No preview available" card is shown.
 */
export function DocumentView({ entry, zoom = 1 }: { entry: FileEntry; zoom?: number }) {
  const [state, setState] = useState<State>({ status: 'loading' });

  useEffect(() => {
    let dead = false;
    setState({ status: 'loading' });
    invoke<QuickLookPreview | null>('quicklook_preview', { path: entry.path })
      .then(p => {
        if (dead) return;
        setState(p && typeof p.file === 'string' ? { status: 'ready', preview: p } : { status: 'none' });
      })
      .catch(e => { if (!dead) setState({ status: 'error', message: String(e) }); });
    return () => { dead = true; };
  }, [entry.path, entry.modified]);

  if (state.status === 'loading') {
    return (
      <div className="preview-empty">
        <div className="preview-empty-hint">Rendering preview…</div>
      </div>
    );
  }

  const url = state.status === 'ready' ? dirAwareAssetUrl(state.preview.file) : null;
  if (state.status !== 'ready' || !url) {
    return (
      <div className="preview-empty">
        <FileIcon type={getFileType(entry)} size={34} />
        <div className="preview-empty-title">No preview available</div>
        <div className="preview-empty-hint">
          {state.status === 'error'
            ? state.message
            : `${formatSize(entry.size, false)} · ${entry.ext.toUpperCase() || 'unknown format'}`}
        </div>
      </div>
    );
  }

  const { kind } = state.preview;
  if (kind === 'image') {
    return (
      <div className="preview-media preview-media-image">
        <img src={url} alt={entry.name} className="preview-image" />
      </div>
    );
  }
  if (kind === 'pdf') {
    return (
      <div className="preview-media preview-media-pdf">
        <PdfPagesView
          key={state.preview.file}
          path={state.preview.file}
          version={fileVersion(entry)}
          zoom={zoom}
          fallback={() => <PdfEmbed key={url} url={url} />}
        />
      </div>
    );
  }
  // HTML (and plain text). Presentations are scaled down whole to fit.
  return (
    <FetchedFrame
      key={url}
      url={url}
      title={`Preview of ${entry.name}`}
      fitWidth={SLIDE_EXTS.has(entry.ext.toLowerCase()) ? SLIDE_PAGE_W : null}
      zoom={zoom}
    />
  );
}

/** The folder part of a dir-aware asset URL, for <base href>. */
const folderOf = (url: string | null) => (url ? url.slice(0, url.lastIndexOf('/') + 1) : null);

/**
 * A sandboxed frame showing an HTML document, zoomable like the rest of the
 * preview. Zoom works like a browser's: the frame is laid out smaller and
 * scaled up to fill the pane, so text grows and the document scrolls inside
 * its own frame. (CSS zoom would only resize the frame, not what's in it.)
 *
 * Sandboxed without same-origin: page scripts run (spreadsheet previews need
 * their sheet tabs, websites need theirs) but nothing in the frame can reach
 * the app. Pinch and ⌘± inside it are forwarded to the preview (frameDoc.ts).
 */
export function ScaledFrame({ srcDoc, src, title, fitWidth = null, zoom = 1, forms = false }: {
  srcDoc?: string;
  src?: string;
  title: string;
  /** Lay the document out this wide and scale it down to fit narrower panes. */
  fitWidth?: number | null;
  zoom?: number;
  /** Let forms submit (a website preview); Office previews have none. */
  forms?: boolean;
}) {
  const [boxRef, box] = useBoxSize();
  const fit = fitWidth && box && box.w < fitWidth ? box.w / fitWidth : 1;
  const scale = fit * zoom;
  return (
    <div className="preview-media preview-media-doc" ref={boxRef}>
      <iframe
        className="preview-doc-frame"
        style={scale !== 1 && box ? {
          width: box.w / scale,
          height: box.h / scale,
          transform: `scale(${scale})`,
        } : undefined}
        srcDoc={srcDoc}
        src={srcDoc == null ? src : undefined}
        title={title}
        sandbox={forms ? 'allow-scripts allow-forms' : 'allow-scripts'}
        tabIndex={-1}
      />
    </div>
  );
}

/**
 * Quick Look's HTML, read and re-served through srcdoc so it carries the
 * pinch forwarder; shown straight from its URL if it can't be read.
 */
function FetchedFrame({ url, title, fitWidth, zoom }: {
  url: string; title: string; fitWidth: number | null; zoom: number;
}) {
  const [doc, setDoc] = useState<string | null | 'direct'>(null);
  useEffect(() => {
    let live = true;
    fetch(url)
      .then(r => (r.ok ? r.text() : Promise.reject(r.status)))
      .then(t => { if (live) setDoc(framedDocument(t, folderOf(url))); })
      .catch(() => { if (live) setDoc('direct'); });
    return () => { live = false; };
  }, [url]);
  if (doc === null) {
    return <div className="preview-empty"><div className="preview-empty-hint">Rendering preview…</div></div>;
  }
  return doc === 'direct'
    ? <ScaledFrame src={url} title={title} fitWidth={fitWidth} zoom={zoom} />
    : <ScaledFrame srcDoc={doc} title={title} fitWidth={fitWidth} zoom={zoom} />;
}

/**
 * An HTML file shown as a website. Built from the text the preview already
 * read (so unsaved edits show up live), with the file's folder as its base so
 * its stylesheets, scripts and images load. A file too big to read whole is
 * loaded straight from disk instead.
 */
export function HtmlSiteView({ entry, html, truncated, zoom = 1 }: {
  entry: FileEntry; html: string; truncated: boolean; zoom?: number;
}) {
  const url = dirAwareAssetUrl(entry.path);
  const title = `${entry.name} as a website`;
  if (truncated || !url) return <ScaledFrame src={url ?? undefined} title={title} zoom={zoom} forms />;
  return <ScaledFrame srcDoc={framedDocument(html, folderOf(url))} title={title} zoom={zoom} forms />;
}
