import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../../store';
import { Field, Modal, ModeTabs, basename, extOf } from './Modal';
import {
  FONT_STACK, LOSSY, SAVE_FORMATS, canvasFrom, ctx2d, defaultFormatFor, loadBitmap, loadBitmapFromFile,
  newCanvas, saveCanvas, type SaveFormat,
} from './imageCanvas';

const CONVERT_FORMATS = ['jpeg', 'png', 'heic', 'webp', 'avif', 'tiff', 'bmp', 'gif'];

type Mode = 'convert' | 'resize' | 'rotate' | 'compress' | 'border' | 'watermark' | 'icon' | 'strip';
const MODES: [Mode, string][] = [
  ['convert', 'Convert'], ['resize', 'Resize'], ['rotate', 'Rotate'], ['compress', 'Fit under size'],
  ['border', 'Border'], ['watermark', 'Watermark'], ['icon', 'Make icon'], ['strip', 'Strip metadata'],
];

/** Batch image tools for the selection. Every action writes new files. */
export function ImageToolsModal({ paths, onClose, initial }: { paths: string[]; onClose: () => void; initial?: Mode }) {
  const { imageConvert, imageCompress, imageStrip, toolRunEach, toolRun, recordOutputs, addToast } = useAppStore();
  const [mode, setMode] = useState<Mode>(initial ?? 'convert');
  const [busy, setBusy] = useState(false);
  const n = paths.length;

  // Convert
  const [format, setFormat] = useState('jpeg');
  const [quality, setQuality] = useState(80);
  const [maxDim, setMaxDim] = useState('');
  // Fit under size
  const [targetKb, setTargetKb] = useState(500);
  // Resize
  const [resizeBy, setResizeBy] = useState<'px' | 'pct'>('px');
  const [first, setFirst] = useState<[number, number] | null>(null);
  const [w, setW] = useState('');
  const [h, setH] = useState('');
  const [lock, setLock] = useState(true);
  const [pct, setPct] = useState(50);
  // Border
  const [square, setSquare] = useState(false);
  const [border, setBorder] = useState(20);
  const [padColor, setPadColor] = useState('#ffffff');

  useEffect(() => {
    invoke<[number, number]>('image_size', { path: paths[0] })
      .then(sz => { setFirst(sz); setW(String(sz[0])); setH(String(sz[1])); })
      .catch(() => {});
  }, [paths]);

  const onW = (v: string) => {
    setW(v);
    if (lock && first && Number(v) > 0) setH(String(Math.max(1, Math.round((Number(v) * first[1]) / first[0]))));
  };
  const onH = (v: string) => {
    setH(v);
    if (lock && first && Number(v) > 0) setW(String(Math.max(1, Math.round((Number(v) * first[0]) / first[1]))));
  };

  const wrap = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try { await fn(); onClose(); } finally { setBusy(false); }
  };

  const transform = (op: Record<string, unknown>, verb: string) =>
    wrap(() => toolRunEach(paths, 'image_transform', p => ({ path: p, op }), verb));

  const runResize = () => wrap(async () => {
    if (resizeBy === 'pct') {
      await toolRunEach(paths, 'image_transform', p => ({ path: p, op: { op: 'scale', percent: pct } }), 'Resized');
      return;
    }
    const tw = Math.round(Number(w)), th = Math.round(Number(h));
    if (!(tw > 0 && th > 0)) { addToast('Enter a width and height', 'error'); return; }
    // With proportions locked, each image keeps its own aspect at this width.
    const outs: string[] = [];
    const errs: string[] = [];
    for (const p of paths) {
      try {
        let ph = th;
        if (lock && n > 1) {
          const [iw, ih] = await invoke<[number, number]>('image_size', { path: p });
          ph = Math.max(1, Math.round((tw * ih) / iw));
        }
        outs.push(await invoke<string>('image_transform', { path: p, op: { op: 'resize', width: tw, height: ph } }));
      } catch (e) { errs.push(`${basename(p)}: ${String(e)}`); }
    }
    if (outs.length) await recordOutputs(outs, `Resized ${outs.length} image${outs.length !== 1 ? 's' : ''}`);
    if (errs.length) addToast(errs.join('; '), 'error');
  });

  return (
    <Modal title={`Image tools — ${n} image${n !== 1 ? 's' : ''}`} onClose={onClose} className="image-tools-modal">
      <ModeTabs modes={MODES} value={mode} onChange={setMode} columns={4} />

      {mode === 'convert' && (
        <div className="tool-fields">
          <Field label="Format">
            <select className="profile-terminal" value={format} onChange={e => setFormat(e.target.value)}>
              {CONVERT_FORMATS.map(f => <option key={f} value={f}>{f === 'jpeg' ? 'JPEG' : f === 'webp' ? 'WebP' : f.toUpperCase()}</option>)}
            </select>
          </Field>
          {LOSSY.has(format) && (
            <label className="tool-check">Quality
              <input type="range" min={10} max={100} value={quality} onChange={e => setQuality(Number(e.target.value))} /> {quality}
            </label>
          )}
          <Field label="Max size" hint="px, optional">
            <input className="modal-input tool-num" type="number" min={0} value={maxDim} onChange={e => setMaxDim(e.target.value)} />
          </Field>
        </div>
      )}

      {mode === 'resize' && (
        <>
          <div className="tool-fields">
            <label className="tool-check"><input type="radio" checked={resizeBy === 'px'} onChange={() => setResizeBy('px')} /> Pixels</label>
            <label className="tool-check"><input type="radio" checked={resizeBy === 'pct'} onChange={() => setResizeBy('pct')} /> Percent</label>
          </div>
          {resizeBy === 'px' ? (
            <div className="tool-fields">
              <Field label="Width"><input className="modal-input tool-num" type="number" min={1} value={w} onChange={e => onW(e.target.value)} /></Field>
              <Field label="Height"><input className="modal-input tool-num" type="number" min={1} value={h} onChange={e => onH(e.target.value)} /></Field>
              <label className="tool-check"><input type="checkbox" checked={lock} onChange={e => setLock(e.target.checked)} /> Keep proportions</label>
            </div>
          ) : (
            <div className="tool-fields">
              <label className="tool-check">Scale
                <input type="range" min={5} max={200} step={5} value={pct} onChange={e => setPct(Number(e.target.value))} /> {pct}%
              </label>
              {first && <span className="tool-hint">{first[0]}×{first[1]} → {Math.round(first[0] * pct / 100)}×{Math.round(first[1] * pct / 100)}</span>}
            </div>
          )}
          {first && resizeBy === 'px' && n > 1 && lock && (
            <div className="tool-hint">Each image keeps its own proportions at this width.</div>
          )}
        </>
      )}

      {mode === 'rotate' && (
        <div className="tool-grid-buttons">
          <button className="btn btn-ghost" disabled={busy} onClick={() => transform({ op: 'rotate', degrees: -90 }, 'Rotated')}>Rotate left 90°</button>
          <button className="btn btn-ghost" disabled={busy} onClick={() => transform({ op: 'rotate', degrees: 90 }, 'Rotated')}>Rotate right 90°</button>
          <button className="btn btn-ghost" disabled={busy} onClick={() => transform({ op: 'rotate', degrees: 180 }, 'Rotated')}>Rotate 180°</button>
          <button className="btn btn-ghost" disabled={busy} onClick={() => transform({ op: 'flip', vertical: false }, 'Flipped')}>Flip horizontal</button>
          <button className="btn btn-ghost" disabled={busy} onClick={() => transform({ op: 'flip', vertical: true }, 'Flipped')}>Flip vertical</button>
        </div>
      )}

      {mode === 'compress' && (
        <div className="tool-fields">
          <Field label="Fit each image under" hint="KB (saves as JPEG)">
            <input className="modal-input tool-num" type="number" min={16} value={targetKb}
              onChange={e => setTargetKb(Math.max(16, Number(e.target.value) || 16))} />
          </Field>
        </div>
      )}

      {mode === 'border' && (
        <div className="tool-fields">
          <label className="tool-check"><input type="checkbox" checked={square} onChange={e => setSquare(e.target.checked)} /> Pad to a square</label>
          <Field label="Border" hint="px">
            <input className="modal-input tool-num" type="number" min={0} max={2000} value={border}
              onChange={e => setBorder(Math.max(0, Number(e.target.value) || 0))} />
          </Field>
          <Field label="Color"><input type="color" value={padColor} onChange={e => setPadColor(e.target.value)} /></Field>
        </div>
      )}

      {mode === 'watermark' && <WatermarkPanel paths={paths} onDone={onClose} />}

      {mode === 'icon' && (
        n === 1 ? (
          <>
            <div className="modal-text">Makes every size from this image (non-square images are centered on a transparent square).</div>
            <div className="tool-grid-buttons">
              <button className="btn btn-ghost" disabled={busy} onClick={() => wrap(() => toolRun('image_make_icon', { path: paths[0], kind: 'icns' }, 'Made macOS icon'))}>macOS icon (.icns)</button>
              <button className="btn btn-ghost" disabled={busy} onClick={() => wrap(() => toolRun('image_make_icon', { path: paths[0], kind: 'ico' }, 'Made Windows icon'))}>Windows icon (.ico)</button>
              <button className="btn btn-ghost" disabled={busy} onClick={() => wrap(() => toolRun('image_make_icon', { path: paths[0], kind: 'favicon' }, 'Made favicon set', { dirs: true }))}>Website favicon set</button>
            </div>
          </>
        ) : <div className="modal-text">Select a single image to make an icon from.</div>
      )}

      {mode === 'strip' && (
        <div className="modal-text">Writes a copy with EXIF, GPS and IPTC metadata removed. Originals are untouched.</div>
      )}

      {mode !== 'rotate' && mode !== 'watermark' && mode !== 'icon' && (
        <div className="modal-actions">
          <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy} onClick={() => {
            if (mode === 'convert') void wrap(() => imageConvert(paths, format, quality, maxDim ? Number(maxDim) : undefined));
            else if (mode === 'compress') void wrap(() => imageCompress(paths, targetKb));
            else if (mode === 'strip') void wrap(() => imageStrip(paths));
            else if (mode === 'resize') void runResize();
            else if (mode === 'border') {
              if (!square && border <= 0) { addToast('Choose a border width or pad to a square', 'error'); return; }
              void transform({ op: 'pad', square, border, color: padColor }, 'Added border to');
            }
          }}>
            {busy ? 'Working…' : 'Apply'}
          </button>
        </div>
      )}
      {(mode === 'rotate' || mode === 'icon') && (
        <div className="modal-actions"><button className="btn btn-ghost" onClick={onClose}>Close</button></div>
      )}
    </Modal>
  );
}

// ── Watermark ───────────────────────────────────────────────

type Pos = 'tl' | 'tc' | 'tr' | 'ml' | 'mc' | 'mr' | 'bl' | 'bc' | 'br' | 'tile';
const POSITIONS: [Pos, string][] = [
  ['tl', 'Top left'], ['tc', 'Top'], ['tr', 'Top right'],
  ['ml', 'Left'], ['mc', 'Center'], ['mr', 'Right'],
  ['bl', 'Bottom left'], ['bc', 'Bottom'], ['br', 'Bottom right'], ['tile', 'Tiled'],
];

interface WmOpts { text: string; logo: ImageBitmap | null; pos: Pos; size: number; opacity: number; color: string }

function drawWatermark(src: ImageBitmap, o: WmOpts): HTMLCanvasElement {
  const c = canvasFrom(src);
  const x = ctx2d(c);
  const W = c.width, H = c.height;
  const margin = Math.round(Math.min(W, H) * 0.03);
  // The mark's box: text or logo sized to `size`% of the image width.
  let mw: number, mh: number;
  const fontPx = Math.max(8, (W * o.size) / 100 / Math.max(4, o.text.length * 0.55));
  if (o.logo) {
    mw = (W * o.size) / 100;
    mh = mw * (o.logo.height / o.logo.width);
  } else {
    x.font = `700 ${fontPx}px ${FONT_STACK}`;
    mw = x.measureText(o.text).width;
    mh = fontPx;
  }
  const paint = (px: number, py: number) => {
    if (o.logo) { x.drawImage(o.logo, px, py, mw, mh); return; }
    x.font = `700 ${fontPx}px ${FONT_STACK}`;
    x.textBaseline = 'top';
    x.fillStyle = o.color;
    x.shadowColor = 'rgba(0,0,0,0.35)';
    x.shadowBlur = fontPx / 10;
    x.fillText(o.text, px, py);
  };
  x.save();
  x.globalAlpha = o.opacity / 100;
  if (o.pos === 'tile') {
    x.translate(W / 2, H / 2);
    x.rotate(-Math.PI / 6);
    const stepX = mw * 1.8, stepY = mh * 3.2;
    const span = Math.hypot(W, H);
    for (let yy = -span; yy < span; yy += stepY) {
      for (let xx = -span; xx < span; xx += stepX) paint(xx, yy);
    }
  } else {
    const col = o.pos[1], row = o.pos[0];
    const px = col === 'l' ? margin : col === 'r' ? W - mw - margin : (W - mw) / 2;
    const py = row === 't' ? margin : row === 'b' ? H - mh - margin : (H - mh) / 2;
    paint(px, py);
  }
  x.restore();
  return c;
}

function WatermarkPanel({ paths, onDone }: { paths: string[]; onDone: () => void }) {
  const { recordOutputs, addToast } = useAppStore();
  const [text, setText] = useState('© ');
  const [logo, setLogo] = useState<ImageBitmap | null>(null);
  const [logoName, setLogoName] = useState('');
  const [pos, setPos] = useState<Pos>('br');
  const [size, setSize] = useState(25);
  const [opacity, setOpacity] = useState(60);
  const [color, setColor] = useState('#ffffff');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<ImageBitmap | null>(null);
  const previewRef = useRef<HTMLCanvasElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => { loadBitmap(paths[0]).then(setPreview).catch(() => {}); }, [paths]);

  const opts: WmOpts = useMemo(() => ({ text, logo, pos, size, opacity, color }), [text, logo, pos, size, opacity, color]);

  useEffect(() => {
    const cv = previewRef.current;
    if (!cv || !preview) return;
    // Preview a downscaled copy — the full-size render happens on Apply.
    const s = Math.min(1, 360 / preview.width, 200 / preview.height);
    const small = newCanvas(preview.width * s, preview.height * s);
    ctx2d(small).drawImage(preview, 0, 0, small.width, small.height);
    createImageBitmap(small).then(bm => {
      const out = drawWatermark(bm, opts);
      cv.width = out.width; cv.height = out.height;
      ctx2d(cv).drawImage(out, 0, 0);
    });
  }, [preview, opts]);

  const apply = async () => {
    if (!logo && !text.trim()) { addToast('Type watermark text or choose a logo', 'error'); return; }
    setBusy(true);
    const outs: string[] = [];
    const errs: string[] = [];
    for (const p of paths) {
      try {
        const bm = await loadBitmap(p);
        const c = drawWatermark(bm, opts);
        outs.push(await saveCanvas(p, c, defaultFormatFor(extOf(p)), 92, ' watermarked'));
      } catch (e) { errs.push(`${basename(p)}: ${String(e)}`); }
    }
    setBusy(false);
    if (outs.length) await recordOutputs(outs, `Watermarked ${outs.length} image${outs.length !== 1 ? 's' : ''}`);
    if (errs.length) addToast(errs.join('; '), 'error');
    onDone();
  };

  return (
    <>
      <div className="wm-layout">
        <div className="wm-controls">
          <Field label="Text">
            <input className="modal-input" value={text} disabled={!!logo} onChange={e => setText(e.target.value)} />
          </Field>
          <div className="tool-fields">
            <button className="btn btn-ghost btn-sm" onClick={() => fileRef.current?.click()}>{logo ? 'Change logo…' : 'Use a logo…'}</button>
            {logo && <><span className="tool-hint" title={logoName}>{logoName}</span>
              <button className="btn btn-ghost btn-sm" onClick={() => { setLogo(null); setLogoName(''); }}>Remove</button></>}
            <input ref={fileRef} type="file" accept="image/*" hidden onChange={async e => {
              const f = e.target.files?.[0];
              if (!f) return;
              try { setLogo(await loadBitmapFromFile(f)); setLogoName(f.name); } catch { addToast('That file is not an image', 'error'); }
            }} />
          </div>
          <Field label="Position">
            <select className="profile-terminal" value={pos} onChange={e => setPos(e.target.value as Pos)}>
              {POSITIONS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </Field>
          <label className="tool-check">Size <input type="range" min={5} max={80} value={size} onChange={e => setSize(Number(e.target.value))} /> {size}%</label>
          <label className="tool-check">Opacity <input type="range" min={10} max={100} value={opacity} onChange={e => setOpacity(Number(e.target.value))} /> {opacity}%</label>
          {!logo && <Field label="Color"><input type="color" value={color} onChange={e => setColor(e.target.value)} /></Field>}
        </div>
        <canvas ref={previewRef} className="wm-preview" aria-label="Preview of the first image" />
      </div>
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onDone}>Cancel</button>
        <button className="btn btn-primary" disabled={busy} onClick={() => void apply()}>
          {busy ? 'Working…' : `Watermark ${paths.length} image${paths.length !== 1 ? 's' : ''}`}
        </button>
      </div>
    </>
  );
}

// ── Stitch ──────────────────────────────────────────────────

type Layout = 'row' | 'column' | 'grid';

function stitch(bms: ImageBitmap[], layout: Layout, gap: number, bg: string, match: boolean): HTMLCanvasElement {
  const cols = layout === 'row' ? bms.length : layout === 'column' ? 1 : Math.ceil(Math.sqrt(bms.length));
  const rows = Math.ceil(bms.length / cols);
  // Match sizes: same height in a row, same width in a column/grid cell.
  const refH = Math.min(...bms.map(b => b.height));
  const refW = Math.min(...bms.map(b => b.width));
  const sized = bms.map(b => {
    if (!match) return { b, w: b.width, h: b.height };
    if (layout === 'row') return { b, w: (b.width * refH) / b.height, h: refH };
    return { b, w: refW, h: (b.height * refW) / b.width };
  });
  const colW = Array.from({ length: cols }, (_, c) => Math.max(...sized.filter((_, i) => i % cols === c).map(s => s.w)));
  const rowH = Array.from({ length: rows }, (_, r) => Math.max(...sized.slice(r * cols, r * cols + cols).map(s => s.h)));
  const W = colW.reduce((a, b) => a + b, 0) + gap * (cols + 1);
  const H = rowH.reduce((a, b) => a + b, 0) + gap * (rows + 1);
  const scale = Math.min(1, 16000 / Math.max(W, H));
  const c = newCanvas(W * scale, H * scale);
  const x = ctx2d(c);
  x.scale(scale, scale);
  if (bg !== 'transparent') { x.fillStyle = bg; x.fillRect(0, 0, W, H); }
  x.imageSmoothingQuality = 'high';
  sized.forEach((s, i) => {
    const col = i % cols, row = Math.floor(i / cols);
    const cx = gap + colW.slice(0, col).reduce((a, b) => a + b, 0) + col * gap;
    const cy = gap + rowH.slice(0, row).reduce((a, b) => a + b, 0) + row * gap;
    x.drawImage(s.b, cx + (colW[col] - s.w) / 2, cy + (rowH[row] - s.h) / 2, s.w, s.h);
  });
  return c;
}

export function StitchModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const { recordOutputs, addToast } = useAppStore();
  const [order, setOrder] = useState(paths);
  const [bms, setBms] = useState<Record<string, ImageBitmap>>({});
  const [layout, setLayout] = useState<Layout>('row');
  const [gap, setGap] = useState(0);
  const [bg, setBg] = useState('#ffffff');
  const [transparent, setTransparent] = useState(false);
  const [match, setMatch] = useState(true);
  const [format, setFormat] = useState<SaveFormat>('png');
  const [busy, setBusy] = useState(false);
  const previewRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    let dead = false;
    Promise.all(paths.map(async p => [p, await loadBitmap(p)] as const))
      .then(list => !dead && setBms(Object.fromEntries(list)))
      .catch(e => addToast(`Couldn't load images: ${String(e)}`, 'error'));
    return () => { dead = true; };
  }, [paths, addToast]);

  const ready = order.every(p => bms[p]);
  const render = () => stitch(order.map(p => bms[p]), layout, gap, transparent ? 'transparent' : bg, match);

  useEffect(() => {
    const cv = previewRef.current;
    if (!cv || !ready) return;
    const full = render();
    const s = Math.min(1, 480 / full.width, 260 / full.height);
    cv.width = Math.max(1, full.width * s);
    cv.height = Math.max(1, full.height * s);
    ctx2d(cv).drawImage(full, 0, 0, cv.width, cv.height);
  });

  const move = (i: number, d: number) => {
    const j = i + d;
    if (j < 0 || j >= order.length) return;
    const next = [...order];
    [next[i], next[j]] = [next[j], next[i]];
    setOrder(next);
  };

  const save = async () => {
    setBusy(true);
    try {
      const out = await saveCanvas(order[0], render(), transparent && format === 'jpeg' ? 'png' : format, 92, ' stitched');
      await recordOutputs([out], `Stitched ${order.length} images`);
      onClose();
    } catch (e) {
      addToast(`Couldn't stitch: ${String(e)}`, 'error');
    } finally { setBusy(false); }
  };

  return (
    <Modal title={`Stitch ${paths.length} images`} onClose={onClose} wide>
      <ModeTabs modes={[['row', 'Side by side'], ['column', 'Stacked'], ['grid', 'Grid']] as const} value={layout} onChange={setLayout} />
      <div className="stitch-layout">
        <ol className="stitch-order" aria-label="Order">
          {order.map((p, i) => (
            <li key={p}>
              <span className="stitch-name" title={p}>{basename(p)}</span>
              <button className="btn btn-ghost btn-sm" aria-label={`Move ${basename(p)} up`} disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
              <button className="btn btn-ghost btn-sm" aria-label={`Move ${basename(p)} down`} disabled={i === order.length - 1} onClick={() => move(i, 1)}>↓</button>
            </li>
          ))}
        </ol>
        <div className="stitch-preview-wrap">
          {ready ? <canvas ref={previewRef} className="stitch-preview" aria-label="Preview" /> : <div className="modal-text">Loading…</div>}
        </div>
      </div>
      <div className="tool-fields">
        <label className="tool-check"><input type="checkbox" checked={match} onChange={e => setMatch(e.target.checked)} /> Match sizes</label>
        <Field label="Gap" hint="px">
          <input className="modal-input tool-num" type="number" min={0} max={500} value={gap} onChange={e => setGap(Math.max(0, Number(e.target.value) || 0))} />
        </Field>
        <Field label="Background"><input type="color" value={bg} disabled={transparent} onChange={e => setBg(e.target.value)} /></Field>
        <label className="tool-check"><input type="checkbox" checked={transparent} onChange={e => setTransparent(e.target.checked)} /> Transparent</label>
        <Field label="Format">
          <select className="profile-terminal" value={format} onChange={e => setFormat(e.target.value as SaveFormat)}>
            {SAVE_FORMATS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </Field>
      </div>
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !ready} onClick={() => void save()}>{busy ? 'Saving…' : 'Save'}</button>
      </div>
    </Modal>
  );
}

// ── QR codes ────────────────────────────────────────────────

export function QrNewModal({ dir, onClose }: { dir: string; onClose: () => void }) {
  const toolRun = useAppStore(s => s.toolRun);
  const [text, setText] = useState('');
  const [name, setName] = useState('QR code');
  const [preview, setPreview] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!text.trim()) { setPreview(null); setErr(null); return; }
    const t = setTimeout(() => {
      invoke<string>('qr_preview', { text })
        .then(u => { setPreview(u); setErr(null); })
        .catch(e => { setPreview(null); setErr(String(e)); });
    }, 150);
    return () => clearTimeout(t);
  }, [text]);

  const create = async () => {
    setBusy(true);
    const out = await toolRun('qr_generate', { text, dir, name }, 'Created QR code', { done: o => `Created "${basename(o[0])}"` });
    setBusy(false);
    if (out) onClose();
  };

  return (
    <Modal title="New QR code" onClose={onClose}>
      <Field label="Text or link">
        <textarea className="modal-input qr-text" autoFocus rows={3} value={text} onChange={e => setText(e.target.value)}
          placeholder="https://…" spellCheck={false} />
      </Field>
      <div className="qr-preview">
        {preview ? <img src={preview} alt="QR code preview" /> : <span className="tool-hint">{err ?? 'The code appears here as you type.'}</span>}
      </div>
      <Field label="File name">
        <input className="modal-input" value={name} onChange={e => setName(e.target.value)} />
      </Field>
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !preview} onClick={() => void create()}>Create</button>
      </div>
    </Modal>
  );
}

export function QrReadModal({ path, codes, onClose }: { path: string; codes: string[]; onClose: () => void }) {
  const addToast = useAppStore(s => s.addToast);
  const isUrl = (s: string) => /^https?:\/\/\S+$/i.test(s.trim());
  return (
    <Modal title={`Codes in "${basename(path)}"`} onClose={onClose}>
      <ul className="qr-results">
        {codes.map((c, i) => (
          <li key={i}>
            <code className="qr-payload">{c}</code>
            <div className="qr-actions">
              <button className="btn btn-ghost btn-sm" onClick={() => { void navigator.clipboard.writeText(c); addToast('Copied', 'success'); }}>Copy</button>
              {isUrl(c) && (
                <button className="btn btn-ghost btn-sm" onClick={() => void invoke('open_external', { url: c.trim() })
                  .catch(e => addToast(String(e), 'error'))}>Open</button>
              )}
            </div>
          </li>
        ))}
      </ul>
      <div className="modal-actions"><button className="btn btn-primary" onClick={onClose}>Done</button></div>
    </Modal>
  );
}
