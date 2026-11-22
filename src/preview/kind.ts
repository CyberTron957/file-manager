import type { FileEntry } from '../types';

export type PreviewKind =
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'markdown'
  | 'document'
  | 'text';

/**
 * Image formats WebKit decodes natively. Deliberately conservative: a format
 * listed here but unsupported would render as a broken image, which is worse
 * than falling through to the text/binary path where the user at least gets an
 * explanation. `MediaView` still handles a decode failure defensively.
 *
 * HEIC/HEIF are included because WebKit on macOS decodes them, which is exactly
 * the case a Finder replacement cannot afford to miss.
 */
const IMAGE_EXTS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico',
  'avif', 'heic', 'heif', 'tif', 'tiff',
]);

/** Containers/codecs AVFoundation can play through a WebKit `<video>` element. */
const VIDEO_EXTS = new Set(['mp4', 'm4v', 'mov', 'webm']);

const AUDIO_EXTS = new Set(['mp3', 'm4a', 'aac', 'wav', 'aiff', 'flac', 'opus', 'ogg']);

const MARKDOWN_EXTS = new Set(['md', 'markdown', 'mdown', 'mkd', 'mdx']);

/**
 * Office, iWork and OpenDocument files: binary containers the webview can't
 * render, but macOS's own Quick Look generators can — the same ones Finder's
 * Space bar uses. RTF is text on disk, yet its source is unreadable markup.
 */
const DOCUMENT_EXTS = new Set([
  'doc', 'docx', 'dot', 'dotx', 'ppt', 'pptx', 'pps', 'ppsx', 'pot', 'potx',
  'xls', 'xlsx', 'xlsm', 'xlt', 'xltx',
  'key', 'pages', 'numbers',
  'odt', 'ods', 'odp', 'rtf', 'rtfd', 'webarchive',
]);

/**
 * Which renderer a file should get.
 *
 * `text` is the fallback for everything, including formats we cannot display
 * inline — the text reader then decides between showing source and reporting
 * that the file is binary. That keeps the "unknown file" path in one place
 * rather than duplicating a not-supported state per media type.
 */
export function previewKind(entry: Pick<FileEntry, 'ext' | 'is_dir'>): PreviewKind {
  if (entry.is_dir) return 'text';
  const ext = entry.ext.toLowerCase();

  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (ext === 'pdf') return 'pdf';
  if (MARKDOWN_EXTS.has(ext)) return 'markdown';
  if (DOCUMENT_EXTS.has(ext)) return 'document';
  return 'text';
}

/** True when the kind is rendered from a URL rather than from read text. */
export function isMediaKind(kind: PreviewKind): boolean {
  return kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'pdf';
}

/**
 * Markdown is read as text like source code, but offers a rendered view as
 * well, so it needs the text pipeline *and* a toggle.
 */
export function needsTextRead(kind: PreviewKind): boolean {
  return kind === 'text' || kind === 'markdown';
}
