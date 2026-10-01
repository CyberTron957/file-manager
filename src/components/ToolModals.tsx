import { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../store';
import { formatSize } from '../utils';
import type { ArchiveAnalysis, HashEntry, RenamePreviewItem, RenameRule } from '../types';

const basename = (p: string) => p.split('/').filter(Boolean).pop() ?? p;
const dirname = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';

function Modal({ title, children, onClose, wide }: {
  title: string;
  children: React.ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className={`modal tool-modal${wide ? ' tool-modal-wide' : ''}`} onClick={e => e.stopPropagation()}>
        <div className="modal-title">{title}</div>
        {children}
      </div>
    </div>
  );
}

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

  const renameable = items.filter(i => !i.error && i.to !== i.from);
  const errors = items.filter(i => i.error);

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
        {items.map(i => (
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
          {applying ? 'Renaming…' : `Rename ${renameable.length || ''}`.trim()}
        </button>
      </div>
    </Modal>
  );
}

// ── Image tools ─────────────────────────────────────────────

const IMG_FORMATS = ['jpeg', 'png', 'heic', 'webp', 'tiff', 'bmp', 'gif'];

function ImageToolsModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const { imageConvert, imageCompress, imageStrip } = useAppStore();
  const [mode, setMode] = useState<'convert' | 'compress' | 'strip'>('convert');
  const [format, setFormat] = useState('jpeg');
  const [quality, setQuality] = useState(80);
  const [maxDim, setMaxDim] = useState('');
  const [targetKb, setTargetKb] = useState(500);
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    try {
      if (mode === 'convert') {
        await imageConvert(paths, format, quality, maxDim ? Number(maxDim) : undefined);
      } else if (mode === 'compress') {
        await imageCompress(paths, targetKb);
      } else {
        await imageStrip(paths);
      }
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Image tools — ${paths.length} item${paths.length !== 1 ? 's' : ''}`} onClose={onClose}>
      <div className="tool-modes">
        {(['convert', 'compress', 'strip'] as const).map(m => (
          <button key={m} className={`btn btn-ghost tool-mode${mode === m ? ' active' : ''}`}
            onClick={() => setMode(m)}>
            {m === 'convert' ? 'Convert' : m === 'compress' ? 'Fit under size' : 'Strip metadata'}
          </button>
        ))}
      </div>

      {mode === 'convert' && (
        <div className="tool-fields">
          <select className="profile-terminal" value={format} onChange={e => setFormat(e.target.value)}>
            {IMG_FORMATS.map(f => <option key={f} value={f}>{f.toUpperCase()}</option>)}
          </select>
          <label className="tool-check" title="JPEG/HEIC/WebP only">
            quality <input type="range" min={10} max={100} value={quality}
              onChange={e => setQuality(Number(e.target.value))} /> {quality}
          </label>
          <input className="modal-input tool-num" type="number" min={0} placeholder="max px"
            title="Fit within this many pixels (optional)" value={maxDim}
            onChange={e => setMaxDim(e.target.value)} />
        </div>
      )}

      {mode === 'compress' && (
        <div className="tool-fields">
          <span className="tool-hint">Fit each image under</span>
          <input className="modal-input tool-num" type="number" min={16} value={targetKb}
            onChange={e => setTargetKb(Math.max(16, Number(e.target.value) || 16))} />
          <span className="tool-hint">KB (output is JPEG)</span>
        </div>
      )}

      {mode === 'strip' && (
        <div className="modal-text">
          Writes a copy with EXIF, GPS and IPTC metadata removed. Originals are untouched.
        </div>
      )}

      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy} onClick={() => void run()}>
          {busy ? 'Working…' : 'Apply'}
        </button>
      </div>
    </Modal>
  );
}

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
  const [dpi, setDpi] = useState(120);
  const [quality, setQuality] = useState(60);
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    if (await pdfCompress(path, dpi, quality / 100)) onClose();
    setBusy(false);
  };

  return (
    <Modal title={`Compress PDF — ${basename(path)}`} onClose={onClose}>
      <div className="modal-text">
        Re-renders pages as images at the chosen DPI — smaller file, but text is no
        longer selectable. The original is untouched.
      </div>
      <div className="tool-fields">
        <select className="profile-terminal" value={dpi} onChange={e => setDpi(Number(e.target.value))}>
          {[96, 120, 150, 200].map(d => <option key={d} value={d}>{d} DPI</option>)}
        </select>
        <label className="tool-check">
          quality <input type="range" min={20} max={95} value={quality}
            onChange={e => setQuality(Number(e.target.value))} /> {quality}%
        </label>
      </div>
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy} onClick={() => void run()}>
          {busy ? 'Compressing…' : 'Compress'}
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
    await compressItems(paths, currentPath, lvl ?? undefined, password || undefined);
    setBusy(false);
    onClose();
  };

  return (
    <Modal title={`Compress ${paths.length} item${paths.length !== 1 ? 's' : ''}`} onClose={onClose}>
      <div className="tool-fields">
        <select className="profile-terminal" value={level} onChange={e => setLevel(e.target.value)}>
          <option value="fast">Fast — bigger file</option>
          <option value="balanced">Balanced</option>
          <option value="max">Maximum — slowest</option>
        </select>
        <input
          className="modal-input" type="password" placeholder="Password (optional — AES-256)"
          value={password} onChange={e => setPassword(e.target.value)} spellCheck={false}
        />
      </div>
      {srcTotal > 0 && (
        <div className="modal-text">
          {formatSize(srcTotal, false)} uncompressed{password ? ' · encrypted' : ''}
        </div>
      )}
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy} onClick={() => void run()}>
          {busy ? 'Compressing…' : 'Create .zip'}
        </button>
      </div>
    </Modal>
  );
}

// ── Archive analysis ────────────────────────────────────────

function ArchiveInfoModal({ path, onClose }: { path: string; onClose: () => void }) {
  const addToast = useAppStore(s => s.addToast);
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
  const { dupesOpen, dupesScanning, dupeGroups, dupeChecked, setDupeChecked, trashDupes, closeDupes } =
    useAppStore();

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
          <button
            className="btn btn-primary danger"
            disabled={!dupeChecked.size}
            onClick={() => void trashDupes()}
          >
            Move to Trash
          </button>
        </div>
      </div>
    </div>
  );
}

export function ToolModals() {
  const toolModal = useAppStore(s => s.toolModal);
  const closeToolModal = useAppStore(s => s.closeToolModal);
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
  }
}
