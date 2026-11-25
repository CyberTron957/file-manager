import { useCallback, useEffect, useRef, useState } from 'react';
import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import type { FileEntry } from '../types';
import type { PreviewKind } from '../preview/kind';
import { FileIcon } from './FileIcon';
import { getFileType, formatSize, archiveSplit } from '../utils';
import { PdfPagesView } from './PdfPagesView';

/**
 * Turns a filesystem path into an `asset:` URL the WebView can load.
 *
 * Wrapped because `convertFileSrc` throws outside the app shell (tests, plain
 * `vite preview`), and a thrown converter would take down the whole panel.
 */
function assetUrl(path: string, version?: string): string | null {
  try {
    const url = convertFileSrc(path);
    return version ? withVersion(url, version) : url;
  } catch {
    return null;
  }
}

/**
 * Tags an asset URL with the file's size and mtime. WebKit caches what it
 * loaded from a URL, so without this a file rewritten in place (an edited
 * photo, a re-exported PDF) kept showing its old pixels. The asset protocol
 * serves by path and ignores the query.
 */
export function withVersion(url: string, version: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}v=${encodeURIComponent(version)}`;
}

/** Changes whenever the file's content does, as far as the listing can tell. */
export const fileVersion = (e: Pick<FileEntry, 'modified' | 'size'>) => `${e.modified}-${e.size}`;

interface MediaViewProps {
  entry: FileEntry;
  kind: Exclude<PreviewKind, 'text' | 'markdown'>;
  /** Image zoom, relative to the fitted size (1 = fit). */
  zoom?: number;
}

/**
 * An image at `zoom` × its fitted size. Fitted = as large as fits the pane
 * but never above the image's own pixel size (small icons stay crisp);
 * zooming then scales from there in real pixels, so the pane scrolls over
 * an enlarged image instead of a blurry stretched one.
 */
function ZoomableImage({ url, alt, zoom, onError }: {
  url: string; alt: string; zoom: number; onError: () => void;
}) {
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [box, setBox] = useState<{ w: number; h: number } | null>(null);
  const ro = useRef<ResizeObserver | null>(null);
  const boxRef = useCallback((el: HTMLElement | null) => {
    ro.current?.disconnect();
    ro.current = null;
    if (!el || typeof ResizeObserver === 'undefined') return;
    ro.current = new ResizeObserver(([e]) => {
      const { width: w, height: h } = e.contentRect;
      setBox(prev => (prev && prev.w === w && prev.h === h ? prev : { w, h }));
    });
    ro.current.observe(el.parentElement ?? el);
  }, []);
  useEffect(() => () => ro.current?.disconnect(), []);
  useEffect(() => { setNatural(null); }, [url]);

  let size: { width: number; height: number } | undefined;
  if (natural && box && natural.w > 0 && natural.h > 0) {
    const fit = Math.min(1, box.w / natural.w, box.h / natural.h);
    size = { width: natural.w * fit * zoom, height: natural.h * fit * zoom };
  }
  return (
    <img
      ref={boxRef}
      src={url}
      alt={alt}
      className="preview-image"
      style={size ? { ...size, maxWidth: 'none', maxHeight: 'none', flexShrink: 0, margin: 'auto' } : undefined}
      onLoad={e => setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
      onError={onError}
    />
  );
}

/**
 * Renders images, video, audio and PDFs straight from disk via the asset
 * protocol, so nothing is copied through IPC — essential for video, which needs
 * range requests to seek, and welcome for large images.
 */
/** Formats that can carry transparency — only these get the checkerboard. */
const ALPHA_EXTS = new Set(['png', 'gif', 'webp', 'svg', 'ico', 'tif', 'tiff', 'avif', 'heic', 'heif', 'bmp']);

export function MediaView({ entry, kind, zoom = 1 }: MediaViewProps) {
  // Archive members aren't real files — `asset:` can't serve them. Extract
  // the member to a temp file first, then point the WebView at that. `null`
  // is "still resolving"; a failed extract leaves the path as-is so the
  // element errors into the `failed` fallback below.
  const [resolved, setResolved] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false); // a new file gets a fresh chance to load
    setResolved(null);
    const inside = archiveSplit(entry.path);
    if (!inside?.inner) {
      setResolved(entry.path);
      return;
    }
    let cancelled = false;
    invoke<string>('extract_archive_member', {
      archivePath: inside.archive,
      innerPath: inside.inner,
    })
      .then(p => { if (!cancelled) setResolved(p); })
      .catch(() => { if (!cancelled) setResolved(entry.path); });
    return () => { cancelled = true; };
  }, [entry.path, entry.modified, entry.size]);

  const version = fileVersion(entry);
  const url = resolved ? assetUrl(resolved, version) : null;

  if (resolved === null) {
    return (
      <div className="preview-empty">
        <div className="preview-empty-title">Loading…</div>
      </div>
    );
  }

  if (!url || failed) {
    return (
      <div className="preview-empty">
        <FileIcon type={getFileType(entry)} size={34} />
        <div className="preview-empty-title">Can't display this file</div>
        <div className="preview-empty-hint">
          {formatSize(entry.size, false)} · {entry.ext.toUpperCase() || 'unknown format'}
        </div>
      </div>
    );
  }

  if (kind === 'image') {
    return (
      <div className={`preview-media preview-media-image${ALPHA_EXTS.has(entry.ext) ? ' has-alpha' : ''}`}>
        <ZoomableImage url={url} alt={entry.name} zoom={zoom} onError={() => setFailed(true)} />
      </div>
    );
  }

  if (kind === 'video') {
    return (
      <div className="preview-media">
        {/* `key` forces a fresh element per file; reusing one leaves the
            previous frame on screen while the next loads. */}
        <video
          key={`${entry.path}|${version}`}
          className="preview-video"
          // The #t fragment makes WebKit decode a frame for the poster
          // instead of showing a black box until playback starts.
          src={`${url}#t=0.1`}
          controls
          preload="metadata"
          onError={() => setFailed(true)}
        />
      </div>
    );
  }

  if (kind === 'audio') {
    return (
      <div className="preview-media preview-media-audio">
        <FileIcon type="audio" size={44} />
        <div className="preview-empty-title">{entry.name}</div>
        <audio
          key={`${entry.path}|${version}`}
          className="preview-audio"
          src={url}
          controls
          preload="metadata"
          onError={() => setFailed(true)}
        />
      </div>
    );
  }

  // PDF: pages rendered by PDFKit, so the preview's zoom and pinch are the
  // only zoom. A PDF PDFKit can't open goes to WebKit's own viewer.
  return (
    <div className="preview-media preview-media-pdf">
      <PdfPagesView
        key={entry.path}
        path={resolved}
        version={version}
        zoom={zoom}
        fallback={() => <PdfEmbed key={`${entry.path}|${version}`} url={url} />}
      />
    </div>
  );
}

let pdfMounts = 0;

/**
 * WebKit's PDF viewer paints nothing — a flat grey box — when a URL it has
 * already shown is embedded again, which is every reopen of Quick Look and
 * every arrow back to a PDF. A query string unique to each mount makes it a
 * fresh load; the asset protocol serves by path alone and ignores it.
 */
export function PdfEmbed({ url }: { url: string }) {
  const [nonce] = useState(() => ++pdfMounts);
  // The sizer gives zoom (--pz, set by the preview) its scroll area: WebKit's
  // PDF viewer ignores CSS zoom and a wider box just recentres the pages,
  // but a scale transform does enlarge them, and the sizer grows by the same
  // factor so the pane can scroll over the result.
  return (
    <div className="pdf-sizer">
      <embed
        className="preview-pdf"
        src={`${url}${url.includes('?') ? '&' : '?'}n=${nonce}`}
        type="application/pdf"
      />
    </div>
  );
}
