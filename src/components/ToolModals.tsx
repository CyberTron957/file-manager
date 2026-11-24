import { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../store';
import { formatSize } from '../utils';
import { Modal, ModeTabs } from './tools/Modal';
import { ImageEditor } from './tools/ImageEditor';
import { ImageToolsModal, QrNewModal, QrReadModal, StitchModal } from './tools/ImageTools';
import { EditPanel, JoinModal, RingtonePanel, SizePanel, SoundPanel, SubsPanel, Waveform } from './tools/MediaExtras';
import { DataPreviewModal, ReplaceModal, TextEncodingModal, TextStatsModal, ValidateModal } from './tools/DataTools';
import { CompareFoldersModal, EncryptDmgModal, FileDatesModal, LargeOldModal, OrganizeModal, SpaceUsageModal, SplitFileModal, useCopyPathShortcut } from './tools/FileTools';
import { PdfCropModal, PdfFormModal, PdfImagesModal, PdfPasswordModal, PdfSignModal, PdfSplitModal, PdfStampModal } from './tools/PdfTools';
import type { ArchiveAnalysis, DocDiff, HashEntry, MediaInfo, MetaGroup, RenamePreviewItem, RenameRule } from '../types';

const basename = (p: string) => p.split('/').filter(Boolean).pop() ?? p;
const dirname = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';

// ── Batch rename ────────────────────────────────────────────

function BatchRenameModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const applyBatchRename = useAppStore(s => s.applyBatchRename);
  const [mode, setMode] = useState<'replace' | 'add' | 'format'>('replace');
  const [find, setFind] = useState('');
  const [replace, setReplace] = useState('');
  const [useRegex, setUseRegex] = useState(false);
  const [addText, setAddText] = useState('');
  const [addPos, setAddPos] = useState<'before' | 'after'>('after');
  const [pattern, setPattern] = useState('{name}-{n}');
  const [start, setStart] = useState(1);
  const [pad, setPad] = useState(1);
  const [items, setItems] = useState<RenamePreviewItem[]>([]);
  const [applying, setApplying] = useState(false);

  const rule: RenameRule = useMemo(() => {
    switch (mode) {
      case 'replace': return { mode, find, replace, regex: useRegex };
      case 'add': return { mode, text: addText, position: addPos };
      default: return { mode, pattern, start, pad };
    }
  }, [mode, find, replace, useRegex, addText, addPos, pattern, start, pad]);

  // Debounced live preview — the whole point of the dialog.
  useEffect(() => {
    let dead = false;
    const t = setTimeout(async () => {
      try {
        const res: RenamePreviewItem[] = await invoke('rename_preview', { paths, rule });
        if (!dead) setItems(res);
      } catch {
        if (!dead) setItems([]);
      }
    }, 180);
    return () => { dead = true; clearTimeout(t); };
  }, [paths, rule]);

  // Until the user has typed something there is nothing to preview: show
  // the names as they are, not a wall of "⚠ nothing to find" errors.
  const idle = (mode === 'replace' && !find) || (mode === 'add' && !addText)
    || (mode === 'format' && !pattern.trim());
  const renameable = idle ? [] : items.filter(i => !i.error && i.to !== i.from);
  const errors = idle ? [] : items.filter(i => i.error);

  const apply = async () => {
    setApplying(true);
    const pairs = renameable.map(i => [i.from, i.to] as [string, string]);
    const res = await applyBatchRename(pairs);
    setApplying(false);
    if (res && !res.failed.length) onClose();
  };

  return (
    <Modal title={`Rename ${paths.length} item${paths.length !== 1 ? 's' : ''}`} onClose={onClose} wide>
      <div className="tool-modes">
        {(['replace', 'add', 'format'] as const).map(m => (
          <button
            key={m}
            className={`btn btn-ghost tool-mode${mode === m ? ' active' : ''}`}
            onClick={() => setMode(m)}
          >
            {m === 'replace' ? 'Replace Text' : m === 'add' ? 'Add Text' : 'Format'}
          </button>
        ))}
      </div>

      {mode === 'replace' && (
        <div className="tool-fields">
          <input className="modal-input" placeholder="Find" value={find}
            onChange={e => setFind(e.target.value)} autoFocus spellCheck={false} />
          <input className="modal-input" placeholder="Replace with" value={replace}
            onChange={e => setReplace(e.target.value)} spellCheck={false} />
          <label className="tool-check">
            <input type="checkbox" checked={useRegex} onChange={e => setUseRegex(e.target.checked)} />
            regex
          </label>
        </div>
      )}

      {mode === 'add' && (
        <div className="tool-fields">
          <input className="modal-input" placeholder="Text to add" value={addText}
            onChange={e => setAddText(e.target.value)} autoFocus spellCheck={false} />
          <select className="profile-terminal" value={addPos}
            onChange={e => setAddPos(e.target.value as 'before' | 'after')}>
            <option value="after">after name</option>
            <option value="before">before name</option>
          </select>
        </div>
      )}

      {mode === 'format' && (
        <div className="tool-fields">
          <input className="modal-input" placeholder="Pattern" value={pattern}
            onChange={e => setPattern(e.target.value)} autoFocus spellCheck={false} />
          <input className="modal-input tool-num" type="number" min={-999} value={start}
            onChange={e => setStart(Number(e.target.value) || 0)} title="Start number" />
          <input className="modal-input tool-num" type="number" min={1} max={10} value={pad}
            onChange={e => setPad(Math.max(1, Number(e.target.value) || 1))} title="Digit padding" />
          <span className="tool-hint">{'{name}'} {'{ext}'} {'{n}'} {'{date}'}</span>
        </div>
      )}

      <div className="rename-preview">
        {idle
          ? paths.map(p => (
            <div key={p} className="rename-row same">
              <span className="rename-from" title={p}>{basename(p)}</span>
              <span className="rename-arrow">→</span>
              <span className="rename-to">{basename(p)}</span>
            </div>
          ))
          : items.map(i => (
            <div key={i.from} className={`rename-row${i.error ? ' err' : ''}${i.to === i.from && !i.error ? ' same' : ''}`}>
              <span className="rename-from" title={i.from}>{basename(i.from)}</span>
              <span className="rename-arrow">→</span>
              <span className="rename-to" title={i.error ?? i.to}>
                {i.error ? `⚠ ${i.error}` : basename(i.to)}
              </span>
            </div>
          ))}
      </div>

      <div className="modal-actions">
        {errors.length > 0 && (
          <span className="tool-hint">{errors.length} item{errors.length !== 1 ? 's' : ''} can't be renamed</span>
        )}
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button
          className="btn btn-primary"
          disabled={!renameable.length || applying}
          onClick={() => void apply()}
        >
          {applying ? 'Renaming…' : renameable.length
            ? `Rename ${renameable.length} item${renameable.length === 1 ? '' : 's'}`
            : 'Rename'}
        </button>
      </div>
    </Modal>
  );
}

// ── Image tools ─────────────────────────────────────────────

// Output formats only. macOS ImageIO (and so `sips`) can read WebP but has
// no WebP encoder, so offering it as a target could only ever fail.
// ── PDF dialogs ─────────────────────────────────────────────

function PdfExtractModal({ path, onClose }: { path: string; onClose: () => void }) {
  const pdfExtract = useAppStore(s => s.pdfExtract);
  const [ranges, setRanges] = useState('');
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    if (await pdfExtract(path, ranges)) onClose();
    setBusy(false);
  };

  return (
    <Modal title={`Extract pages — ${basename(path)}`} onClose={onClose}>
      <div className="modal-text">Pages or ranges, comma separated — e.g. <code>1-3, 5, 9-12</code>.</div>
      <div className="tool-fields">
        <input className="modal-input" placeholder="1-3, 5" value={ranges}
          onChange={e => setRanges(e.target.value)} autoFocus spellCheck={false}
          onKeyDown={e => { if (e.key === 'Enter' && ranges.trim()) void run(); }} />
      </div>
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !ranges.trim()} onClick={() => void run()}>
          {busy ? 'Extracting…' : 'Extract'}
        </button>
      </div>
    </Modal>
  );
}

function PdfCompressModal({ path, onClose }: { path: string; onClose: () => void }) {
  const pdfCompress = useAppStore(s => s.pdfCompress);
  const [mode, setMode] = useState<'preset' | 'target'>('preset');
  const [preset, setPreset] = useState('balanced');
  const [targetKb, setTargetKb] = useState(1024);
  const [busy, setBusy] = useState(false);

  const PRESETS: Record<string, [number, number]> = {
    smallest: [96, 40],
    balanced: [120, 60],
    high: [200, 85],
  };

  const run = async () => {
    setBusy(true);
    const [dpi, q] = PRESETS[preset];
    const ok = await pdfCompress(path, dpi, q / 100, mode === 'target' ? targetKb : undefined);
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <Modal title={`Compress PDF — ${basename(path)}`} onClose={onClose}>
      <div className="modal-text">
        Re-renders pages as images — smaller file, but text is no longer selectable.
        The original is untouched.
      </div>
      <div className="tool-modes">
        {(['preset', 'target'] as const).map(m => (
          <button key={m} className={`btn btn-ghost tool-mode${mode === m ? ' active' : ''}`}
            onClick={() => setMode(m)}>
            {m === 'preset' ? 'Preset' : 'Target size'}
          </button>
        ))}
      </div>
      {mode === 'preset' ? (
        <div className="tool-fields">
          <select className="profile-terminal" value={preset} onChange={e => setPreset(e.target.value)}>
            <option value="smallest">Smallest — 96dpi, low quality</option>
            <option value="balanced">Balanced — 120dpi</option>
            <option value="high">High quality — 200dpi</option>
          </select>
        </div>
      ) : (
        <div className="tool-fields">
          <span className="tool-hint">Fit under</span>
          <select className="profile-terminal" value={targetKb} onChange={e => setTargetKb(Number(e.target.value))}>
            {[5120, 2048, 1024, 500].map(k => (
              <option key={k} value={k}>{k >= 1024 ? `${k / 1024} MB` : `${k} KB`}</option>
            ))}
          </select>
          <span className="tool-hint">(tries progressively smaller renders)</span>
        </div>
      )}
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy} onClick={() => void run()}>
          {busy ? 'Compressing…' : 'Compress'}
        </button>
      </div>
    </Modal>
  );
}

// ── PDF organize ────────────────────────────────────────────

function PdfOrganizeModal({ path, onClose }: { path: string; onClose: () => void }) {
  const { pdfOrganize, entries, addToast } = useAppStore();
  const [pageCount, setPageCount] = useState<number | null>(null);
  const [order, setOrder] = useState('');
  const [rotRanges, setRotRanges] = useState('');
  const [rotDeg, setRotDeg] = useState(90);
  const [insertPath, setInsertPath] = useState('');
  const [insertAt, setInsertAt] = useState('');
  const [insertRanges, setInsertRanges] = useState('');
  const [busy, setBusy] = useState(false);

  const siblingPdfs = entries.filter(e => !e.is_dir && e.ext === 'pdf' && e.path !== path);

  useEffect(() => {
    let dead = false;
    invoke<number>('pdf_page_count', { path })
      .then(n => { if (!dead) { setPageCount(n); setOrder(Array.from({ length: n }, (_, i) => `${i + 1}`).join(',')); } })
      .catch(() => { if (!dead) setPageCount(null); });
    return () => { dead = true; };
  }, [path]);

  const parseOrder = (): number[] | null => {
    const nums = order.split(',').map(s => Number(s.trim())).filter(n => !Number.isNaN(n));
    if (!nums.length || nums.some(n => n < 1 || (pageCount && n > pageCount))) {
      addToast(`Page numbers must be 1–${pageCount ?? '?'}`, 'error');
      return null;
    }
    return nums;
  };

  const run = async () => {
    const ord = parseOrder();
    if (!ord) return;
    // rotation specs: "2-4,7" → each selected NEW position rotated by rotDeg.
    const rotations: [number, number][] = [];
    if (rotRanges.trim()) {
      for (const part of rotRanges.split(',').map(s => s.trim()).filter(Boolean)) {
        const m = part.match(/^(\d+)(?:-(\d+))?$/);
        if (!m) { addToast(`Bad rotation range "${part}"`, 'error'); return; }
        const lo = Number(m[1]); const hi = Number(m[2] ?? m[1]);
        for (let p = lo; p <= hi; p++) rotations.push([p - 1, rotDeg]);
      }
    }
    const insert = insertPath
      ? { path: insertPath, at: insertAt ? Math.max(0, Number(insertAt) - 1) : ord.length, ranges: insertRanges }
      : undefined;
    setBusy(true);
    if (await pdfOrganize(path, ord, rotations, insert)) onClose();
    setBusy(false);
  };

  return (
    <Modal title={`Organize pages — ${basename(path)}`} onClose={onClose} wide>
      {pageCount === null ? (
        <div className="modal-text">Reading…</div>
      ) : (
        <>
          <div className="modal-text">
            {pageCount} pages. List the new order — repeat a number to duplicate it,
            omit it to delete. Positions below are 1-based in the new document.
          </div>
          <div className="tool-fields">
            <input className="modal-input" value={order} onChange={e => setOrder(e.target.value)}
              spellCheck={false} style={{ width: '100%' }} />
          </div>
          <div className="tool-fields">
            <span className="tool-hint">Rotate pages</span>
            <input className="modal-input" placeholder="e.g. 2-4, 7" value={rotRanges}
              onChange={e => setRotRanges(e.target.value)} spellCheck={false} />
            <select className="profile-terminal" value={rotDeg} onChange={e => setRotDeg(Number(e.target.value))}>
              {[90, 180, 270].map(d => <option key={d} value={d}>{d}°</option>)}
            </select>
          </div>
          {siblingPdfs.length > 0 && (
            <div className="tool-fields">
              <span className="tool-hint">Insert from</span>
              <select className="profile-terminal" value={insertPath} onChange={e => setInsertPath(e.target.value)}>
                <option value="">— none —</option>
                {siblingPdfs.map(e => <option key={e.path} value={e.path}>{e.name}</option>)}
              </select>
              {insertPath && (
                <>
                  <input className="modal-input tool-num" type="number" min={1}
                    placeholder="at pos" title="Insert before this position (blank = end)"
                    value={insertAt} onChange={e => setInsertAt(e.target.value)} />
                  <input className="modal-input" placeholder="pages (blank = all)" value={insertRanges}
                    onChange={e => setInsertRanges(e.target.value)} spellCheck={false} />
                </>
              )}
            </div>
          )}
        </>
      )}
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || pageCount === null} onClick={() => void run()}>
          {busy ? 'Building…' : 'Create organized copy'}
        </button>
      </div>
    </Modal>
  );
}

// ── PDF redact ──────────────────────────────────────────────

function PdfRedactModal({ path, onClose }: { path: string; onClose: () => void }) {
  const { pdfRedact, addToast } = useAppStore();
  const [terms, setTerms] = useState<string[]>([]);
  const [input, setInput] = useState('');
  const [detected, setDetected] = useState<string[] | null>(null);
  const [detectChecked, setDetectChecked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  const scan = async () => {
    setDetected(null);
    try {
      const found: string[] = await invoke('pdf_detect_sensitive', { path });
      setDetected(found);
      setDetectChecked(new Set(found));
      if (!found.length) addToast('No sensitive-looking strings found', 'info');
    } catch (e) {
      addToast(`Scan failed: ${String(e)}`, 'error');
    }
  };

  const addTerm = () => {
    const t = input.trim();
    if (t && !terms.includes(t)) setTerms([...terms, t]);
    setInput('');
  };

  const run = async () => {
    setBusy(true);
    const all = [...terms, ...detectChecked];
    if (await pdfRedact(path, all, false)) onClose();
    setBusy(false);
  };

  const allCount = terms.length + detectChecked.size;

  return (
    <Modal title={`Redact — ${basename(path)}`} onClose={onClose} wide>
      <div className="modal-text">
        Matched areas are burned into the page pixels — permanently removed, not
        just covered. Writes a new redacted copy; the original is untouched.
      </div>
      <div className="tool-fields">
        <input className="modal-input" placeholder="Text to redact…" value={input}
          onChange={e => setInput(e.target.value)} spellCheck={false}
          onKeyDown={e => { if (e.key === 'Enter') addTerm(); }} />
        <button className="btn btn-ghost" onClick={addTerm} disabled={!input.trim()}>Add</button>
        <button className="btn btn-ghost" onClick={() => void scan()}>
          {detected === null ? 'Auto-detect sensitive' : 'Re-scan'}
        </button>
      </div>
      {terms.length > 0 && (
        <div className="chip-row">
          {terms.map(t => (
            <span key={t} className="chip">
              {t}
              <button className="chip-x" onClick={() => setTerms(terms.filter(x => x !== t))}>×</button>
            </span>
          ))}
        </div>
      )}
      {detected && detected.length > 0 && (
        <div className="archive-flags">
          <div className="tool-hint" style={{ padding: '2px 10px' }}>Detected — uncheck to keep:</div>
          {detected.map(d => (
            <label key={d} className="dupe-row">
              <input type="checkbox" checked={detectChecked.has(d)}
                onChange={() => {
                  const n = new Set(detectChecked);
                  n.has(d) ? n.delete(d) : n.add(d);
                  setDetectChecked(n);
                }} />
              <code className="hash-hex">{d}</code>
            </label>
          ))}
        </div>
      )}
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary danger" disabled={busy || !allCount}
          onClick={() => void run()}>
          {busy ? 'Redacting…' : allCount
            ? `Redact ${allCount} term${allCount === 1 ? '' : 's'}`
            : 'Redact'}
        </button>
      </div>
    </Modal>
  );
}

// ── Document compare ────────────────────────────────────────

function CompareModal({ paths, onClose }: { paths: [string, string]; onClose: () => void }) {
  const [diff, setDiff] = useState<DocDiff | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [sameOnly, setSameOnly] = useState(false);

  useEffect(() => {
    let dead = false;
    invoke<DocDiff>('doc_compare', { a: paths[0], b: paths[1] })
      .then(d => { if (!dead) setDiff(d); })
      .catch(e => { if (!dead) setErr(String(e)); });
    return () => { dead = true; };
  }, [paths]);

  const shown = diff?.lines.filter(l => sameOnly || l.tag !== 'same');

  return (
    <Modal title={`Compare — ${basename(paths[0])} vs ${basename(paths[1])}`} onClose={onClose} wide>
      {err ? (
        <div className="modal-text hash-miss">{err}</div>
      ) : !diff ? (
        <div className="modal-text">Comparing…</div>
      ) : (
        <>
          <div className="modal-text">
            {diff.identical
              ? 'Documents have identical text.'
              : `+${diff.added} / −${diff.removed} lines`}
            <label className="tool-check" style={{ marginLeft: 12 }}>
              <input type="checkbox" checked={!sameOnly} onChange={e => setSameOnly(!e.target.checked)} />
              show unchanged
            </label>
          </div>
          <div className="diff-list">
            {shown?.map((l, i) => (
              <div key={i} className={`diff-line ${l.tag}`}>
                <span className="diff-sign">{l.tag === 'added' ? '+' : l.tag === 'removed' ? '−' : ' '}</span>
                <span className="diff-text">{l.text || ' '}</span>
              </div>
            ))}
          </div>
        </>
      )}
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Close</button>
      </div>
    </Modal>
  );
}

// ── OCR text result ─────────────────────────────────────────

function OcrTextModal({ path, text, onClose }: { path: string; text: string; onClose: () => void }) {
  const { addToast, refresh } = useAppStore();

  const saveTxt = async () => {
    const out = path.replace(/\.[^.]+$/, '') + ' ocr.txt';
    try {
      await invoke('write_text_file', { path: out, content: text, expectedModified: null });
      void invoke('journal_record', { op: { kind: 'create', items: [[out, false]] } }).catch(() => {});
      await refresh();
      addToast(`Saved "${basename(out)}"`, 'success');
      onClose();
    } catch (e) {
      addToast(`Save failed: ${String(e)}`, 'error');
    }
  };

  return (
    <Modal title={`OCR — ${basename(path)}`} onClose={onClose} wide>
      <div className="ocr-text">{text}</div>
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Close</button>
        <button className="btn btn-ghost"
          onClick={() => { void navigator.clipboard.writeText(text); addToast('Copied', 'success'); }}>
          Copy
        </button>
        <button className="btn btn-primary" onClick={() => void saveTxt()}>Save .txt</button>
      </div>
    </Modal>
  );
}

// ── Speech transcription ────────────────────────────────────

function TranscribeModal({ path, onClose }: { path: string; onClose: () => void }) {
  const { addToast, refresh } = useAppStore();
  const [busy, setBusy] = useState(true);
  const [text, setText] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    invoke<string>('transcribe_file', { path, save: false })
      .then(t => { if (live) setText(t); })
      .catch(e => { if (live) setErr(String(e)); })
      .finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [path]);

  const saveTxt = async () => {
    if (!text) return;
    const out = path.replace(/\.[^.]+$/, '') + ' transcript.txt';
    try {
      await invoke('write_text_file', { path: out, content: text, expectedModified: null });
      void invoke('journal_record', { op: { kind: 'create', items: [[out, false]] } }).catch(() => {});
      await refresh();
      addToast(`Saved "${basename(out)}"`, 'success');
      onClose();
    } catch (e) {
      addToast(`Save failed: ${String(e)}`, 'error');
    }
  };

  const toolRun = useAppStore(st => st.toolRun);
  const [srtBusy, setSrtBusy] = useState(false);
  const saveSrt = async () => {
    setSrtBusy(true);
    const out = await toolRun('transcribe_file', { path, save: false, format: 'srt' }, 'Saved subtitles for');
    setSrtBusy(false);
    if (out) onClose();
  };

  return (
    <Modal title={`Transcribe — ${basename(path)}`} onClose={onClose} wide>
      {busy && <div className="modal-text">Transcribing on-device… (first run may need Speech permission)</div>}
      {err && <div className="modal-text hash-miss">{err}</div>}
      {text !== null && !busy && (
        <div className="ocr-text">{text.trim() || '— no speech detected —'}</div>
      )}
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Close</button>
        {text !== null && (
          <>
            <button className="btn btn-ghost"
              onClick={() => { void navigator.clipboard.writeText(text); addToast('Copied', 'success'); }}>
              Copy
            </button>
            <button className="btn btn-ghost" disabled={srtBusy} onClick={() => void saveSrt()}>{srtBusy ? 'Timing…' : 'Save Subtitles (.srt)'}</button>
            <button className="btn btn-primary" onClick={() => void saveTxt()}>Save .txt</button>
          </>
        )}
      </div>
    </Modal>
  );
}

// ── Media tools (ffmpeg) ────────────────────────────────────

type MediaTab = 'info' | 'convert' | 'compress' | 'size' | 'trim' | 'edit' | 'sound' | 'audio' | 'gif' | 'frame' | 'subs' | 'ringtone';

function fmtSecs(s: number): string {
  const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const sec = Math.floor(s % 60);
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
    : `${m}:${String(sec).padStart(2, '0')}`;
}

function MediaModal({ path, onClose }: { path: string; onClose: () => void }) {
  const { mediaTools, ensureMediaTools, mediaConvert, mediaCompress, mediaTrim,
    mediaExtractAudio, videoToGif, videoExtractFrames } = useAppStore();
  const [tab, setTab] = useState<MediaTab>('info');
  const [info, setInfo] = useState<MediaInfo | null>(null);
  const [busy, setBusy] = useState(false);

  const [format, setFormat] = useState('mp4');
  const [crf, setCrf] = useState(28);
  const [trimStart, setTrimStart] = useState('0');
  const [trimEnd, setTrimEnd] = useState('');
  const [audioFmt, setAudioFmt] = useState('mp3');
  const [gifFps, setGifFps] = useState(12);
  const [gifWidth, setGifWidth] = useState(480);
  const [frameAt, setFrameAt] = useState('0');
  const [frameEvery, setFrameEvery] = useState('');

  useEffect(() => {
    void ensureMediaTools();
    invoke<MediaInfo>('media_probe', { path }).then(setInfo).catch(() => setInfo(null));
  }, [path]); // eslint-disable-line react-hooks/exhaustive-deps

  const go = async (fn: () => Promise<boolean>) => {
    setBusy(true);
    const ok = await fn();
    setBusy(false);
    if (ok) onClose();
  };

  const isVideo = !!info && info.width > 0;
  const TABS: [MediaTab, string][] = ([
    ['info', 'Info'], ['convert', 'Convert'], ['compress', 'Compress'], ['size', 'Fit size'],
    ['trim', 'Trim'], ['edit', 'Edit'], ['sound', 'Sound'], ['audio', 'Extract audio'],
    ['gif', 'GIF'], ['frame', 'Frames'], ['subs', 'Subtitles'], ['ringtone', 'Ringtone'],
  ] as [MediaTab, string][]).filter(([k]) => isVideo || !['convert', 'compress', 'gif', 'frame', 'subs', 'audio'].includes(k));

  return (
    <Modal title={`Media — ${basename(path)}`} onClose={onClose} wide>
      {mediaTools === false ? (
        <div className="modal-text">
          ffmpeg isn't installed. Run <code>brew install ffmpeg</code>, then reopen
          this dialog.
        </div>
      ) : (
        <>
          {info && (
            <div className="media-info">
              {info.duration_secs > 0 && <span>{fmtSecs(info.duration_secs)}</span>}
              {info.width > 0 && <span>{info.width}×{info.height}</span>}
              {info.video_codec && <span>{info.video_codec}</span>}
              {info.audio_codec && <span>+ {info.audio_codec}</span>}
              <span>{formatSize(info.size, false)}</span>
            </div>
          )}
          <div className="tool-modes tool-modes-grid" style={{ gridTemplateColumns: 'repeat(6, 1fr)' }}>
            {TABS.map(([k, label]) => (
              <button key={k} className={`btn btn-ghost tool-mode${tab === k ? ' active' : ''}`}
                onClick={() => setTab(k)}>{label}</button>
            ))}
          </div>

          {tab === 'size' && <SizePanel path={path} info={info} onDone={onClose} />}
          {tab === 'edit' && <EditPanel path={path} info={info} onDone={onClose} />}
          {tab === 'sound' && <SoundPanel path={path} info={info} onDone={onClose} />}
          {tab === 'subs' && <SubsPanel path={path} onDone={onClose} />}
          {tab === 'ringtone' && <RingtonePanel path={path} info={info} onDone={onClose} />}
          {tab === 'trim' && info && info.duration_secs > 0 && info.audio_codec && (
            <Waveform path={path} duration={info.duration_secs}
              start={Number(trimStart) || 0} end={Number(trimEnd) || info.duration_secs}
              onChange={(a, b) => { setTrimStart(a.toFixed(1)); setTrimEnd(b.toFixed(1)); }} />
          )}

          {tab === 'info' && info && (
            <div className="modal-text">
              Container: {info.format_name || '—'} · bitrate {info.bitrate ? `${Math.round(info.bitrate / 1000)} kbps` : '—'}
            </div>
          )}
          {tab === 'info' && !info && <div className="modal-text">Probing…</div>}

          {tab === 'convert' && (
            <div className="tool-fields">
              <select className="profile-terminal" value={format} onChange={e => setFormat(e.target.value)}>
                <option value="mp4">MP4 (H.264)</option>
                <option value="mp4-h265">MP4 (H.265/HEVC)</option>
                <option value="webm">WebM (VP9)</option>
                <option value="mkv">MKV</option>
                <option value="mov">MOV</option>
              </select>
              <button className="btn btn-primary" disabled={busy}
                onClick={() => void go(() => mediaConvert(path, format))}>
                {busy ? 'Converting…' : 'Convert'}
              </button>
            </div>
          )}

          {tab === 'compress' && (
            <div className="tool-fields">
              <label className="tool-check">
                CRF <input type="range" min={18} max={40} value={crf}
                  onChange={e => setCrf(Number(e.target.value))} /> {crf}
              </label>
              <span className="tool-hint">higher = smaller file, lower quality</span>
              <button className="btn btn-primary" disabled={busy}
                onClick={() => void go(() => mediaCompress(path, crf))}>
                {busy ? 'Compressing…' : 'Compress to MP4'}
              </button>
            </div>
          )}

          {tab === 'trim' && (
            <div className="tool-fields">
              <input className="modal-input tool-num" type="number" min={0} step={0.1}
                placeholder="start s" value={trimStart} onChange={e => setTrimStart(e.target.value)} />
              <span className="tool-hint">to</span>
              <input className="modal-input tool-num" type="number" min={0} step={0.1}
                placeholder={`end s${info ? ` (max ${Math.floor(info.duration_secs)})` : ''}`}
                value={trimEnd} onChange={e => setTrimEnd(e.target.value)} />
              <button className="btn btn-primary" disabled={busy || !trimEnd}
                onClick={() => void go(() => mediaTrim(path, Number(trimStart) || 0, Number(trimEnd)))}>
                {busy ? 'Trimming…' : 'Trim (fast copy)'}
              </button>
            </div>
          )}

          {tab === 'audio' && (
            <div className="tool-fields">
              <select className="profile-terminal" value={audioFmt} onChange={e => setAudioFmt(e.target.value)}>
                {['mp3', 'm4a', 'wav', 'flac', 'ogg'].map(f => <option key={f} value={f}>{f.toUpperCase()}</option>)}
              </select>
              <button className="btn btn-primary" disabled={busy}
                onClick={() => void go(() => mediaExtractAudio(path, audioFmt))}>
                {busy ? 'Extracting…' : 'Extract audio'}
              </button>
            </div>
          )}

          {tab === 'gif' && (
            <div className="tool-fields">
              <label className="tool-check">
                fps <input type="range" min={5} max={30} value={gifFps}
                  onChange={e => setGifFps(Number(e.target.value))} /> {gifFps}
              </label>
              <select className="profile-terminal" value={gifWidth} onChange={e => setGifWidth(Number(e.target.value))}>
                {[320, 480, 640, 960].map(w => <option key={w} value={w}>{w}px wide</option>)}
              </select>
              <button className="btn btn-primary" disabled={busy}
                onClick={() => void go(() => videoToGif(path, gifFps, gifWidth))}>
                {busy ? 'Rendering…' : 'Create GIF'}
              </button>
            </div>
          )}

          {tab === 'frame' && (
            <div className="tool-fields">
              <input className="modal-input tool-num" type="number" min={0} step={0.1}
                placeholder="at second" value={frameAt} onChange={e => setFrameAt(e.target.value)} />
              <span className="tool-hint">or every</span>
              <input className="modal-input tool-num" type="number" min={0} step={1}
                placeholder="N sec" value={frameEvery} onChange={e => setFrameEvery(e.target.value)} />
              <button className="btn btn-primary" disabled={busy}
                onClick={() => void go(() => videoExtractFrames(
                  path, Number(frameAt) || 0, Number(frameEvery) || 0))}>
                {busy ? 'Extracting…' : 'Extract'}
              </button>
            </div>
          )}
          <div className="modal-text" style={{ marginTop: 8, fontSize: 11, opacity: 0.7 }}>
            Outputs are written next to the source; originals are untouched.
          </div>
        </>
      )}
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Close</button>
      </div>
    </Modal>
  );
}

// ── Metadata inspector ──────────────────────────────────────

function MetaModal({ path, onClose }: { path: string; onClose: () => void }) {
  const { sanitizeFile } = useAppStore();
  const [groups, setGroups] = useState<MetaGroup[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let dead = false;
    invoke<MetaGroup[]>('file_metadata', { path })
      .then(g => { if (!dead) setGroups(g); })
      .catch(e => { if (!dead) setErr(String(e)); });
    return () => { dead = true; };
  }, [path]);

  return (
    <Modal title={`Metadata — ${basename(path)}`} onClose={onClose} wide>
      {err && <div className="modal-text hash-miss">{err}</div>}
      {!groups && !err && <div className="modal-text">Reading metadata…</div>}
      {groups?.map(g => (
        <div key={g.group} className="meta-group">
          <div className="meta-group-title">{g.group}</div>
          {g.items.length === 0 && <div className="tool-hint">—</div>}
          {g.items.map(([k, v]) => (
            <div key={k} className="meta-row">
              <span className="meta-key">{k}</span>
              <span className="meta-val" title={v}>{v}</span>
            </div>
          ))}
        </div>
      ))}
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Close</button>
        <button className="btn btn-primary"
          onClick={() => { void sanitizeFile(path).then(ok => { if (ok) onClose(); }); }}>
          Clean copy (strip metadata)
        </button>
      </div>
    </Modal>
  );
}

// ── AI assistant (agent CLI) ────────────────────────────────

function AiModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const { aiAgents, ensureAiAgents, askAi } = useAppStore();
  const [agent, setAgent] = useState('claude');
  const [prompt, setPrompt] = useState('');
  const [answer, setAnswer] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => { void ensureAiAgents(); }, []); // eslint-disable-line

  const installed = (aiAgents ?? []).filter(a => a.installed);

  const ask = async (p?: string) => {
    const q = (p ?? prompt).trim();
    if (!q) return;
    setBusy(true);
    setAnswer(null);
    const text = await askAi(paths, q, agent);
    setBusy(false);
    setAnswer(text);
  };

  const QUICK = [
    'Summarize this file briefly',
    'What are the key points?',
    'Extract any action items or todos',
    'What kind of file is this and what is it for?',
  ];

  return (
    <Modal title="Ask AI" onClose={onClose} wide>
      <div className="chip-row">
        {paths.slice(0, 6).map(p => <span key={p} className="chip">{basename(p)}</span>)}
        {paths.length > 6 && <span className="chip">+{paths.length - 6}</span>}
      </div>
      {aiAgents !== null && installed.length === 0 ? (
        <div className="modal-text">
          No supported agent CLI found (claude / codex / gemini). Install one —
          e.g. <code>npm i -g @anthropic-ai/claude-code</code> — then reopen.
        </div>
      ) : (
        <>
          <div className="tool-fields">
            <select className="profile-terminal" value={agent} onChange={e => setAgent(e.target.value)}>
              {(aiAgents ?? []).map(a => (
                <option key={a.id} value={a.id} disabled={!a.installed}>
                  {a.name}{a.installed ? '' : ' — not installed'}
                </option>
              ))}
            </select>
          </div>
          <textarea
            className="modal-input ai-prompt"
            placeholder="Ask about the selected file(s)…"
            value={prompt}
            onChange={e => setPrompt(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void ask(); }}
          />
          <div className="tool-modes">
            {QUICK.map(q => (
              <button key={q} className="btn btn-ghost tool-mode" disabled={busy}
                onClick={() => void ask(q)}>{q}</button>
            ))}
          </div>
          {busy && <div className="modal-text">Asking {installed.find(a => a.id === agent)?.name ?? agent}… (can take a minute)</div>}
          {answer && <div className="ocr-text">{answer}</div>}
        </>
      )}
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Close</button>
        {answer && (
          <button className="btn btn-ghost"
            onClick={() => void navigator.clipboard.writeText(answer)}>Copy</button>
        )}
        <button className="btn btn-primary" disabled={busy || !prompt.trim() || installed.length === 0}
          onClick={() => void ask()}>
          {busy ? 'Asking…' : 'Ask ⌘↵'}
        </button>
      </div>
    </Modal>
  );
}

// ── Chained workflow ────────────────────────────────────────

interface WfStep { id: string; label: string; forExts: 'pdf' | 'img' | 'any' }

const WF_STEPS: WfStep[] = [
  { id: 'ocr', label: 'Make searchable PDF (OCR)', forExts: 'pdf' },
  { id: 'pdfCompress', label: 'Compress PDF (balanced)', forExts: 'pdf' },
  { id: 'toPdf', label: 'Convert to PDF', forExts: 'any' },
  { id: 'toJpg', label: 'Convert to JPG', forExts: 'img' },
  { id: 'toPng', label: 'Convert to PNG', forExts: 'img' },
  { id: 'stripMeta', label: 'Strip image metadata', forExts: 'img' },
  { id: 'sanitize', label: 'Sanitize copy (strip all metadata)', forExts: 'any' },
  { id: 'zip', label: 'Add to ZIP', forExts: 'any' },
];

function WorkflowModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const { runWorkflow, entries } = useAppStore();
  const exts = paths.map(p => entries.find(e => e.path === p)?.ext ?? p.split('.').pop() ?? '');
  const allPdf = exts.length > 0 && exts.every(e => e === 'pdf');
  const IMG = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'tiff', 'tif', 'heic', 'heif', 'webp', 'avif']);
  const allImg = exts.length > 0 && exts.every(e => IMG.has(e));

  const applicable = WF_STEPS.filter(s =>
    s.forExts === 'any' || (s.forExts === 'pdf' && allPdf) || (s.forExts === 'img' && allImg));

  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [status, setStatus] = useState<Record<string, 'run' | 'ok' | 'err'>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState(false);

  const run = async () => {
    setRunning(true);
    setDone(false);
    await runWorkflow(paths, [...picked], (step, st, detail) => {
      setStatus(s => ({ ...s, [step]: st }));
      if (st === 'err' && detail) setErrors(e => ({ ...e, [step]: detail }));
    });
    setRunning(false);
    setDone(true);
  };

  return (
    <Modal title={`Workflow — ${paths.length} file${paths.length !== 1 ? 's' : ''}`} onClose={onClose}>
      <div className="modal-text">
        Each step runs on the selected files and writes a new output next to
        them — originals untouched.
      </div>
      <div className="wf-steps">
        {applicable.map(s => (
          <label key={s.id} className="dupe-row">
            <input type="checkbox" disabled={running}
              checked={picked.has(s.id)}
              onChange={() => {
                const n = new Set(picked);
                n.has(s.id) ? n.delete(s.id) : n.add(s.id);
                setPicked(n);
              }} />
            <span className="meta-val">{s.label}</span>
            {status[s.id] === 'run' && <span className="tool-hint">running…</span>}
            {status[s.id] === 'ok' && <span className="wf-ok">done</span>}
            {status[s.id] === 'err' && <span className="wf-err" title={errors[s.id]}>failed</span>}
          </label>
        ))}
      </div>
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>{done ? 'Close' : 'Cancel'}</button>
        <button className="btn btn-primary" disabled={running || picked.size === 0}
          onClick={() => void run()}>
          {running ? 'Running…' : picked.size
            ? `Run ${picked.size} step${picked.size === 1 ? '' : 's'}`
            : 'Run'}
        </button>
      </div>
    </Modal>
  );
}

// ── Content search (Spotlight) ──────────────────────────────

function FindModal({ dir, onClose }: { dir: string; onClose: () => void }) {
  const { navigate } = useAppStore();
  const [q, setQ] = useState('');
  const [results, setResults] = useState<string[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const run = async () => {
    const query = q.trim();
    if (!query) return;
    setSearching(true);
    setErr(null);
    try {
      const r: string[] = await invoke('content_search', { dir, query });
      setResults(r);
    } catch (e) {
      setErr(String(e));
      setResults(null);
    }
    setSearching(false);
  };

  const open = (p: string) => {
    const parent = dirname(p);
    void navigate(parent).then(() => {
      useAppStore.setState({ selected: new Set([p]), cursorPath: p, anchorPath: p });
    });
    onClose();
  };

  return (
    <Modal title={`Search contents — ${basename(dir) || dir}`} onClose={onClose} wide>
      <div className="tool-fields">
        <input className="modal-input" placeholder="Search file contents via Spotlight…"
          value={q} autoFocus spellCheck={false}
          onChange={e => setQ(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') void run(); }}
          style={{ flex: 1 }} />
        <button className="btn btn-primary" disabled={searching || !q.trim()} onClick={() => void run()}>
          {searching ? 'Searching…' : 'Search'}
        </button>
      </div>
      {err && <div className="modal-text hash-miss">{err}</div>}
      {results && (
        <div className="find-results">
          {results.length === 0 && <div className="tool-hint">No matches</div>}
          {results.map(p => (
            <button type="button" key={p} className="find-row" onClick={() => open(p)}
              title={p}>
              <span className="find-name">{basename(p)}</span>
              <span className="find-dir">{dirname(p) === dir ? '' : dirname(p).replace(dir, '…')}</span>
            </button>
          ))}
        </div>
      )}
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Close</button>
      </div>
    </Modal>
  );
}

// ── Convert to PDF confirm ──────────────────────────────────

function ToPdfModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const convertToPdf = useAppStore(s => s.convertToPdf);
  const [busy, setBusy] = useState(false);
  const run = async () => { setBusy(true); await convertToPdf(paths); setBusy(false); onClose(); };
  return (
    <Modal title={`Convert to PDF — ${paths.length} file${paths.length !== 1 ? 's' : ''}`} onClose={onClose}>
      <div className="modal-text">
        Creates a PDF next to each file. Office formats use LibreOffice when installed;
        otherwise text is extracted and printed plainly. Originals are untouched.
      </div>
      <div className="rename-preview">
        {paths.slice(0, 12).map(p => <div key={p} className="rename-row"><span className="rename-from">{basename(p)}</span><span className="rename-arrow">→</span><span className="rename-to">{basename(p).replace(/\.[^.]+$/, '')}.pdf</span></div>)}
        {paths.length > 12 && <div className="tool-hint">…and {paths.length - 12} more</div>}
      </div>
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy} onClick={() => void run()}>
          {busy ? 'Converting…' : 'Convert'}
        </button>
      </div>
    </Modal>
  );
}

// ── Checksums ───────────────────────────────────────────────

function ChecksumsModal({ path, onClose }: { path: string; onClose: () => void }) {
  const addToast = useAppStore(s => s.addToast);
  const [hashes, setHashes] = useState<HashEntry[] | null>(null);
  const [expected, setExpected] = useState('');
  const [verdict, setVerdict] = useState<boolean | null>(null);

  useEffect(() => {
    let dead = false;
    invoke<HashEntry[]>('hash_file', { path })
      .then(h => { if (!dead) setHashes(h); })
      .catch(e => { if (!dead) addToast(`Hash failed: ${String(e)}`, 'error'); });
    return () => { dead = true; };
  }, [path]);

  const verify = async () => {
    try {
      setVerdict(await invoke<boolean>('verify_hash', { path, expected, algo: '' }));
    } catch (e) {
      addToast(`Verify failed: ${String(e)}`, 'error');
    }
  };

  return (
    <Modal title={`Checksums — ${basename(path)}`} onClose={onClose}>
      {!hashes ? (
        <div className="modal-text">Hashing…</div>
      ) : (
        <div className="hash-list">
          {hashes.map(h => (
            <div key={h.algo} className="hash-row">
              <span className="hash-algo">{h.algo}</span>
              <code className="hash-hex" title={h.hex}>{h.hex}</code>
              <button
                className="btn btn-ghost hash-copy"
                onClick={() => {
                  void navigator.clipboard.writeText(h.hex);
                  addToast(`${h.algo} copied`, 'success');
                }}
              >Copy</button>
            </div>
          ))}
        </div>
      )}
      <div className="tool-fields">
        <input
          className="modal-input" placeholder="Paste expected hash to verify…"
          value={expected} spellCheck={false}
          onChange={e => { setExpected(e.target.value); setVerdict(null); }}
          onKeyDown={e => { if (e.key === 'Enter' && expected.trim()) void verify(); }}
        />
        <button className="btn btn-ghost" disabled={!expected.trim()} onClick={() => void verify()}>
          Verify
        </button>
      </div>
      {verdict !== null && (
        <div className={`modal-text ${verdict ? 'hash-match' : 'hash-miss'}`}>
          {verdict ? '✓ Hash matches' : '✗ No algorithm produced this hash'}
        </div>
      )}
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Close</button>
      </div>
    </Modal>
  );
}

// ── Secure delete ───────────────────────────────────────────

function SecureDeleteModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const secureDelete = useAppStore(s => s.secureDelete);
  const [passes, setPasses] = useState(1);
  const [confirmText, setConfirmText] = useState('');
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    if (await secureDelete(paths, passes)) onClose();
    setBusy(false);
  };

  return (
    <Modal title={`Securely delete ${paths.length} file${paths.length !== 1 ? 's' : ''}`} onClose={onClose}>
      <div className="modal-text">
        This overwrites the file contents before unlinking. Unlike Move to Trash this is
        <strong> permanent</strong> — it cannot be undone and does not appear in the undo journal.
      </div>
      <div className="tool-fields">
        <select className="profile-terminal" value={passes} onChange={e => setPasses(Number(e.target.value))}>
          <option value={1}>1 pass — zero fill</option>
          <option value={3}>3 passes</option>
          <option value={7}>7 passes</option>
        </select>
      </div>
      <div className="tool-fields">
        <input
          className="modal-input" placeholder='Type "delete" to confirm'
          value={confirmText} onChange={e => setConfirmText(e.target.value)}
          autoFocus spellCheck={false}
        />
      </div>
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button
          className="btn btn-primary danger"
          disabled={busy || confirmText.trim().toLowerCase() !== 'delete'}
          onClick={() => void run()}
        >
          {busy ? 'Erasing…' : 'Erase Permanently'}
        </button>
      </div>
    </Modal>
  );
}

// ── Compress options ────────────────────────────────────────

function CompressModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const { compressItems, currentPath, entries } = useAppStore();
  const [level, setLevel] = useState('balanced');
  const [format, setFormat] = useState<'zip' | '7z' | 'tar.gz'>('zip');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  // Estimate compressed size — deflate typically lands ~65% of source on
  // mixed content; already-compressed formats won't shrink. Honest ballpark.
  const srcTotal = paths.reduce((acc, p) => {
    const e = entries.find(en => en.path === p);
    return acc + (e?.size ?? 0);
  }, 0);

  const run = async () => {
    setBusy(true);
    const lvl = level === 'fast' ? 1 : level === 'max' ? 9 : null;
    // tar.gz has no encryption; the password field is hidden for it.
    await compressItems(paths, currentPath, lvl ?? undefined, format === 'tar.gz' ? undefined : password || undefined, format);
    setBusy(false);
    onClose();
  };

  return (
    <Modal title={`Compress ${paths.length} item${paths.length !== 1 ? 's' : ''}`} onClose={onClose}>
      <ModeTabs
        modes={[['zip', 'ZIP — opens anywhere'], ['7z', '7z — smallest'], ['tar.gz', 'tar.gz — Unix']] as const}
        value={format}
        onChange={setFormat}
      />
      <div className="tool-fields">
        <select className="profile-terminal" value={level} onChange={e => setLevel(e.target.value)}>
          <option value="fast">Fast — bigger file</option>
          <option value="balanced">Balanced</option>
          <option value="max">Maximum — slowest</option>
        </select>
        {format !== 'tar.gz' && (
          <input
            className="modal-input" type="password" placeholder="Password (optional — AES-256)"
            value={password} onChange={e => setPassword(e.target.value)} spellCheck={false}
          />
        )}
      </div>
      {srcTotal > 0 && (
        <div className="modal-text">
          {formatSize(srcTotal, false)} uncompressed{password ? ' · encrypted' : ''}
        </div>
      )}
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy} onClick={() => void run()}>
          {busy ? 'Compressing…' : `Create .${format}`}
        </button>
      </div>
    </Modal>
  );
}

// ── Archive analysis ────────────────────────────────────────

function ArchiveInfoModal({ path, onClose }: { path: string; onClose: () => void }) {
  const [info, setInfo] = useState<ArchiveAnalysis | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let dead = false;
    invoke<ArchiveAnalysis>('analyze_archive', { path })
      .then(a => { if (!dead) setInfo(a); })
      .catch(e => { if (!dead) setErr(String(e)); });
    return () => { dead = true; };
  }, [path]);

  const ratio = info && info.uncompressed_size > 0
    ? Math.round((1 - info.archive_size / info.uncompressed_size) * 100)
    : 0;

  return (
    <Modal title={`Archive contents — ${basename(path)}`} onClose={onClose} wide>
      {err ? (
        <div className="modal-text hash-miss">{err}</div>
      ) : !info ? (
        <div className="modal-text">Reading archive…</div>
      ) : (
        <>
          <div className="modal-text">
            {info.file_count} file{info.file_count !== 1 ? 's' : ''}
            {info.dir_count ? `, ${info.dir_count} folder${info.dir_count !== 1 ? 's' : ''}` : ''}
            {' · '}{formatSize(info.uncompressed_size, false)} unpacked
            {' · '}{formatSize(info.archive_size, false)} on disk
            {ratio > 0 ? ` (${ratio}% smaller)` : ''}
          </div>
          {info.top_types.length > 0 && (
            <div className="modal-text">
              Types: {info.top_types.map(([t, n]) => `${t} ×${n}`).join(', ')}
            </div>
          )}
          {info.flags.length > 0 && (
            <div className="archive-flags">
              <div className="tool-hint" style={{ marginBottom: 4 }}>
                ⚠ {info.flags.length} member{info.flags.length !== 1 ? 's' : ''} worth reviewing before sharing/extracting
              </div>
              {info.flags.map(f => (
                <div key={f.path + f.reason} className="archive-flag-row">
                  <span className="dupe-name" title={f.path}>{f.path}</span>
                  <span className="dupe-dir">{f.reason}</span>
                </div>
              ))}
            </div>
          )}
          {info.flags.length === 0 && (
            <div className="modal-text">No suspicious members detected.</div>
          )}
        </>
      )}
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Close</button>
      </div>
    </Modal>
  );
}

// ── Duplicates ──────────────────────────────────────────────

export function DuplicatesModal() {
  const {
    dupesOpen, dupesScanning, dupesTrashing, dupeGroups, dupeChecked, setDupeChecked, trashDupes, closeDupes,
  } = useAppStore();

  if (!dupesOpen) return null;

  const totalWaste = dupeGroups.reduce(
    (acc, g) => acc + g.size * g.paths.filter(p => dupeChecked.has(p)).length, 0,
  );

  const toggle = (p: string) => {
    const next = new Set(dupeChecked);
    if (next.has(p)) next.delete(p); else next.add(p);
    setDupeChecked(next);
  };

  return (
    <div className="modal-backdrop" onClick={closeDupes}>
      <div className="modal tool-modal tool-modal-wide dupes-modal" onClick={e => e.stopPropagation()}>
        <div className="modal-title">Duplicates</div>
        {dupesScanning ? (
          <div className="modal-text">Scanning…</div>
        ) : dupeGroups.length === 0 ? (
          <div className="modal-text">No duplicates found.</div>
        ) : (
          <div className="dupes-list">
            {dupeGroups.map((g, gi) => (
              <div key={gi} className="dupe-group">
                <div className="dupe-group-head">
                  {formatSize(g.size, false)} × {g.paths.length} — same content
                </div>
                {g.paths.map(p => (
                  <label key={p} className="dupe-row">
                    <input
                      type="checkbox"
                      checked={dupeChecked.has(p)}
                      onChange={() => toggle(p)}
                    />
                    <span className="dupe-name" title={p}>{basename(p)}</span>
                    <span className="dupe-dir" title={p}>{dirname(p)}</span>
                  </label>
                ))}
              </div>
            ))}
          </div>
        )}
        <div className="modal-actions">
          {dupeChecked.size > 0 && (
            <span className="tool-hint">{dupeChecked.size} selected · {formatSize(totalWaste, false)}</span>
          )}
          <button className="btn btn-ghost" onClick={closeDupes}>Close</button>
          {dupeGroups.length > 0 && (
            <button
              className="btn btn-primary danger"
              disabled={!dupeChecked.size || dupesTrashing}
              onClick={() => void trashDupes()}
            >
              {dupesTrashing ? 'Moving…' : 'Move to Trash'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function ToolModals() {
  const toolModal = useAppStore(s => s.toolModal);
  const closeToolModal = useAppStore(s => s.closeToolModal);
  useCopyPathShortcut();
  if (!toolModal) return null;
  switch (toolModal.kind) {
    case 'rename': return <BatchRenameModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'image': return <ImageToolsModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'pdfExtract': return <PdfExtractModal path={toolModal.path} onClose={closeToolModal} />;
    case 'pdfCompress': return <PdfCompressModal path={toolModal.path} onClose={closeToolModal} />;
    case 'checksums': return <ChecksumsModal path={toolModal.path} onClose={closeToolModal} />;
    case 'secureDelete': return <SecureDeleteModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'compress': return <CompressModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'archiveInfo': return <ArchiveInfoModal path={toolModal.path} onClose={closeToolModal} />;
    case 'pdfOrganize': return <PdfOrganizeModal path={toolModal.path} onClose={closeToolModal} />;
    case 'pdfRedact': return <PdfRedactModal path={toolModal.path} onClose={closeToolModal} />;
    case 'compare': return <CompareModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'toPdf': return <ToPdfModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'ocrText': return <OcrTextModal path={toolModal.path} text={toolModal.text} onClose={closeToolModal} />;
    case 'media': return <MediaModal path={toolModal.path} onClose={closeToolModal} />;
    case 'meta': return <MetaModal path={toolModal.path} onClose={closeToolModal} />;
    case 'ai': return <AiModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'workflow': return <WorkflowModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'find': return <FindModal dir={toolModal.dir} onClose={closeToolModal} />;
    case 'transcribe': return <TranscribeModal path={toolModal.path} onClose={closeToolModal} />;
    case 'imageEdit': return <ImageEditor path={toolModal.path} onClose={closeToolModal} />;
    case 'stitch': return <StitchModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'qrNew': return <QrNewModal dir={toolModal.dir} onClose={closeToolModal} />;
    case 'qrRead': return <QrReadModal path={toolModal.path} codes={toolModal.codes} onClose={closeToolModal} />;
    case 'pdfSplit': return <PdfSplitModal path={toolModal.path} onClose={closeToolModal} />;
    case 'pdfPassword': return <PdfPasswordModal path={toolModal.path} onClose={closeToolModal} />;
    case 'pdfStamp': return <PdfStampModal path={toolModal.path} initial={toolModal.mode} onClose={closeToolModal} />;
    case 'pdfSign': return <PdfSignModal path={toolModal.path} onClose={closeToolModal} />;
    case 'pdfImages': return <PdfImagesModal path={toolModal.path} onClose={closeToolModal} />;
    case 'pdfCrop': return <PdfCropModal path={toolModal.path} onClose={closeToolModal} />;
    case 'pdfForm': return <PdfFormModal path={toolModal.path} onClose={closeToolModal} />;
    case 'join': return <JoinModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'dataPreview': return <DataPreviewModal path={toolModal.path} onClose={closeToolModal} />;
    case 'validate': return <ValidateModal path={toolModal.path} onClose={closeToolModal} />;
    case 'textStats': return <TextStatsModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'textEncoding': return <TextEncodingModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'replace': return <ReplaceModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'spaceUsage': return <SpaceUsageModal dir={toolModal.dir} onClose={closeToolModal} />;
    case 'largeOld': return <LargeOldModal dir={toolModal.dir} onClose={closeToolModal} />;
    case 'organize': return <OrganizeModal dir={toolModal.dir} initial={toolModal.mode} onClose={closeToolModal} />;
    case 'compareFolders': return <CompareFoldersModal left={toolModal.left} right={toolModal.right} onClose={closeToolModal} />;
    case 'splitFile': return <SplitFileModal path={toolModal.path} onClose={closeToolModal} />;
    case 'fileDates': return <FileDatesModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'encryptDmg': return <EncryptDmgModal paths={toolModal.paths} onClose={closeToolModal} />;
  }
}
