import { useEffect, useMemo, useRef, useState } from 'react';
import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../../store';
import { formatSize } from '../../utils';
import { Buttons, Field, Modal, ModeTabs, OutName, PasswordInput, Stepper, basename, dirname, extOf } from './Modal';
import {
  FONT_STACK, LOSSY, SAVE_FORMATS, canvasFrom, ctx2d, defaultFormatFor, loadBitmap, loadBitmapFromFile,
  newCanvas, saveCanvas, type SaveFormat,
} from './imageCanvas';

const CONVERT_FORMATS: [string, string, string][] = [
  ['jpeg', 'JPEG', 'Photos. Small, works everywhere.'],
  ['png', 'PNG', 'Screenshots, graphics, transparency.'],
  ['heic', 'HEIC', 'Apple photos. Half the size of JPEG.'],
  ['webp', 'WebP', 'Websites. Smaller than JPEG and PNG.'],
  ['avif', 'AVIF', 'Websites. Smallest, newer browsers.'],
  ['tiff', 'TIFF', 'Print and archiving. Large.'],
  ['bmp', 'BMP', 'Old Windows apps.'],
  ['gif', 'GIF', 'Simple graphics, 256 colors.'],
];

type Mode = 'convert' | 'resize' | 'rotate' | 'compress' | 'border' | 'watermark' | 'icon' | 'strip';

const ic = (d: string) => <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d={d} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>;
const TOOLS: [Mode, string, React.ReactNode][] = [
  ['convert', 'Convert', ic('M2.5 5.5h9l-2.5-2.5M13.5 10.5h-9l2.5 2.5')],
  ['resize', 'Resize', ic('M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9')],
  ['rotate', 'Rotate & Flip', ic('M3.5 6.5A5 5 0 1 1 4 11M2.5 2.8v4h4')],
  ['compress', 'Shrink File Size', ic('M8 2v5M5.5 4.5 8 7l2.5-2.5M8 14V9M5.5 11.5 8 9l2.5 2.5M2.5 8h11')],
  ['border', 'Border & Square', ic('M2.5 2.5h11v11h-11zM5 5h6v6H5z')],
  ['watermark', 'Watermark', ic('M8 2.5c2.5 3 4 5 4 7a4 4 0 0 1-8 0c0-2 1.5-4 4-7z')],
  ['icon', 'Make Icon', ic('M3 3h10v10H3zM6 6h4v4H6z')],
  ['strip', 'Remove Metadata', ic('M8 1.8a4.2 4.2 0 0 1 4.2 4.2c0 3.2-4.2 8.2-4.2 8.2S3.8 9.2 3.8 6A4.2 4.2 0 0 1 8 1.8zM2.5 13.5l11-11')],
];

const SIZE_PRESETS: [string, number][] = [['4K', 3840], ['Full HD', 1920], ['Web', 1280], ['Instagram', 1080], ['Email', 800], ['Thumbnail', 400]];
const KB_PRESETS = [100, 250, 500, 1024, 2048];
const fmtKb = (k: number) => (k >= 1024 ? `${+(k / 1024).toFixed(1)} MB` : `${k} KB`);
const stemOf = (p: string) => basename(p).replace(/\.[^.]+$/, '');

/** Selected images as a strip of thumbnails. */
function ImageStrip({ paths, transform }: { paths: string[]; transform?: string }) {
  const shown = paths.slice(0, 8);
  return (
    <div className="it-strip" aria-label={`${paths.length} image${paths.length === 1 ? '' : 's'}`}>
      {shown.map(p => (
        <div key={p} className="it-thumb" title={basename(p)}>
          <img src={convertFileSrc(p)} alt="" draggable={false} style={transform ? { transform } : undefined}
            onError={e => { (e.currentTarget as HTMLImageElement).style.visibility = 'hidden'; }} />
        </div>
      ))}
      {paths.length > shown.length && <div className="it-thumb it-more">+{paths.length - shown.length}</div>}
      {paths.length === 1 && <span className="it-strip-name">{basename(paths[0])}</span>}
    </div>
  );
}

/** Batch image tools for the selection. Every action writes new files. */
export function ImageToolsModal({ paths, onClose, initial }: { paths: string[]; onClose: () => void; initial?: Mode }) {
  const { imageConvert, imageCompress, imageStrip, toolRunEach, toolRun, recordOutputs, addToast } = useAppStore();
  const entries = useAppStore(s => s.entries);
  const [mode, setMode] = useState<Mode>(initial ?? 'convert');
  const [busy, setBusy] = useState(false);
  const n = paths.length;
  const many = n > 1;
  const bytes = paths.map(p => entries.find(e => e.path === p)?.size ?? 0);
  const totalBytes = bytes.reduce((a, b) => a + b, 0);
  const firstExt = extOf(paths[0]);

  // Convert
  const [format, setFormat] = useState(firstExt === 'jpg' || firstExt === 'jpeg' ? 'png' : 'jpeg');
  const [quality, setQuality] = useState(80);
  const [shrink, setShrink] = useState(false);
  const [maxDim, setMaxDim] = useState(2048);
  // Shrink file size
  const [targetKb, setTargetKb] = useState(500);
  // Resize
  const [resizeBy, setResizeBy] = useState<'px' | 'pct'>('px');
  const [first, setFirst] = useState<[number, number] | null>(null);
  const [w, setW] = useState('');
  const [h, setH] = useState('');
  const [lock, setLock] = useState(true);
  const [pct, setPct] = useState(50);
  // Rotate
  const [turn, setTurn] = useState<'left' | 'right' | '180' | 'flipH' | 'flipV'>('right');
  // Border
  const [square, setSquare] = useState(false);
  const [border, setBorder] = useState(20);
  const [padColor, setPadColor] = useState('#ffffff');
  // Icon
  const [iconKind, setIconKind] = useState<'icns' | 'ico' | 'favicon'>('icns');
  // Watermark (panel owns its options; we hold its Apply)
  const wmApply = useRef<(() => Promise<void>) | null>(null);
  const [wmReady, setWmReady] = useState(true);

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
  const presetWidth = (long: number) => {
    if (!first) return;
    // Presets set the long edge.
    const landscape = first[0] >= first[1];
    const k = long / Math.max(first[0], first[1]);
    setLock(true);
    setW(String(Math.round(landscape ? long : first[0] * k)));
    setH(String(Math.round(landscape ? first[1] * k : long)));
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
        if (lock && many) {
          const [iw, ih] = await invoke<[number, number]>('image_size', { path: p });
          ph = Math.max(1, Math.round((tw * ih) / iw));
        }
        outs.push(await invoke<string>('image_transform', { path: p, op: { op: 'resize', width: tw, height: ph } }));
      } catch (e) { errs.push(`${basename(p)}: ${String(e)}`); }
    }
    if (outs.length) await recordOutputs(outs, `Resized ${outs.length} image${outs.length !== 1 ? 's' : ''}`);
    if (errs.length) addToast(errs.join('; '), 'error');
  });

  const fmtExt = format === 'jpeg' ? 'jpg' : format;
  const tw = Math.round(Number(w)), th = Math.round(Number(h));
  const imgs = (k: number) => `${k} image${k === 1 ? '' : 's'}`;
  const tooBig = bytes.filter(b => b > targetKb * 1024).length;
  const TURN: Record<typeof turn, [string, string, Record<string, unknown>, string]> = {
    left: ['Rotate left', 'rotate(-90deg)', { op: 'rotate', degrees: -90 }, 'rotated'],
    right: ['Rotate right', 'rotate(90deg)', { op: 'rotate', degrees: 90 }, 'rotated'],
    '180': ['Rotate 180°', 'rotate(180deg)', { op: 'rotate', degrees: 180 }, 'rotated'],
    flipH: ['Flip sideways', 'scaleX(-1)', { op: 'flip', vertical: false }, 'flipped'],
    flipV: ['Flip vertically', 'scaleY(-1)', { op: 'flip', vertical: true }, 'flipped'],
  };

  // Footer label, note, action and validity per tool.
  let label = 'Apply', note: React.ReactNode = null, disabled = false;
  let action: () => void = () => {};
  const ex = (suffix: string, ext = firstExt) => <OutName dir={dirname(paths[0])} name={`${stemOf(paths[0])}${suffix}.${ext}`} />;
  switch (mode) {
    case 'convert':
      label = many ? `Convert ${imgs(n)}` : `Convert to ${CONVERT_FORMATS.find(f => f[0] === format)?.[1]}`;
      note = <>Saves {many ? 'copies' : 'a copy'} next to the original{many ? 's' : ''}, like {ex('', fmtExt)}</>;
      action = () => void wrap(() => imageConvert(paths, format, quality, shrink ? maxDim : undefined));
      break;
    case 'resize':
      label = many ? `Resize ${imgs(n)}` : 'Resize';
      note = <>Saves {many ? 'copies' : 'a copy'} like {ex(' resized')}</>;
      disabled = resizeBy === 'px' && !(tw > 0 && th > 0);
      action = () => void runResize();
      break;
    case 'rotate':
      label = many ? `${TURN[turn][0]} ${imgs(n)}` : TURN[turn][0];
      note = <>Saves {many ? 'copies' : 'a copy'} like {ex(` ${TURN[turn][3]}`)}</>;
      action = () => void transform(TURN[turn][2], TURN[turn][3] === 'rotated' ? 'Rotated' : 'Flipped');
      break;
    case 'compress':
      label = many ? `Shrink ${imgs(n)}` : 'Shrink';
      note = <>Saves JPEG copies like {ex(' optimized', 'jpg')}</>;
      action = () => void wrap(() => imageCompress(paths, targetKb));
      break;
    case 'border':
      label = square && border <= 0 ? 'Make Square' : 'Add Border';
      note = <>Saves {many ? 'copies' : 'a copy'} like {ex(' padded')}</>;
      disabled = !square && border <= 0;
      action = () => void transform({ op: 'pad', square, border, color: padColor }, 'Added border to');
      break;
    case 'watermark':
      label = many ? `Watermark ${imgs(n)}` : 'Add Watermark';
      note = <>Saves {many ? 'copies' : 'a copy'} like {ex(' watermarked', defaultFormatFor(firstExt) === 'jpeg' ? 'jpg' : defaultFormatFor(firstExt))}</>;
      disabled = !wmReady;
      action = () => { if (wmApply.current) void wrap(wmApply.current); };
      break;
    case 'icon':
      label = 'Make Icon';
      disabled = many;
      note = many ? 'Select just one image to make an icon from.' : iconKind === 'favicon' ? 'Saves a folder of favicon files next to the image' : <>Saves {ex('', iconKind)}</>;
      action = () => void wrap(() => toolRun('image_make_icon', { path: paths[0], kind: iconKind },
        iconKind === 'icns' ? 'Made macOS icon' : iconKind === 'ico' ? 'Made Windows icon' : 'Made favicon set', iconKind === 'favicon' ? { dirs: true } : undefined));
      break;
    case 'strip':
      label = many ? `Clean ${imgs(n)}` : 'Remove Metadata';
      note = <>Saves {many ? 'copies' : 'a copy'} like {ex(' clean')}</>;
      action = () => void wrap(() => imageStrip(paths));
      break;
  }

  return (
    <Modal
      title="Image Tools"
      subtitle={`${many ? `${n} images` : basename(paths[0])}${first && !many ? ` · ${first[0]} × ${first[1]}` : ''}${totalBytes ? ` · ${formatSize(totalBytes, false)}` : ''}`}
      onClose={onClose}
      size="lg"
      className="img-tools"
      note={note}
      footer={<Buttons onClose={onClose} busy={busy} disabled={disabled} label={label} onRun={action} />}
    >
      <div className="it-layout">
        <nav className="it-nav" role="tablist" aria-orientation="vertical" aria-label="Image tools">
          {TOOLS.map(([k, l, icon]) => (
            <button key={k} role="tab" aria-selected={mode === k} className={`it-nav-item${mode === k ? ' on' : ''}`} onClick={() => setMode(k)}>
              {icon}<span>{l}</span>
            </button>
          ))}
        </nav>
        <div className="it-main" role="tabpanel">
          {mode !== 'watermark' && <ImageStrip paths={paths} transform={mode === 'rotate' ? TURN[turn][1] : undefined} />}

          {mode === 'convert' && (
            <>
              <div className="it-formats" role="radiogroup" aria-label="Format">
                {CONVERT_FORMATS.map(([k, l, why]) => (
                  <button key={k} role="radio" aria-checked={format === k} className={`opt-card it-format${format === k ? ' on' : ''}`} onClick={() => setFormat(k)} title={why}>
                    <b>{l}</b><span>{why}</span>
                  </button>
                ))}
              </div>
              <div className="st-row">
                {LOSSY.has(format) && (
                  <label className="tool-check">Quality
                    <input type="range" min={10} max={100} value={quality} onChange={e => setQuality(Number(e.target.value))} /> {quality}
                  </label>
                )}
                <label className="tool-check"><input type="checkbox" checked={shrink} onChange={e => setShrink(e.target.checked)} /> Also make it no bigger than</label>
                <span className={shrink ? '' : 'it-dim'}><Stepper value={maxDim} onChange={setMaxDim} min={16} max={20000} label="Longest side in pixels" /> px</span>
              </div>
            </>
          )}

          {mode === 'resize' && (
            <>
              <ModeTabs modes={[['px', 'Exact size'], ['pct', 'Percentage']] as const} value={resizeBy} onChange={setResizeBy} />
              {resizeBy === 'px' ? (
                <>
                  <div className="st-row">
                    <Field label="Width"><input className="modal-input tool-num" type="number" min={1} value={w} onChange={e => onW(e.target.value)} /></Field>
                    <button className={`it-lock${lock ? ' on' : ''}`} onClick={() => setLock(!lock)} aria-pressed={lock}
                      title={lock ? 'Proportions locked — click to unlock' : 'Proportions unlocked — click to lock'}>
                      {lock ? ic('M5 7V5a3 3 0 0 1 6 0v2M4 7h8v6.5H4z') : ic('M5 7V5a3 3 0 0 1 5.6-1.5M4 7h8v6.5H4z')}
                    </button>
                    <Field label="Height"><input className="modal-input tool-num" type="number" min={1} value={h} onChange={e => onH(e.target.value)} /></Field>
                    <span className="tool-hint">pixels</span>
                  </div>
                  <div className="chip-row" style={{ margin: 0 }}>
                    {SIZE_PRESETS.map(([l, px]) => (
                      <button key={l} className="chip" onClick={() => presetWidth(px)} disabled={!first}>{l} · {px}</button>
                    ))}
                  </div>
                  {many && lock && <div className="tool-hint">Each image keeps its own shape at this width.</div>}
                </>
              ) : (
                <>
                  <div className="st-row">
                    <input type="range" className="it-range" min={5} max={200} step={5} value={pct} onChange={e => setPct(Number(e.target.value))} aria-label="Scale" />
                    <b className="it-big">{pct}%</b>
                  </div>
                  <div className="chip-row" style={{ margin: 0 }}>
                    {[25, 50, 75, 150, 200].map(p => <button key={p} className={`chip${pct === p ? ' active' : ''}`} onClick={() => setPct(p)}>{p}%</button>)}
                  </div>
                </>
              )}
              {first && (
                <div className="it-result">
                  {first[0]} × {first[1]} <span>→</span> {resizeBy === 'pct'
                    ? `${Math.round((first[0] * pct) / 100)} × ${Math.round((first[1] * pct) / 100)}`
                    : tw > 0 && th > 0 ? `${tw} × ${th}` : '…'}{many ? ' (first image)' : ''}
                </div>
              )}
            </>
          )}

          {mode === 'rotate' && (
            <div className="it-turns" role="radiogroup" aria-label="Rotate or flip">
              {(['left', 'right', '180', 'flipH', 'flipV'] as const).map(k => (
                <button key={k} role="radio" aria-checked={turn === k} className={`opt-card it-turn${turn === k ? ' on' : ''}`} onClick={() => setTurn(k)}>
                  <span className="it-turn-glyph" style={{ transform: TURN[k][1] }}>F</span>
                  <b>{TURN[k][0]}</b>
                </button>
              ))}
            </div>
          )}

          {mode === 'compress' && (
            <>
              <div className="tool-field-label tool-hint">Make each image smaller than</div>
              <div className="chip-row" role="radiogroup" style={{ margin: 0 }}>
                {KB_PRESETS.map(k => (
                  <button key={k} role="radio" aria-checked={targetKb === k} className={`chip${targetKb === k ? ' active' : ''}`} onClick={() => setTargetKb(k)}>{fmtKb(k)}</button>
                ))}
                <label className="tool-check">or <input className="modal-input tool-num" type="number" min={16} value={targetKb}
                  onChange={e => setTargetKb(Math.max(16, Number(e.target.value) || 16))} aria-label="Target size in KB" /> KB</label>
              </div>
              {totalBytes > 0 && (
                <div className="it-result">
                  {many ? `${tooBig} of ${n} are bigger than ${fmtKb(targetKb)}` : `${formatSize(bytes[0], false)} → under ${fmtKb(targetKb)}`}
                  {tooBig === 0 && <span className="tool-hint"> — already small enough; they'll still be re-saved as JPEG</span>}
                </div>
              )}
              <div className="tool-hint">Lowers JPEG quality, then the dimensions, until the file fits. Good for upload forms with a size limit.</div>
            </>
          )}

          {mode === 'border' && (
            <>
              <div className="st-row">
                <label className="tool-check"><input type="checkbox" checked={square} onChange={e => setSquare(e.target.checked)} /> Pad to a square (for profile pictures, Instagram)</label>
              </div>
              <div className="st-row">
                <Field label="Border"><Stepper value={border} onChange={setBorder} min={0} max={2000} label="Border in pixels" /></Field>
                <span className="tool-hint">px</span>
                <Field label="Color"><input type="color" value={padColor} onChange={e => setPadColor(e.target.value)} /></Field>
                <div className="swatches">
                  {['#ffffff', '#000000', '#f2f2f2'].map(c => <button key={c} className={`swatch${padColor === c ? ' active' : ''}`} style={{ background: c }} onClick={() => setPadColor(c)} aria-label={c} />)}
                </div>
              </div>
              {first && (
                <div className="it-pad-preview" style={{ background: padColor, padding: `${Math.max(2, (border / Math.max(first[0], first[1])) * 140)}px`, aspectRatio: square ? '1' : undefined }}>
                  <img src={convertFileSrc(paths[0])} alt="" />
                </div>
              )}
            </>
          )}

          {mode === 'watermark' && <WatermarkPanel paths={paths} applyRef={wmApply} onReady={setWmReady} />}

          {mode === 'icon' && (
            <div className="opt-cards" role="radiogroup" aria-label="Icon type">
              {([['icns', 'macOS app icon', '.icns with every size from 16 to 1024 px'], ['ico', 'Windows icon', '.ico with 16–256 px sizes'], ['favicon', 'Website favicons', 'favicon.ico, Apple touch icon and PNGs']] as const).map(([k, l, why]) => (
                <button key={k} role="radio" aria-checked={iconKind === k} className={`opt-card${iconKind === k ? ' on' : ''}`} onClick={() => setIconKind(k)} disabled={many}>
                  <b>{l}</b><span>{why}</span>
                </button>
              ))}
              <div className="tool-hint" style={{ gridColumn: '1 / -1' }}>Non-square pictures are centered on a transparent square.</div>
            </div>
          )}

          {mode === 'strip' && (
            <div className="modal-text">
              Removes the hidden details cameras and phones add — <b>GPS location</b>, camera model, date taken, and editing history — so you can share a photo without giving away where it was taken. The picture itself is unchanged.
            </div>
          )}
        </div>
      </div>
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

function WatermarkPanel({ paths, applyRef, onReady }: {
  paths: string[];
  applyRef: React.MutableRefObject<(() => Promise<void>) | null>;
  onReady: (ok: boolean) => void;
}) {
  const { recordOutputs, addToast } = useAppStore();
  const [text, setText] = useState('© ');
  const [logo, setLogo] = useState<ImageBitmap | null>(null);
  const [logoName, setLogoName] = useState('');
  const [pos, setPos] = useState<Pos>('br');
  const [size, setSize] = useState(25);
  const [opacity, setOpacity] = useState(60);
  const [color, setColor] = useState('#ffffff');
  const [preview, setPreview] = useState<ImageBitmap | null>(null);
  const previewRef = useRef<HTMLCanvasElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => { loadBitmap(paths[0]).then(setPreview).catch(() => {}); }, [paths]);

  const opts: WmOpts = useMemo(() => ({ text, logo, pos, size, opacity, color }), [text, logo, pos, size, opacity, color]);
  const ready = !!logo || !!text.trim();
  useEffect(() => { onReady(ready); }, [ready, onReady]);

  useEffect(() => {
    const cv = previewRef.current;
    if (!cv || !preview) return;
    // Preview a downscaled copy — the full-size render happens on Apply.
    const s = Math.min(1, 380 / preview.width, 260 / preview.height);
    const small = newCanvas(preview.width * s, preview.height * s);
    ctx2d(small).drawImage(preview, 0, 0, small.width, small.height);
    createImageBitmap(small).then(bm => {
      const out = drawWatermark(bm, opts);
      cv.width = out.width; cv.height = out.height;
      ctx2d(cv).drawImage(out, 0, 0);
    });
  }, [preview, opts]);

  applyRef.current = async () => {
    if (!ready) { addToast('Type watermark text or choose a logo', 'error'); return; }
    const outs: string[] = [];
    const errs: string[] = [];
    for (const p of paths) {
      try {
        const bm = await loadBitmap(p);
        const c = drawWatermark(bm, opts);
        outs.push(await saveCanvas(p, c, defaultFormatFor(extOf(p)), 92, ' watermarked'));
      } catch (e) { errs.push(`${basename(p)}: ${String(e)}`); }
    }
    if (outs.length) await recordOutputs(outs, `Watermarked ${outs.length} image${outs.length !== 1 ? 's' : ''}`);
    if (errs.length) addToast(errs.join('; '), 'error');
  };

  return (
    <div className="wm-layout">
      <div className="wm-controls">
        <ModeTabs modes={[['text', 'Text'], ['logo', 'Logo image']] as const} value={logo ? 'logo' : 'text'}
          onChange={m => { if (m === 'logo') fileRef.current?.click(); else { setLogo(null); setLogoName(''); } }} />
        {logo ? (
          <div className="st-row">
            <span className="tool-hint" title={logoName}>{logoName}</span>
            <button className="btn btn-ghost btn-sm" onClick={() => fileRef.current?.click()}>Change…</button>
          </div>
        ) : (
          <div className="st-row">
            <input className="modal-input" style={{ flex: 1 }} value={text} onChange={e => setText(e.target.value)} placeholder="© Your Name" aria-label="Watermark text" autoFocus />
            <input type="color" value={color} onChange={e => setColor(e.target.value)} aria-label="Text color" />
          </div>
        )}
        <input ref={fileRef} type="file" accept="image/*" hidden onChange={async e => {
          const f = e.target.files?.[0];
          if (!f) return;
          try { setLogo(await loadBitmapFromFile(f)); setLogoName(f.name); } catch { addToast('That file is not an image', 'error'); }
        }} />
        <div className="st-row" style={{ alignItems: 'flex-start' }}>
          <Field label="Where" stack>
            <div className="wm-pos" role="radiogroup" aria-label="Position">
              {POSITIONS.filter(([k]) => k !== 'tile').map(([k, l]) => (
                <button key={k} role="radio" aria-checked={pos === k} aria-label={l} title={l} className={pos === k ? 'on' : ''} onClick={() => setPos(k)} />
              ))}
            </div>
          </Field>
          <label className="tool-check" style={{ marginTop: 22 }}><input type="checkbox" checked={pos === 'tile'} onChange={e => setPos(e.target.checked ? 'tile' : 'br')} /> Repeat across the picture</label>
        </div>
        <label className="tool-check">Size <input type="range" min={5} max={80} value={size} onChange={e => setSize(Number(e.target.value))} /> {size}%</label>
        <label className="tool-check">Opacity <input type="range" min={10} max={100} value={opacity} onChange={e => setOpacity(Number(e.target.value))} /> {opacity}%</label>
      </div>
      <div className="wm-preview-wrap">
        <canvas ref={previewRef} className="wm-preview" aria-label="Preview of the first image" />
        {paths.length > 1 && <span className="tool-hint">Preview of the first of {paths.length} images</span>}
      </div>
    </div>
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
    <Modal title="Stitch Images" subtitle={`${paths.length} images · reorder them with the arrows`} onClose={onClose} size="lg"
      note={<>Saves <OutName dir={dirname(order[0])} name={`${stemOf(order[0])} stitched.${transparent && format === 'jpeg' ? 'png' : format === 'jpeg' ? 'jpg' : format}`} /> next to the first image</>}
      footer={<Buttons onClose={onClose} busy={busy} busyLabel="Saving…" disabled={!ready} label="Save Stitched Image" onRun={() => void save()} />}>
      <ModeTabs modes={[['row', 'Side by side'], ['column', 'Stacked'], ['grid', 'Grid']] as const} value={layout} onChange={setLayout} />
      <div className="stitch-layout">
        <ol className="stitch-order" aria-label="Order">
          {order.map((p, i) => (
            <li key={p}>
              <span className="it-thumb stitch-thumb"><img src={convertFileSrc(p)} alt="" /></span>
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
      <div className="st-row">
        <label className="tool-check"><input type="checkbox" checked={match} onChange={e => setMatch(e.target.checked)} /> Make them the same size</label>
        <Field label="Gap"><Stepper value={gap} onChange={setGap} min={0} max={500} step={10} label="Gap in pixels" /> <span className="tool-hint">px</span></Field>
        <Field label="Background"><input type="color" value={bg} disabled={transparent} onChange={e => setBg(e.target.value)} /></Field>
        <label className="tool-check"><input type="checkbox" checked={transparent} onChange={e => setTransparent(e.target.checked)} /> Transparent</label>
        <Field label="Save as">
          <select className="profile-terminal" value={format} onChange={e => setFormat(e.target.value as SaveFormat)}>
            {SAVE_FORMATS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </Field>
      </div>
    </Modal>
  );
}

// ── QR codes ────────────────────────────────────────────────

export function QrNewModal({ dir, onClose }: { dir: string; onClose: () => void }) {
  const toolRun = useAppStore(s => s.toolRun);
  const [kind, setKind] = useState<'text' | 'wifi'>('text');
  const [text, setText] = useState('');
  const [ssid, setSsid] = useState('');
  const [wpw, setWpw] = useState('');
  const [name, setName] = useState('QR code');
  const [preview, setPreview] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Wi-Fi codes join the network when scanned with a phone camera.
  const esc = (v: string) => v.replace(/([\\;,:"])/g, '\\$1');
  const payload = kind === 'wifi'
    ? (ssid.trim() ? `WIFI:T:${wpw ? 'WPA' : 'nopass'};S:${esc(ssid)};${wpw ? `P:${esc(wpw)};` : ''};` : '')
    : text;

  useEffect(() => {
    if (!payload.trim()) { setPreview(null); setErr(null); return; }
    const t = setTimeout(() => {
      invoke<string>('qr_preview', { text: payload })
        .then(u => { setPreview(u); setErr(null); })
        .catch(e => { setPreview(null); setErr(String(e)); });
    }, 150);
    return () => clearTimeout(t);
  }, [payload]);

  useEffect(() => { if (kind === 'wifi' && ssid.trim() && (name === 'QR code' || name.startsWith('Wi-Fi '))) setName(`Wi-Fi ${ssid.trim()}`); }, [kind, ssid, name]);

  const create = async () => {
    setBusy(true);
    const out = await toolRun('qr_generate', { text: payload, dir, name }, 'Created QR code', { done: o => `Created "${basename(o[0])}"` });
    setBusy(false);
    if (out) onClose();
  };

  return (
    <Modal title="New QR Code" subtitle={`in ${basename(dir) || dir}`} onClose={onClose} size="md"
      note={<>Saves <OutName dir={dir} name={`${(name.trim() || 'QR code').replace(/\.png$/, '').replace(/\//g, '-')}.png`} /> in this folder</>}
      footer={<Buttons onClose={onClose} busy={busy} disabled={!preview || !name.trim()} label="Create QR Code" onRun={() => void create()} />}>
      <ModeTabs modes={[['text', 'Link or text'], ['wifi', 'Wi-Fi network']] as const} value={kind} onChange={setKind} />
      <div className="qr-layout">
        <div className="st-controls">
          {kind === 'text' ? (
            <Field label="Link or text" stack>
              <textarea className="modal-input qr-text" autoFocus rows={4} value={text} onChange={e => setText(e.target.value)}
                placeholder="https://…" spellCheck={false} />
            </Field>
          ) : (
            <>
              <Field label="Network name" stack><input className="modal-input" autoFocus value={ssid} onChange={e => setSsid(e.target.value)} spellCheck={false} /></Field>
              <Field label="Password" hint="Leave empty for an open network." stack><PasswordInput value={wpw} onChange={setWpw} label="Wi-Fi password" /></Field>
            </>
          )}
          <Field label="File name" stack><input className="modal-input" value={name} onChange={e => setName(e.target.value)} /></Field>
        </div>
        <div className="qr-preview">
          {preview ? <img src={preview} alt="QR code preview" /> : <span className="tool-hint">{err ?? (kind === 'wifi' ? 'Type the network name to see the code.' : 'The code appears here as you type.')}</span>}
        </div>
      </div>
    </Modal>
  );
}

export function QrReadModal({ path, codes, onClose }: { path: string; codes: string[]; onClose: () => void }) {
  const addToast = useAppStore(s => s.addToast);
  const isUrl = (s: string) => /^https?:\/\/\S+$/i.test(s.trim());
  return (
    <Modal title={codes.length === 1 ? 'Code Found' : `${codes.length} Codes Found`} subtitle={basename(path)} onClose={onClose} size="md"
      footer={<button className="btn btn-primary" onClick={onClose}>Done</button>}>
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
    </Modal>
  );
}
