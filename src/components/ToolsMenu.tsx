import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../store';
import type { FileEntry } from '../types';
import { DATA_EXTS, MD_EXTS, STRUCTURED_EXTS, TEXT_EXTS, VALIDATE_EXTS, WORDCOUNT_EXTS, convertTargets, exportMarkdown } from './tools/DataTools';
import { copyPaths } from './tools/FileTools';

/**
 * The Tools submenu of the item context menu: the jobs people otherwise
 * leave the app for, filtered to what fits the selection. Each section only
 * appears when every selected file is of its type.
 */

export const IMG_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'tiff', 'tif', 'heic', 'heif', 'webp', 'avif']);
export const DOC_EXTS = new Set(['txt', 'md', 'markdown', 'html', 'htm', 'rtf', 'rtfd', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'odt', 'ods', 'odp', 'csv']);
export const MEDIA_EXTS = new Set(['mp4', 'mov', 'mkv', 'avi', 'webm', 'm4v', 'mp3', 'm4a', 'wav', 'flac', 'ogg', 'aac', 'wma', 'aiff', 'mts', 'm2ts', '3gp', 'mpg', 'mpeg', 'wmv', 'flv']);

const I = {
  doc: 'M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6zM8 12h8v2H8v-2zm0 4h8v2H8v-2zm5-9v5.5L18.5 8H13z',
  extract: 'M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6zm-1 14v-2h-4v-4h2v4h4V9h2v7h-2zM6 20V4h7v5h5v11H6z',
  rotate: 'M7.11 8.53L5.7 7.11C4.8 8.27 4.24 9.61 4.07 11h2.02c.14-.87.49-1.72 1.02-2.47zM6.09 13H4.07c.17 1.39.72 2.73 1.62 3.89l1.41-1.42c-.52-.75-.87-1.59-1.01-2.47zm1.01 5.32c1.16.9 2.51 1.45 3.9 1.61v-2.02c-.87-.15-1.71-.49-2.46-1.03l-1.44 1.44zM13 4.07V1L8.45 5.55 13 10V6.09c2.84.48 5 2.94 5 5.91s-2.16 5.43-5 5.91v2.02c3.95-.49 7-3.85 7-7.93s-3.05-7.44-7-7.93z',
  compress: 'M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm-2 6h-3v3h-2v-3h-3v-2h3V9h2v3h3v2z',
  image: 'M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z',
  grid: 'M4 11h5V5H4v6zm0 7h5v-6H4v6zm6 0h5v-6h-5v6zm6 0h5v-6h-5v6zm-6-7h5V5h-5v6zm6-6v6h5V5h-5z',
  redact: 'M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6zM7 11h10v3H7v-3zm0 5h6v2H7v-2zm6-7V3.5L18.5 9H13z',
  search: 'M15.5 14h-.79l-.28-.27a6.5 6.5 0 10-.7.7l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0A4.5 4.5 0 1114 9.5 4.5 4.5 0 019.5 14z',
  text: 'M4 5h16v2H4V5zm0 4h16v2H4V9zm0 4h10v2H4v-2zm0 4h10v2H4v-2z',
  magic: 'M7.5 5.6L10 7 8.6 4.5 10 2 7.5 3.4 5 2l1.4 2.5L5 7zm12 9.8L17 14l1.4 2.5L17 19l2.5-1.4L22 19l-1.4-2.5L22 14zM22 2l-2.5 1.4L17 2l1.4 2.5L17 7l2.5-1.4L22 7l-1.4-2.5zm-7.63 5.29a1 1 0 00-1.41 0L1.29 18.96a1 1 0 000 1.41l2.34 2.34c.39.39 1.02.39 1.41 0L16.7 11.05a1 1 0 000-1.41l-2.33-2.35zm-1.03 5.49l-2.12-2.12 2.44-2.44 2.12 2.12-2.44 2.44z',
  media: 'M8 5v14l11-7L8 5zM19 5h2v14h-2V5z',
  mic: 'M12 14a3 3 0 003-3V5a3 3 0 00-6 0v6a3 3 0 003 3zm5-3a5 5 0 01-10 0H5a7 7 0 006 6.92V21h2v-3.08A7 7 0 0019 11h-2z',
  compare: 'M10 3H5a2 2 0 00-2 2v14a2 2 0 002 2h5v-2H5V5h5V3zm9 0h-5v2h5v14h-5v2h5a2 2 0 002-2V5a2 2 0 00-2-2z',
  newdoc: 'M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6zM6 20V4h7v5h5v11H6z',
  rename: 'M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 000-1.41l-2.34-2.34a1 1 0 00-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z',
  hash: 'M20 10V8h-4V4h-2v4h-4V4H8v4H4v2h4v4H4v2h4v4h2v-4h4v4h2v-4h4v-2h-4v-4h4zm-6 4h-4v-4h4v4z',
  shield: 'M12 2l8 4v6c0 5-3.5 9.4-8 10-4.5-.6-8-5-8-10V6l8-4zm-1 13.6l5-5-1.4-1.4-3.6 3.6-1.6-1.6-1.4 1.4 3 3z',
  crop: 'M17 15h2V7a2 2 0 00-2-2H9v2h8v8zM7 17V1H5v4H1v2h4v10a2 2 0 002 2h10v4h2v-4h4v-2H7z',
  stitch: 'M3 5v14h8V5H3zm10 0v14h8V5h-8z',
  qr: 'M3 11h8V3H3v8zm2-6h4v4H5V5zM3 21h8v-8H3v8zm2-6h4v4H5v-4zM13 3v8h8V3h-8zm6 6h-4V5h4v4zm-6 4h2v2h-2zm2 2h2v2h-2zm-2 2h2v2h-2zm4 0h2v2h-2zm2-2h2v2h-2zm0-4h2v2h-2zm-4 0h2v2h-2zm4 6h2v2h-2z',
  code: 'M9.4 16.6L4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0l4.6-4.6-4.6-4.6L16 6l6 6-6 6-1.4-1.4z',
  sign: 'M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM21 19H11v2h10v-2z',
  form: 'M19 3H5a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2V5a2 2 0 00-2-2zm-9 14H6v-2h4v2zm0-4H6v-2h4v2zm0-4H6V7h4v2zm8 8h-6v-2h6v2zm0-4h-6v-2h6v2zm0-4h-6V7h6v2z',
  number: 'M10 4h2v16h-2zM4 8h4V6H2v2h2zm16 0V6h-6v2h4v2h-4v2h6v-6zm-8 8H6v2h6zM2 18h2v-2H2z',
  lock: 'M18 8h-1V6A5 5 0 007 6v2H6a2 2 0 00-2 2v10a2 2 0 002 2h12a2 2 0 002-2V10a2 2 0 00-2-2zM9 6a3 3 0 016 0v2H9V6zm3 11a2 2 0 110-4 2 2 0 010 4z',
  gray: 'M12 2a10 10 0 100 20 10 10 0 000-20zm1 17.93V4.07A8 8 0 0113 19.93z',
  flatten: 'M4 18h16v2H4zm0-5h16v2H4zm0-5h16v2H4zm0-5h16v2H4z',
  table: 'M3 3h18v18H3V3zm2 2v4h6V5H5zm8 0v4h6V5h-6zm-8 6v4h6v-4H5zm8 0v4h6v-4h-6zm-8 6v2h6v-2H5zm8 0v2h6v-2h-6z',
  check: 'M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z',
  replace: 'M11 6c1.38 0 2.63.56 3.54 1.46L12 10h6V4l-2.05 2.05A6.98 6.98 0 0011 4c-3.53 0-6.43 2.61-6.92 6H6.1A5 5 0 0111 6zm5.64 9.14A6.96 6.96 0 0017.92 12H15.9A5 5 0 0111 16c-1.38 0-2.63-.56-3.54-1.46L10 12H4v6l2.05-2.05A6.98 6.98 0 0011 18c1.55 0 2.98-.51 4.14-1.36L20 21.5l1.5-1.5-4.86-4.86z',
  pie: 'M11 2v20c-5.07-.5-9-4.79-9-10s3.93-9.5 9-10zm2.03 0v8.99H22c-.47-4.74-4.24-8.52-8.97-8.99zm0 11.01V22c4.74-.47 8.5-4.25 8.97-8.99h-8.97z',
  sort: 'M10 18h4v-2h-4v2zM3 6v2h18V6H3zm3 7h12v-2H6v2z',
  link: 'M3.9 12A3.1 3.1 0 017 8.9h4V7H7a5 5 0 000 10h4v-1.9H7A3.1 3.1 0 013.9 12zM8 13h8v-2H8v2zm9-6h-4v1.9h4a3.1 3.1 0 010 6.2h-4V17h4a5 5 0 000-10z',
  clock: 'M12 2a10 10 0 100 20 10 10 0 000-20zm0 18a8 8 0 110-16 8 8 0 010 16zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67V7z',
  scissors: 'M9.64 7.64A3.99 3.99 0 006 2a4 4 0 100 8c.59 0 1.14-.13 1.64-.36L10 12l-2.36 2.36A3.99 3.99 0 006 14a4 4 0 100 8 4 4 0 003.64-5.64L12 14l7 7h3v-1L9.64 7.64zM6 8a2 2 0 110-4 2 2 0 010 4zm0 12a2 2 0 110-4 2 2 0 010 4zm6-7.5a.5.5 0 110-1 .5.5 0 010 1zM19 3l-6 6 2 2 7-7V3h-3z',
  list: 'M3 13h2v-2H3v2zm0 4h2v-2H3v2zm0-8h2V7H3v2zm4 4h14v-2H7v2zm0 4h14v-2H7v2zM7 7v2h14V7H7z',
  copy: 'M16 1H4a2 2 0 00-2 2v14h2V3h12V1zm3 4H8a2 2 0 00-2 2v14a2 2 0 002 2h11a2 2 0 002-2V7a2 2 0 00-2-2zm0 16H8V7h11v14z',
  unlock: 'M12 17a2 2 0 100-4 2 2 0 000 4zm6-9h-1V6A5 5 0 007.1 5h1.98A3 3 0 0115 6v2H6a2 2 0 00-2 2v10a2 2 0 002 2h12a2 2 0 002-2V10a2 2 0 00-2-2zm0 12H6V10h12v10z',
  big: 'M3 5v14h18V5H3zm16 12H5V7h14v10zM7 9h4v2H7V9zm0 4h10v2H7v-2z',
  tag: 'M21.41 11.58l-9-9A2 2 0 0011 2H4a2 2 0 00-2 2v7c0 .55.22 1.05.59 1.42l9 9c.36.36.86.58 1.41.58s1.05-.22 1.41-.59l7-7c.37-.36.59-.86.59-1.41s-.23-1.06-.59-1.42zM5.5 7a1.5 1.5 0 110-3 1.5 1.5 0 010 3z',
};

/** Files whose quarantine flag makes macOS call them "damaged". */
const QUARANTINE_EXTS = new Set(['app', 'dmg', 'pkg', 'mpkg', 'command', 'sh', 'tool']);

function Icon({ d }: { d: string }) {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
      <path d={d} />
    </svg>
  );
}

function Item({ icon, onClick, shortcut, children }: {
  icon: string;
  onClick: () => void;
  shortcut?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="ctx-item" role="menuitem" onClick={onClick}>
      <span className="ctx-item-icon"><Icon d={icon} /></span>
      {/* Cut short with an ellipsis when the submenu is narrowed to fit. */}
      <span className="ctx-item-label">{children}</span>
      {shortcut && <span className="ctx-shortcut">{shortcut}</span>}
    </div>
  );
}

const Label = ({ children }: { children: React.ReactNode }) => <div className="ctx-label">{children}</div>;
const Sep = () => <div className="ctx-separator" />;

export function ToolsMenuItems({ files, selEntries, selPaths, targetPath, singleSelected, targetIsDir, close }: {
  files: FileEntry[];
  selEntries: FileEntry[];
  selPaths: string[];
  targetPath: string;
  singleSelected: boolean;
  targetIsDir: boolean;
  close: () => void;
}) {
  const {
    openToolModal, pdfRotate, imagesToPdf, ocrExtract, ocrSearchable,
    removeBackground, ensureMediaTools, sanitizeFile, addToast, toolRun,
  } = useAppStore();
  const act = (fn: () => void) => () => { fn(); close(); };

  const allImages = files.length > 0 && files.every(e => IMG_EXTS.has(e.ext));
  const pdfs = files.filter(e => e.ext === 'pdf');
  const allPdfs = files.length > 0 && pdfs.length === files.length;
  const convertible = files.filter(e => DOC_EXTS.has(e.ext) || IMG_EXTS.has(e.ext));
  const one = files.length === 1 ? files[0] : null;
  const paths = files.map(e => e.path);
  const dirs = selEntries.filter(e => e.is_dir);
  // One item of any kind (file, folder or app bundle).
  const single = selEntries.length === 1 ? selEntries[0] : null;

  const readQr = async (path: string) => {
    try {
      const codes = await invoke<string[]>('qr_read', { path });
      if (codes.length) openToolModal({ kind: 'qrRead', path, codes });
      else addToast('No QR code or barcode found in this image', 'info');
    } catch (e) {
      addToast(`Couldn't read codes: ${String(e)}`, 'error');
    }
  };

  const copyDataUri = async (path: string) => {
    try {
      const uri = await invoke<string>('file_data_uri', { path });
      await navigator.clipboard.writeText(uri);
      addToast(`Copied as a data URL (${Math.round(uri.length / 1024)} KB of text)`, 'success');
    } catch (e) {
      addToast(`Couldn't copy: ${String(e)}`, 'error');
    }
  };

  return (
    <>
      {/* ── Images ── */}
      {allImages && (
        <>
          <Label>Image</Label>
          {one && <Item icon={I.crop} onClick={act(() => openToolModal({ kind: 'imageEdit', path: one.path }))}>Edit Image (Crop, Markup)…</Item>}
          <Item icon={I.image} onClick={act(() => openToolModal({ kind: 'image', paths }))}>
            Image Tools (Resize, Convert…)…
          </Item>
          {files.length > 1 && <Item icon={I.stitch} onClick={act(() => openToolModal({ kind: 'stitch', paths }))}>Stitch {files.length} Images…</Item>}
          <Item icon={I.newdoc} onClick={act(() => void imagesToPdf(paths))}>Combine into PDF</Item>
          {one && <Item icon={I.magic} onClick={act(() => void removeBackground(one.path))}>Remove Background</Item>}
          {one && <Item icon={I.text} onClick={act(() => void ocrExtract(one.path))}>Extract Text (OCR)</Item>}
          {one && <Item icon={I.qr} onClick={act(() => void readQr(one.path))}>Read QR Code</Item>}
          {one && <Item icon={I.code} onClick={act(() => void copyDataUri(one.path))}>Copy as Data URL (Base64)</Item>}
        </>
      )}

      {/* ── PDF ── */}
      {allPdfs && pdfs.length > 1 && (
        <>
          <Label>PDF</Label>
          <Item icon={I.doc} onClick={act(() => openToolModal({ kind: 'pdfEditor', paths: pdfs.map(e => e.path) }))}>Merge {pdfs.length} PDFs…</Item>
        </>
      )}
      {allPdfs && pdfs.length === 1 && (() => {
        const p = pdfs[0].path;
        const run = (cmd: string, args: Record<string, unknown>, verb: string) => act(() => void toolRun(cmd, { path: p, ...args }, verb));
        return (
          <>
            <Label>PDF pages</Label>
            <Item icon={I.extract} onClick={act(() => openToolModal({ kind: 'pdfExtract', path: p }))}>Extract Pages…</Item>
            <Item icon={I.stitch} onClick={act(() => openToolModal({ kind: 'pdfSplit', path: p }))}>Split…</Item>
            <Item icon={I.grid} onClick={act(() => openToolModal({ kind: 'pdfOrganize', path: p }))}>Edit Pages (Reorder, Rotate, Delete)…</Item>
            <Item icon={I.rotate} onClick={act(() => void pdfRotate(p, 90))}>Rotate 90°</Item>
            <Item icon={I.crop} onClick={act(() => openToolModal({ kind: 'pdfCrop', path: p }))}>Crop Margins…</Item>
            <Label>PDF edit</Label>
            <Item icon={I.sign} onClick={act(() => openToolModal({ kind: 'pdfSign', path: p }))}>Sign…</Item>
            <Item icon={I.form} onClick={act(() => openToolModal({ kind: 'pdfForm', path: p }))}>Fill Form…</Item>
            <Item icon={I.number} onClick={act(() => openToolModal({ kind: 'pdfStamp', path: p, mode: 'numbers' }))}>Page Numbers, Watermark…</Item>
            <Item icon={I.redact} onClick={act(() => openToolModal({ kind: 'pdfRedact', path: p }))}>Black Out Text (Redact)…</Item>
            <Item icon={I.lock} onClick={act(() => openToolModal({ kind: 'pdfPassword', path: p }))}>Password…</Item>
            <Label>PDF convert</Label>
            <Item icon={I.compress} onClick={act(() => openToolModal({ kind: 'pdfCompress', path: p }))}>Compress…</Item>
            <Item icon={I.image} onClick={act(() => openToolModal({ kind: 'pdfImages', path: p }))}>Export Pages as Images…</Item>
            <Item icon={I.doc} onClick={run('pdf_export_text', { format: 'docx' }, 'Converted to Word')}>Convert to Word (.docx)</Item>
            <Item icon={I.text} onClick={run('pdf_export_text', { format: 'txt' }, 'Saved text of')}>Save Text (.txt)</Item>
            <Item icon={I.gray} onClick={run('pdf_grayscale', {}, 'Made grayscale copy of')}>Convert to Grayscale</Item>
            <Item icon={I.flatten} onClick={run('pdf_flatten', {}, 'Flattened')}>Flatten</Item>
            <Item icon={I.search} onClick={act(() => void ocrSearchable(p))}>Make Searchable (OCR)</Item>
            <Item icon={I.text} onClick={act(() => void ocrExtract(p))}>Extract Text (OCR)</Item>
          </>
        );
      })()}

      {/* ── Video & audio ── */}
      {one && MEDIA_EXTS.has(one.ext) && (
        <>
          <Label>Video &amp; audio</Label>
          <Item icon={I.media} onClick={act(() => { void ensureMediaTools(); openToolModal({ kind: 'media', path: one.path }); })}>Media Tools…</Item>
          <Item icon={I.mic} onClick={act(() => openToolModal({ kind: 'transcribe', path: one.path }))}>Transcribe Speech…</Item>
        </>
      )}

      {files.length > 1 && files.every(e => MEDIA_EXTS.has(e.ext)) && (
        <>
          <Label>Video &amp; audio</Label>
          <Item icon={I.media} onClick={act(() => openToolModal({ kind: 'join', paths }))}>Join {files.length} Files…</Item>
        </>
      )}

      {/* ── Documents ── */}
      {convertible.length > 0 && convertible.length === files.length && !allPdfs && !allImages && (
        <>
          <Label>Document</Label>
          <Item icon={I.doc} onClick={act(() => openToolModal({ kind: 'toPdf', paths: convertible.map(e => e.path) }))}>Convert to PDF</Item>
        </>
      )}
      {files.length === 2 && selEntries.length === 2 && files.every(e => e.ext === 'pdf' || DOC_EXTS.has(e.ext) || TEXT_EXTS.has(e.ext)) && (
        <Item icon={I.compare} onClick={act(() => openToolModal({ kind: 'compare', paths: [files[0].path, files[1].path] }))}>Compare Documents…</Item>
      )}

      {/* ── Data ── */}
      {files.length > 0 && files.length === selEntries.length && files.every(e => DATA_EXTS.has(e.ext)) && (() => {
        const targets = convertTargets('').filter(([k]) => files.every(e => convertTargets(e.ext).some(([t]) => t === k)));
        return (
          <>
            <Label>Data</Label>
            {one && <Item icon={I.table} onClick={act(() => openToolModal({ kind: 'dataPreview', path: one.path }))}>Preview Table…</Item>}
            {targets.map(([k, label]) => (
              <Item key={k} icon={I.doc} onClick={act(() => void toolRun('data_convert', { paths, to: k }, `Converted to ${k.toUpperCase()}`, {
                done: o => (o.length === 1 ? `Saved "${o[0].split('/').pop()}"` : `Saved ${o.length} files`),
              }))}>Convert to {label}</Item>
            ))}
          </>
        );
      })()}
      {one && VALIDATE_EXTS.has(one.ext) && (
        <>
          {!DATA_EXTS.has(one.ext) && <Label>Data</Label>}
          <Item icon={I.check} onClick={act(() => openToolModal({ kind: 'validate', path: one.path }))}>Check Syntax…</Item>
          {STRUCTURED_EXTS.has(one.ext) && (
            <>
              <Item icon={I.code} onClick={act(() => void toolRun('data_format', { path: one.path, mode: 'pretty' }, 'Formatted'))}>Format (Pretty Print)</Item>
              <Item icon={I.code} onClick={act(() => void toolRun('data_format', { path: one.path, mode: 'minify' }, 'Minified'))}>Minify</Item>
            </>
          )}
        </>
      )}

      {/* ── Text ── */}
      {one && MD_EXTS.has(one.ext) && (
        <>
          <Label>Markdown</Label>
          <Item icon={I.doc} onClick={act(() => void exportMarkdown(one.path, 'pdf'))}>Export as PDF</Item>
          <Item icon={I.doc} onClick={act(() => void exportMarkdown(one.path, 'docx'))}>Export as Word (.docx)</Item>
          <Item icon={I.code} onClick={act(() => void exportMarkdown(one.path, 'html'))}>Export as Web Page (.html)</Item>
        </>
      )}
      {files.length > 0 && files.length === selEntries.length && files.every(e => WORDCOUNT_EXTS.has(e.ext)) && (
        <>
          <Label>Text</Label>
          <Item icon={I.number} onClick={act(() => openToolModal({ kind: 'textStats', paths }))}>Word Count…</Item>
          {files.every(e => TEXT_EXTS.has(e.ext)) && (
            <>
              <Item icon={I.replace} onClick={act(() => openToolModal({ kind: 'replace', paths }))}>Find &amp; Replace…</Item>
              <Item icon={I.text} onClick={act(() => openToolModal({ kind: 'textEncoding', paths }))}>Encoding &amp; Line Endings…</Item>
            </>
          )}
        </>
      )}

      {/* ── Folders ── */}
      {dirs.length > 0 && dirs.length === selEntries.length && (
        <>
          <Label>Folder</Label>
          {dirs.length === 1 && <FolderToolsItems dir={dirs[0].path} close={close} />}
          {dirs.length === 2 && (
            <Item icon={I.compare} onClick={act(() => openToolModal({ kind: 'compareFolders', left: dirs[0].path, right: dirs[1].path }))}>Compare Folders…</Item>
          )}
          {dirs.length > 1 && (
            <Item icon={I.replace} onClick={act(() => openToolModal({ kind: 'replace', paths: dirs.map(d => d.path) }))}>Find &amp; Replace in Files…</Item>
          )}
        </>
      )}

      {/* ── AI ── */}
      {selEntries.length > 0 && (
        <>
          <Label>AI</Label>
          <Item icon={I.magic} onClick={act(() => openToolModal({ kind: 'rename', paths: selPaths, mode: 'ai' }))}>
            Smart Rename{selEntries.length > 1 ? ` ${selEntries.length} Items` : ''}…
          </Item>
          <Item icon={I.tag} onClick={act(() => openToolModal({ kind: 'autoTag', paths: selPaths }))}>Auto-Tag…</Item>
        </>
      )}

      {/* ── Any file ── */}
      <Sep />
      <Item icon={I.copy} onClick={act(() => void copyPaths(selPaths))} shortcut="⌥⌘C">
        Copy Path{selPaths.length > 1 ? 's' : ''}
      </Item>
      {selEntries.length > 1 && (
        <Item icon={I.rename} onClick={act(() => openToolModal({ kind: 'rename', paths: selPaths }))}>Rename {selEntries.length} Items…</Item>
      )}
      {singleSelected && !targetIsDir && (
        <Item icon={I.hash} onClick={act(() => openToolModal({ kind: 'checksums', path: targetPath }))}>Checksums…</Item>
      )}
      {one && (
        <>
          <Item icon={I.text} onClick={act(() => openToolModal({ kind: 'meta', path: one.path }))}>Hidden Details (Metadata)…</Item>
          <Item icon={I.shield} onClick={act(() => void sanitizeFile(one.path))}>Clean Copy (No Hidden Details)</Item>
        </>
      )}
      {single && (
        <>
          <Item icon={I.link} onClick={act(() => void toolRun('make_link', { path: single.path, kind: 'alias' }, 'Made alias of'))}>Make Alias</Item>
          <Item icon={I.link} onClick={act(() => void toolRun('make_link', { path: single.path, kind: 'symlink' }, 'Made symbolic link to'))}>Make Symbolic Link</Item>
        </>
      )}
      <Item icon={I.clock} onClick={act(() => openToolModal({ kind: 'fileDates', paths: selPaths }))}>Change Dates…</Item>
      <Item icon={I.lock} onClick={act(() => openToolModal({ kind: 'encryptDmg', paths: selPaths }))}>Encrypt to Disk Image…</Item>
      {one && one.size > 10 * 1024 * 1024 && (
        <Item icon={I.scissors} onClick={act(() => openToolModal({ kind: 'splitFile', path: one.path }))}>Split into Parts…</Item>
      )}
      {one && /^\d{3}$/.test(one.ext) && (
        <Item icon={I.stitch} onClick={act(() => void toolRun('join_parts', { path: one.path }, 'Joined parts of'))}>Join Parts</Item>
      )}
      {selEntries.some(e => QUARANTINE_EXTS.has(e.ext)) && (
        <Item icon={I.unlock} onClick={act(() => void removeQuarantine(selPaths))}>Fix “App Is Damaged”</Item>
      )}
    </>
  );
}

/**
 * Tools for one folder — shared by a folder's Tools submenu and the
 * background menu's Folder Tools.
 */
export function FolderToolsItems({ dir, close }: { dir: string; close: () => void }) {
  const { openToolModal, toolRun, ensureAiAgents } = useAppStore();
  const act = (fn: () => void) => () => { fn(); close(); };
  const list = (format: 'txt' | 'csv') => act(() => void toolRun('export_file_list', { path: dir, recursive: true, format }, 'Saved file list of'));
  return (
    <>
      <Item icon={I.pie} onClick={act(() => openToolModal({ kind: 'spaceUsage', dir }))}>What's Using Space…</Item>
      <Item icon={I.big} onClick={act(() => openToolModal({ kind: 'largeOld', dir }))}>Large &amp; Old Files…</Item>
      <Item icon={I.sort} onClick={act(() => openToolModal({ kind: 'organize', dir }))}>Tidy Up (Sort into Folders)…</Item>
      <Item icon={I.flatten} onClick={act(() => openToolModal({ kind: 'organize', dir, mode: 'flatten' }))}>Flatten Subfolders…</Item>
      <Item icon={I.compare} onClick={act(() => openToolModal({ kind: 'compareFolders', left: dir }))}>Compare with…</Item>
      <Item icon={I.compress} onClick={act(() => openToolModal({ kind: 'compress', paths: [dir], submit: true }))}>Zip for Submission…</Item>
      <Item icon={I.replace} onClick={act(() => openToolModal({ kind: 'replace', paths: [dir] }))}>Find &amp; Replace in Files…</Item>
      <Item icon={I.search} onClick={act(() => openToolModal({ kind: 'find', dir, mode: 'file' }))}>Find a File (Describe It)…</Item>
      <Item icon={I.search} onClick={act(() => openToolModal({ kind: 'find', dir, mode: 'meaning' }))}>Search by Meaning…</Item>
      <Item icon={I.magic} onClick={act(() => { void ensureAiAgents(); openToolModal({ kind: 'askFolder', dir }); })}>Ask AI About This Folder…</Item>
      <Item icon={I.code} onClick={act(() => { void ensureAiAgents(); openToolModal({ kind: 'askFolder', dir, project: true }); })}>Explain This Project…</Item>
      <Item icon={I.sort} onClick={act(() => openToolModal({ kind: 'folderRules', dir }))}>Folder Rules (Sort New Files with AI)…</Item>
      <Item icon={I.list} onClick={list('txt')}>Save File List (.txt)</Item>
      <Item icon={I.list} onClick={list('csv')}>Save File List with Details (.csv)</Item>
    </>
  );
}

async function removeQuarantine(paths: string[]) {
  const { addToast } = useAppStore.getState();
  try {
    const n = await invoke<number>('remove_quarantine', { paths });
    addToast(n > 0 ? `Cleared the download warning on ${n} item${n !== 1 ? 's' : ''} — try opening it again` : 'Nothing was quarantined', n > 0 ? 'success' : 'info');
  } catch (e) {
    addToast(`Couldn't fix: ${String(e)}`, 'error');
  }
}
