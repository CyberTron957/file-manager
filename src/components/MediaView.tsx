import { useEffect, useState } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import type { FileEntry } from '../types';
import type { PreviewKind } from '../preview/kind';
import { FileIcon } from './FileIcon';
import { getFileType, formatSize } from '../utils';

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
export function MediaView({ entry, kind }: MediaViewProps) {
  const url = assetUrl(entry.path);
  const [failed, setFailed] = useState(false);
  // A new file gets a fresh chance to load.
  useEffect(() => setFailed(false), [entry.path]);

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
      <div className="preview-media preview-media-image">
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
          src={url}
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
      <embed
        key={entry.path}
        className="preview-pdf"
        src={url}
        type="application/pdf"
      />
    </div>
  );
}
