import { useEffect, useState } from 'react';
import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import type { FileEntry } from '../types';
import type { PreviewKind } from '../preview/kind';
import { FileIcon } from './FileIcon';
import { getFileType, formatSize, archiveSplit } from '../utils';

/**
 * Turns a filesystem path into an `asset:` URL the WebView can load.
 *
 * Wrapped because `convertFileSrc` throws outside the app shell (tests, plain
 * `vite preview`), and a thrown converter would take down the whole panel.
 */
function assetUrl(path: string): string | null {
  try {
    return convertFileSrc(path);
  } catch {
    return null;
  }
}

interface MediaViewProps {
  entry: FileEntry;
  kind: Exclude<PreviewKind, 'text' | 'markdown'>;
}

/**
 * Renders images, video, audio and PDFs straight from disk via the asset
 * protocol, so nothing is copied through IPC — essential for video, which needs
 * range requests to seek, and welcome for large images.
 */
/** Formats that can carry transparency — only these get the checkerboard. */
const ALPHA_EXTS = new Set(['png', 'gif', 'webp', 'svg', 'ico', 'tif', 'tiff', 'avif', 'heic', 'heif', 'bmp']);

export function MediaView({ entry, kind }: MediaViewProps) {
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
  }, [entry.path]);

  const url = resolved ? assetUrl(resolved) : null;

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
        <img
          src={url}
          alt={entry.name}
          className="preview-image"
          onError={() => setFailed(true)}
        />
      </div>
    );
  }

  if (kind === 'video') {
    return (
      <div className="preview-media">
        {/* `key` forces a fresh element per file; reusing one leaves the
            previous frame on screen while the next loads. */}
        <video
          key={entry.path}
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
          key={entry.path}
          className="preview-audio"
          src={url}
          controls
          preload="metadata"
          onError={() => setFailed(true)}
        />
      </div>
    );
  }

  // PDF. `<embed>` hands off to WebKit's built-in viewer, which gives paging and
  // text selection for free rather than shipping a JS renderer.
  return (
    <div className="preview-media">
      <PdfEmbed key={entry.path} url={url} />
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
  return (
    <embed
      className="preview-pdf"
      src={`${url}${url.includes('?') ? '&' : '?'}v=${nonce}`}
      type="application/pdf"
    />
  );
}
