import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../../store';
import { Field, Modal, ModeTabs, basename } from './Modal';

interface PdfInfo { pages: number; encrypted: boolean; locked: boolean; hasForm: boolean }

function usePdfInfo(path: string) {
  const [info, setInfo] = useState<PdfInfo | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    invoke<PdfInfo>('pdf_info', { path }).then(setInfo).catch(e => setErr(String(e)));
  }, [path]);
  return { info, err };
}

function Actions({ onClose, busy, disabled, label, onRun }: {
  onClose: () => void; busy: boolean; disabled?: boolean; label: string; onRun: () => void;
}) {
  return (
    <div className="modal-actions">
      <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
      <button className="btn btn-primary" disabled={busy || disabled} onClick={onRun}>{busy ? 'Working…' : label}</button>
    </div>
  );
}

/** Run a tool, close on success. */
function useRun(onClose: () => void) {
  const toolRun = useAppStore(s => s.toolRun);
  const [busy, setBusy] = useState(false);
  const run = async (cmd: string, args: Record<string, unknown>, verb: string, done?: (o: string[]) => string) => {
    setBusy(true);
    const out = await toolRun(cmd, args, verb, done ? { done } : undefined);
    setBusy(false);
    if (out) onClose();
  };
  return { busy, run };
}

// ── Split ───────────────────────────────────────────────────

export function PdfSplitModal({ path, onClose }: { path: string; onClose: () => void }) {
  const { info } = usePdfInfo(path);
  const { busy, run } = useRun(onClose);
  const [mode, setMode] = useState<'every' | 'ranges'>('every');
  const [n, setN] = useState('1');
  const [ranges, setRanges] = useState('');
  const files = info && mode === 'every' && Number(n) > 0 ? Math.ceil(info.pages / Number(n)) : null;
  return (
    <Modal title={`Split "${basename(path)}"`} onClose={onClose}>
      <ModeTabs modes={[['every', 'Every N pages'], ['ranges', 'Custom ranges']] as const} value={mode} onChange={setMode} />
      {mode === 'every' ? (
        <div className="tool-fields">
          <Field label="Pages per file">
            <input className="modal-input tool-num" type="number" min={1} value={n} onChange={e => setN(e.target.value)} autoFocus />
          </Field>
          {files !== null && <span className="tool-hint">→ {files} file{files !== 1 ? 's' : ''}</span>}
        </div>
      ) : (
        <Field label="Ranges" hint="one file per item">
          <input className="modal-input" placeholder="1-3, 4-6, 7" value={ranges} onChange={e => setRanges(e.target.value)} autoFocus spellCheck={false} />
        </Field>
      )}
      {info && <div className="tool-hint">{info.pages} pages in this PDF.</div>}
      <Actions onClose={onClose} busy={busy} label="Split" onRun={() =>
        void run('pdf_split', { path, mode, spec: mode === 'every' ? n : ranges }, 'Split', o => `Split into ${o.length} PDFs`)} />
    </Modal>
  );
}

// ── Password ────────────────────────────────────────────────

export function PdfPasswordModal({ path, onClose }: { path: string; onClose: () => void }) {
  const { info, err } = usePdfInfo(path);
  const { busy, run } = useRun(onClose);
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [owner, setOwner] = useState('');
  if (err) return <Modal title="Password" onClose={onClose}><div className="modal-text">{err}</div></Modal>;
  if (!info) return <Modal title="Password" onClose={onClose}><div className="modal-text">Loading…</div></Modal>;
  if (info.encrypted) {
    return (
      <Modal title={`Remove password from "${basename(path)}"`} onClose={onClose}>
        <div className="modal-text">Saves an unlocked copy that opens without a password.</div>
        <Field label="Password">
          <input className="modal-input" type="password" value={pw} autoFocus onChange={e => setPw(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && pw) void run('pdf_unlock', { path, password: pw }, 'Removed password from'); }} />
        </Field>
        <Actions onClose={onClose} busy={busy} disabled={!pw} label="Remove Password"
          onRun={() => void run('pdf_unlock', { path, password: pw }, 'Removed password from')} />
      </Modal>
    );
  }
  const mismatch = pw2.length > 0 && pw !== pw2;
  return (
    <Modal title={`Add a password to "${basename(path)}"`} onClose={onClose}>
      <div className="modal-text">Saves a protected copy (AES encryption). Anyone opening it will need the password.</div>
      <Field label="Password"><input className="modal-input" type="password" value={pw} autoFocus onChange={e => setPw(e.target.value)} /></Field>
      <Field label="Confirm"><input className="modal-input" type="password" value={pw2} onChange={e => setPw2(e.target.value)} /></Field>
      {mismatch && <div className="tool-hint hash-miss">The passwords don't match.</div>}
      <Field label="Editing password" hint="optional">
        <input className="modal-input" type="password" value={owner} onChange={e => setOwner(e.target.value)} />
      </Field>
      <Actions onClose={onClose} busy={busy} disabled={!pw || pw !== pw2} label="Protect"
        onRun={() => void run('pdf_protect', { path, password: pw, ownerPassword: owner || undefined }, 'Protected')} />
    </Modal>
  );
}

// ── Page numbers / watermark / header & footer ─────────────

type StampMode = 'numbers' | 'watermark' | 'header';
const NUMBER_FORMATS = ['{n}', 'Page {n}', 'Page {n} of {total}', '{n} / {total}', '- {n} -'];

export function PdfStampModal({ path, onClose, initial }: { path: string; onClose: () => void; initial?: StampMode }) {
  const { info } = usePdfInfo(path);
  const { busy, run } = useRun(onClose);
  const [mode, setMode] = useState<StampMode>(initial ?? 'numbers');
  const [fmt, setFmt] = useState('Page {n} of {total}');
  const [pos, setPos] = useState('bottom-center');
  const [start, setStart] = useState(1);
  const [size, setSize] = useState(10);
  const [color, setColor] = useState('#000000');
  const [pages, setPages] = useState('');
  const [wmText, setWmText] = useState('CONFIDENTIAL');
  const [wmSize, setWmSize] = useState(60);
  const [wmOpacity, setWmOpacity] = useState(20);
  const [wmAngle, setWmAngle] = useState(45);
  const [wmColor, setWmColor] = useState('#ff0000');
  const [header, setHeader] = useState({ left: '', center: '', right: '' });
  const [footer, setFooter] = useState({ left: '{file}', center: '', right: '{date}' });

  const apply = () => {
    const texts: { text: string; align: string; vertical: string; size: number; color: string }[] = [];
    let watermark = null;
    let suffix = 'numbered';
    if (mode === 'numbers') {
      const [vertical, align] = pos.split('-');
      texts.push({ text: fmt, align, vertical, size, color });
    } else if (mode === 'watermark') {
      watermark = { text: wmText, size: wmSize, color: wmColor, opacity: wmOpacity / 100, angle: wmAngle };
      suffix = 'watermarked';
    } else {
      for (const [vertical, row] of [['top', header], ['bottom', footer]] as const) {
        for (const align of ['left', 'center', 'right'] as const) {
          if (row[align].trim()) texts.push({ text: row[align], align, vertical, size, color });
        }
      }
      suffix = 'with header';
    }
    void run('pdf_stamp', { path, spec: { texts, watermark, pages: pages || null, start }, suffix },
      mode === 'numbers' ? 'Numbered pages of' : mode === 'watermark' ? 'Watermarked' : 'Added header/footer to');
  };

  return (
    <Modal title={`"${basename(path)}"`} onClose={onClose} className="image-tools-modal">
      <ModeTabs modes={[['numbers', 'Page numbers'], ['watermark', 'Watermark'], ['header', 'Header & footer']] as const}
        value={mode} onChange={setMode} />
      {mode === 'numbers' && (
        <div className="tool-fields">
          <Field label="Format">
            <select className="profile-terminal" value={fmt} onChange={e => setFmt(e.target.value)}>
              {NUMBER_FORMATS.map(f => <option key={f} value={f}>{f.replace('{n}', '3').replace('{total}', '12')}</option>)}
            </select>
          </Field>
          <Field label="Position">
            <select className="profile-terminal" value={pos} onChange={e => setPos(e.target.value)}>
              {['bottom-center', 'bottom-right', 'bottom-left', 'top-center', 'top-right', 'top-left'].map(p =>
                <option key={p} value={p}>{p.replace('-', ' ').replace(/^\w/, c => c.toUpperCase())}</option>)}
            </select>
          </Field>
          <Field label="Start at"><input className="modal-input tool-num" type="number" value={start} onChange={e => setStart(Number(e.target.value) || 1)} /></Field>
        </div>
      )}
      {mode === 'watermark' && (
        <>
          <Field label="Text"><input className="modal-input" value={wmText} onChange={e => setWmText(e.target.value)} autoFocus /></Field>
          <div className="tool-fields">
            <label className="tool-check">Size <input type="range" min={12} max={160} value={wmSize} onChange={e => setWmSize(Number(e.target.value))} /> {wmSize}pt</label>
            <label className="tool-check">Opacity <input type="range" min={5} max={100} value={wmOpacity} onChange={e => setWmOpacity(Number(e.target.value))} /> {wmOpacity}%</label>
            <Field label="Angle">
              <select className="profile-terminal" value={wmAngle} onChange={e => setWmAngle(Number(e.target.value))}>
                <option value={45}>Diagonal</option><option value={0}>Horizontal</option><option value={90}>Vertical</option>
              </select>
            </Field>
            <Field label="Color"><input type="color" value={wmColor} onChange={e => setWmColor(e.target.value)} /></Field>
          </div>
        </>
      )}
      {mode === 'header' && (
        <>
          {(['header', 'footer'] as const).map(which => {
            const row = which === 'header' ? header : footer;
            const set = which === 'header' ? setHeader : setFooter;
            return (
              <div key={which} className="tool-fields hf-row">
                <span className="tool-field-label hf-label">{which === 'header' ? 'Header' : 'Footer'}</span>
                {(['left', 'center', 'right'] as const).map(a => (
                  <input key={a} className="modal-input" aria-label={`${which} ${a}`} placeholder={a}
                    value={row[a]} onChange={e => set({ ...row, [a]: e.target.value })} />
                ))}
              </div>
            );
          })}
          <div className="tool-hint">Use {'{n}'} page number, {'{total}'} pages, {'{date}'}, {'{file}'}.</div>
        </>
      )}
      {mode !== 'watermark' && (
        <div className="tool-fields">
          <Field label="Text size"><input className="modal-input tool-num" type="number" min={5} max={72} value={size} onChange={e => setSize(Number(e.target.value) || 10)} /></Field>
          <Field label="Color"><input type="color" value={color} onChange={e => setColor(e.target.value)} /></Field>
        </div>
      )}
      <Field label="Pages" hint={info ? `all ${info.pages} if empty` : 'all if empty'}>
        <input className="modal-input" placeholder="e.g. 2-10" value={pages} onChange={e => setPages(e.target.value)} spellCheck={false} />
      </Field>
      <Actions onClose={onClose} busy={busy} label="Apply" onRun={apply} />
    </Modal>
  );
}

// ── Sign ────────────────────────────────────────────────────

const SIG_KEY = 'filemanager_signature';
const SCRIPT_FONTS = ['Snell Roundhand', 'Bradley Hand', 'Apple Chancery', 'Noteworthy', 'Zapfino'];

function readSaved(): string | null {
  try { return localStorage.getItem(SIG_KEY); } catch { return null; }
}

export function PdfSignModal({ path, onClose }: { path: string; onClose: () => void }) {
  const { info } = usePdfInfo(path);
  const { busy, run } = useRun(onClose);
  const [how, setHow] = useState<'draw' | 'type' | 'saved'>(readSaved() ? 'saved' : 'draw');
  const [typed, setTyped] = useState('');
  const [font, setFont] = useState(SCRIPT_FONTS[0]);
  const [inkColor, setInkColor] = useState('#1a2a6c');
  const [remember, setRemember] = useState(true);
  const [page, setPage] = useState(0);
  const [preview, setPreview] = useState<{ url: string; w: number; h: number } | null>(null);
  const [box, setBox] = useState({ x: 0.55, y: 0.8, w: 0.3, h: 0.08 });
  const [allPages, setAllPages] = useState(false);
  const [drawn, setDrawn] = useState(false);
  const pad = useRef<HTMLCanvasElement>(null);
  const drawing = useRef<{ x: number; y: number } | null>(null);
  const drag = useRef<{ mode: 'move' | 'size'; sx: number; sy: number; start: typeof box } | null>(null);
  const pageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    invoke<[string, number, number]>('pdf_page_image', { path, page, width: 700 })
      .then(([url, w, h]) => setPreview({ url, w, h })).catch(() => setPreview(null));
  }, [path, page]);

  // Signature pad
  useEffect(() => {
    const c = pad.current;
    if (!c) return;
    const x = c.getContext('2d')!;
    c.width = 900; c.height = 260;
    x.clearRect(0, 0, c.width, c.height);
    setDrawn(false);
  }, [how]);

  const padPoint = (e: React.PointerEvent) => {
    const r = pad.current!.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * 900, y: ((e.clientY - r.top) / r.height) * 260 };
  };

  const signaturePng = (): string | null => {
    if (how === 'saved') return readSaved();
    if (how === 'draw') {
      if (!drawn || !pad.current) return null;
      return trimmed(pad.current);
    }
    if (!typed.trim()) return null;
    const c = document.createElement('canvas');
    c.width = 1200; c.height = 300;
    const x = c.getContext('2d')!;
    x.font = `120px "${font}", cursive`;
    x.fillStyle = inkColor;
    x.textBaseline = 'middle';
    x.fillText(typed, 20, 150);
    return trimmed(c);
  };

  // Crop the transparent edges so the box fits the ink.
  function trimmed(c: HTMLCanvasElement): string {
    const x = c.getContext('2d')!;
    const d = x.getImageData(0, 0, c.width, c.height).data;
    let x0 = c.width, y0 = c.height, x1 = 0, y1 = 0;
    for (let y = 0; y < c.height; y++) for (let xx = 0; xx < c.width; xx++) {
      if (d[(y * c.width + xx) * 4 + 3] > 10) { x0 = Math.min(x0, xx); y0 = Math.min(y0, y); x1 = Math.max(x1, xx); y1 = Math.max(y1, y); }
    }
    if (x1 <= x0) return c.toDataURL('image/png');
    const out = document.createElement('canvas');
    out.width = x1 - x0 + 8; out.height = y1 - y0 + 8;
    out.getContext('2d')!.drawImage(c, x0 - 4, y0 - 4, out.width, out.height, 0, 0, out.width, out.height);
    return out.toDataURL('image/png');
  }

  // Keep the box at the signature's aspect.
  const [sigAspect, setSigAspect] = useState(4);
  useEffect(() => {
    const png = how === 'saved' ? readSaved() : null;
    if (!png) return;
    const img = new Image();
    img.onload = () => setSigAspect(img.width / img.height);
    img.src = png;
  }, [how]);

  const apply = () => {
    const png = signaturePng();
    if (!png) return;
    if (remember && how !== 'saved') { try { localStorage.setItem(SIG_KEY, png); } catch { /* storage off */ } }
    void run('pdf_sign', { path, spec: { page, ...box, png, allPages } }, 'Signed');
  };

  const onBoxDown = (e: React.PointerEvent, mode: 'move' | 'size') => {
    e.stopPropagation();
    try { (e.target as Element).setPointerCapture(e.pointerId); } catch { /* synthetic */ }
    drag.current = { mode, sx: e.clientX, sy: e.clientY, start: box };
  };
  const onBoxMove = (e: React.PointerEvent) => {
    const d = drag.current;
    const el = pageRef.current;
    if (!d || !el || !preview) return;
    const r = el.getBoundingClientRect();
    const dx = (e.clientX - d.sx) / r.width, dy = (e.clientY - d.sy) / r.height;
    if (d.mode === 'move') {
      setBox({ ...d.start, x: Math.min(1 - d.start.w, Math.max(0, d.start.x + dx)), y: Math.min(1 - d.start.h, Math.max(0, d.start.y + dy)) });
    } else {
      const w = Math.min(1 - d.start.x, Math.max(0.04, d.start.w + dx));
      const h = (w * r.width) / sigAspect / r.height;
      setBox({ ...d.start, w, h: Math.min(1 - d.start.y, h) });
    }
  };

  const sigPreview = how === 'saved' ? readSaved() : null;

  return (
    <Modal title={`Sign "${basename(path)}"`} onClose={onClose} wide className="pdf-sign-modal">
      <div className="sign-layout">
        <div className="sign-left">
          <ModeTabs modes={(readSaved() ? [['saved', 'Saved'], ['draw', 'Draw'], ['type', 'Type']] : [['draw', 'Draw'], ['type', 'Type']]) as [typeof how, string][]}
            value={how} onChange={setHow} />
          {how === 'draw' && (
            <>
              <canvas ref={pad} className="sign-pad" aria-label="Draw your signature"
                onPointerDown={e => { try { (e.target as Element).setPointerCapture(e.pointerId); } catch { /* synthetic */ } drawing.current = padPoint(e); }}
                onPointerMove={e => {
                  if (!drawing.current) return;
                  const p = padPoint(e);
                  const x = pad.current!.getContext('2d')!;
                  x.strokeStyle = inkColor; x.lineWidth = 5; x.lineCap = 'round'; x.lineJoin = 'round';
                  x.beginPath(); x.moveTo(drawing.current.x, drawing.current.y); x.lineTo(p.x, p.y); x.stroke();
                  drawing.current = p;
                  if (!drawn) setDrawn(true);
                }}
                onPointerUp={() => {
                  drawing.current = null;
                  if (pad.current && drawn) {
                    const img = new Image();
                    img.onload = () => setSigAspect(img.width / img.height);
                    img.src = trimmed(pad.current);
                  }
                }} />
              <div className="tool-fields">
                <button className="btn btn-ghost btn-sm" onClick={() => { pad.current?.getContext('2d')?.clearRect(0, 0, 900, 260); setDrawn(false); }}>Clear</button>
                <Field label="Ink"><input type="color" value={inkColor} onChange={e => setInkColor(e.target.value)} /></Field>
              </div>
            </>
          )}
          {how === 'type' && (
            <>
              <input className="modal-input sign-typed" placeholder="Your name" value={typed} autoFocus
                style={{ fontFamily: `"${font}", cursive`, color: inkColor }} onChange={e => setTyped(e.target.value)} />
              <div className="tool-fields">
                <Field label="Style">
                  <select className="profile-terminal" value={font} onChange={e => setFont(e.target.value)}>
                    {SCRIPT_FONTS.map(f => <option key={f} value={f}>{f}</option>)}
                  </select>
                </Field>
                <Field label="Ink"><input type="color" value={inkColor} onChange={e => setInkColor(e.target.value)} /></Field>
              </div>
            </>
          )}
          {how === 'saved' && sigPreview && (
            <div className="sign-saved">
              <img src={sigPreview} alt="Saved signature" />
              <button className="btn btn-ghost btn-sm" onClick={() => { try { localStorage.removeItem(SIG_KEY); } catch { /* */ } setHow('draw'); }}>Forget</button>
            </div>
          )}
          {how !== 'saved' && (
            <label className="tool-check"><input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} /> Remember this signature</label>
          )}
          <div className="tool-fields">
            <Field label="Page">
              <input className="modal-input tool-num" type="number" min={1} max={info?.pages ?? 1} value={page + 1}
                onChange={e => setPage(Math.max(0, Math.min((info?.pages ?? 1) - 1, Number(e.target.value) - 1)))} />
            </Field>
            {info && <span className="tool-hint">of {info.pages}</span>}
          </div>
          <label className="tool-check"><input type="checkbox" checked={allPages} onChange={e => setAllPages(e.target.checked)} /> Same place on every page</label>
          <div className="tool-hint">Drag the box on the page to place it; drag its corner to resize.</div>
        </div>
        <div className="sign-page-wrap">
          {preview ? (
            <div ref={pageRef} className="sign-page" onPointerMove={onBoxMove} onPointerUp={() => { drag.current = null; }}>
              <img src={preview.url} alt={`Page ${page + 1}`} draggable={false} />
              <div className="sign-box" style={{ left: `${box.x * 100}%`, top: `${box.y * 100}%`, width: `${box.w * 100}%`, height: `${box.h * 100}%` }}
                onPointerDown={e => onBoxDown(e, 'move')}>
                {sigPreview && how === 'saved' ? <img src={sigPreview} alt="" draggable={false} /> : <span>Signature</span>}
                <div className="sign-handle" onPointerDown={e => onBoxDown(e, 'size')} />
              </div>
            </div>
          ) : <div className="modal-text">Loading page…</div>}
        </div>
      </div>
      <Actions onClose={onClose} busy={busy} label="Sign"
        disabled={how === 'draw' ? !drawn : how === 'type' ? !typed.trim() : !sigPreview} onRun={apply} />
    </Modal>
  );
}

// ── Export pages as images ──────────────────────────────────

export function PdfImagesModal({ path, onClose }: { path: string; onClose: () => void }) {
  const { info } = usePdfInfo(path);
  const { busy, run } = useRun(onClose);
  const [format, setFormat] = useState<'png' | 'jpeg'>('png');
  const [dpi, setDpi] = useState(150);
  const [quality, setQuality] = useState(90);
  const [pages, setPages] = useState('');
  return (
    <Modal title={`Export pages of "${basename(path)}"`} onClose={onClose}>
      <ModeTabs modes={[['png', 'PNG'], ['jpeg', 'JPEG']] as const} value={format} onChange={setFormat} />
      <div className="tool-fields">
        <Field label="Resolution">
          <select className="profile-terminal" value={dpi} onChange={e => setDpi(Number(e.target.value))}>
            <option value={72}>72 dpi (screen)</option><option value={150}>150 dpi</option>
            <option value={300}>300 dpi (print)</option><option value={600}>600 dpi</option>
          </select>
        </Field>
        {format === 'jpeg' && (
          <label className="tool-check">Quality <input type="range" min={30} max={100} value={quality} onChange={e => setQuality(Number(e.target.value))} /> {quality}</label>
        )}
      </div>
      <Field label="Pages" hint={info ? `all ${info.pages} if empty` : 'all if empty'}>
        <input className="modal-input" placeholder="e.g. 1-3, 5" value={pages} onChange={e => setPages(e.target.value)} spellCheck={false} />
      </Field>
      <Actions onClose={onClose} busy={busy} label="Export" onRun={() => void run('pdf_to_images',
        { path, format, dpi, quality: quality / 100, pages: pages || null }, 'Exported pages',
        o => `Exported ${o.length} image${o.length !== 1 ? 's' : ''}`)} />
    </Modal>
  );
}

// ── Crop margins ────────────────────────────────────────────

export function PdfCropModal({ path, onClose }: { path: string; onClose: () => void }) {
  const { busy, run } = useRun(onClose);
  const [mode, setMode] = useState<'auto' | 'manual'>('auto');
  const [unit, setUnit] = useState<'mm' | 'pt'>('mm');
  const [m, setM] = useState({ top: 10, right: 10, bottom: 10, left: 10 });
  const [preview, setPreview] = useState<{ url: string; w: number; h: number } | null>(null);
  useEffect(() => {
    invoke<[string, number, number]>('pdf_page_image', { path, page: 0, width: 320 })
      .then(([url, w, h]) => setPreview({ url, w, h })).catch(() => {});
  }, [path]);
  const toPt = (v: number) => (unit === 'mm' ? v * 72 / 25.4 : v);
  const pts = { top: toPt(m.top), right: toPt(m.right), bottom: toPt(m.bottom), left: toPt(m.left) };
  return (
    <Modal title={`Crop margins of "${basename(path)}"`} onClose={onClose}>
      <ModeTabs modes={[['auto', 'Trim white space'], ['manual', 'Fixed margins']] as const} value={mode} onChange={setMode} />
      {mode === 'auto' ? (
        <div className="modal-text">Finds the content on every page and trims the empty border around it.</div>
      ) : (
        <div className="crop-layout">
          <div className="crop-fields">
            {(['top', 'right', 'bottom', 'left'] as const).map(k => (
              <Field key={k} label={k[0].toUpperCase() + k.slice(1)}>
                <input className="modal-input tool-num" type="number" min={0} value={m[k]} onChange={e => setM({ ...m, [k]: Math.max(0, Number(e.target.value) || 0) })} />
              </Field>
            ))}
            <Field label="Unit">
              <select className="profile-terminal" value={unit} onChange={e => setUnit(e.target.value as 'mm' | 'pt')}>
                <option value="mm">mm</option><option value="pt">points</option>
              </select>
            </Field>
          </div>
          {preview && (
            <div className="crop-preview">
              <img src={preview.url} alt="First page" />
              <div className="crop-keep" style={{
                left: `${(pts.left / preview.w) * 100}%`, right: `${(pts.right / preview.w) * 100}%`,
                top: `${(pts.top / preview.h) * 100}%`, bottom: `${(pts.bottom / preview.h) * 100}%`,
              }} />
            </div>
          )}
        </div>
      )}
      <Actions onClose={onClose} busy={busy} label="Crop" onRun={() =>
        void run('pdf_crop', { path, margins: mode === 'auto' ? null : pts }, 'Cropped')} />
    </Modal>
  );
}

// ── Fill form ───────────────────────────────────────────────

interface FormField { id: string; page: number; name: string; kind: string; value: string; checked: boolean; options: string[]; readOnly: boolean }

export function PdfFormModal({ path, onClose }: { path: string; onClose: () => void }) {
  const { busy, run } = useRun(onClose);
  const [fields, setFields] = useState<FormField[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [flatten, setFlatten] = useState(false);
  useEffect(() => {
    invoke<FormField[]>('pdf_form_fields', { path })
      .then(f => {
        setFields(f);
        setValues(Object.fromEntries(f.map(x => [x.id, x.kind === 'checkbox' || x.kind === 'radio' ? String(x.checked) : x.value])));
      })
      .catch(e => setErr(String(e)));
  }, [path]);

  const setRadio = (f: FormField) => {
    const next = { ...values };
    for (const g of fields ?? []) if (g.kind === 'radio' && g.name === f.name) next[g.id] = String(g.id === f.id);
    setValues(next);
  };

  const editable = (fields ?? []).filter(f => f.kind !== 'signature');
  return (
    <Modal title={`Fill in "${basename(path)}"`} onClose={onClose} wide>
      {err && <div className="modal-text">{err}</div>}
      {fields && !editable.length && <div className="modal-text">This PDF has no fillable fields.</div>}
      {editable.length > 0 && (
        <div className="form-fields">
          {editable.map(f => (
            <label key={f.id} className={`form-field${f.readOnly ? ' readonly' : ''}`}>
              <span className="form-field-name" title={f.name}>{f.name || '(unnamed)'}{f.kind === 'radio' && f.value ? ` — ${f.value}` : ''}</span>
              {f.kind === 'text' && (
                <input className="modal-input" disabled={f.readOnly} value={values[f.id] ?? ''} onChange={e => setValues({ ...values, [f.id]: e.target.value })} />
              )}
              {f.kind === 'choice' && (
                <select className="profile-terminal" disabled={f.readOnly} value={values[f.id] ?? ''} onChange={e => setValues({ ...values, [f.id]: e.target.value })}>
                  <option value="" />
                  {f.options.map(o => <option key={o} value={o}>{o}</option>)}
                </select>
              )}
              {f.kind === 'checkbox' && (
                <input type="checkbox" disabled={f.readOnly} checked={values[f.id] === 'true'} onChange={e => setValues({ ...values, [f.id]: String(e.target.checked) })} />
              )}
              {f.kind === 'radio' && (
                <input type="radio" disabled={f.readOnly} checked={values[f.id] === 'true'} onChange={() => setRadio(f)} />
              )}
              <span className="tool-hint">p{f.page + 1}</span>
            </label>
          ))}
        </div>
      )}
      <label className="tool-check"><input type="checkbox" checked={flatten} onChange={e => setFlatten(e.target.checked)} /> Flatten (answers can't be changed afterwards)</label>
      <Actions onClose={onClose} busy={busy} disabled={!editable.length} label="Save Filled Copy"
        onRun={() => void run('pdf_form_fill', { path, values, flatten }, 'Filled in')} />
    </Modal>
  );
}
