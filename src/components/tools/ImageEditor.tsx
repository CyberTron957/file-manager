import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAppStore } from '../../store';
import { basename, extOf, useWindowClose } from './Modal';
import {
  ASPECTS, LOSSY, SAVE_FORMATS, applyOp, clampRect, ctx2d, defaultFormatFor, dragCrop, fitAspect,
  hex, isGeometry, loadBitmap, paintMarkup, palette, rectOf, renderOps, saveCanvas,
  type CropHandle, type EditOp, type Pt, type Rect, type SaveFormat,
} from './imageCanvas';

type Tool = 'crop' | 'pen' | 'arrow' | 'box' | 'highlight' | 'text' | 'pixelate' | 'blur' | 'pick';

const TOOL_INFO: [Tool, string, string][] = [
  ['crop', 'Crop (C)', 'M17 15h2V7a2 2 0 00-2-2H9v2h8v8zM7 17V1H5v4H1v2h4v10a2 2 0 002 2h10v4h2v-4h4v-2H7z'],
  ['pen', 'Pen (P)', 'M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 000-1.41l-2.34-2.34a1 1 0 00-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z'],
  ['arrow', 'Arrow (A)', 'M5 17.59L15.59 7H9V5h10v10h-2V8.41L6.41 19 5 17.59z'],
  ['box', 'Rectangle (R)', 'M3 5v14h18V5H3zm16 12H5V7h14v10z'],
  ['highlight', 'Highlighter (H)', 'M6 14l3 3v5h6v-5l3-3V9H6v5zm5-12h2v3h-2V2zM3.5 5.88l1.41-1.41 2.12 2.12L5.62 8 3.5 5.88zm13.46.71l2.12-2.12 1.41 1.41L18.38 8l-1.42-1.41z'],
  ['text', 'Text (T)', 'M5 4v3h5.5v12h3V7H19V4H5z'],
  ['pixelate', 'Pixelate (X)', 'M3 3h4v4H3V3zm6 0h4v4H9V3zm6 0h4v4h-4V3zM3 9h4v4H3V9zm12 0h4v4h-4V9zM9 15h4v4H9v-4zm-6 0h4v4H3v-4zm12 0h4v4h-4v-4zM9 9h4v4H9V9z'],
  ['blur', 'Blur (B)', 'M6 13c-.55 0-1 .45-1 1s.45 1 1 1 1-.45 1-1-.45-1-1-1zm0 4c-.55 0-1 .45-1 1s.45 1 1 1 1-.45 1-1-.45-1-1-1zm0-8c-.55 0-1 .45-1 1s.45 1 1 1 1-.45 1-1-.45-1-1-1zm4 4.5a1.5 1.5 0 100 3 1.5 1.5 0 000-3zm0-4a1.5 1.5 0 100 3 1.5 1.5 0 000-3zm0 8a1.5 1.5 0 100 3 1.5 1.5 0 000-3zm4-4a1.5 1.5 0 100 3 1.5 1.5 0 000-3zm0-4a1.5 1.5 0 100 3 1.5 1.5 0 000-3zm4 4.5c-.55 0-1 .45-1 1s.45 1 1 1 1-.45 1-1-.45-1-1-1zm0-4c-.55 0-1 .45-1 1s.45 1 1 1 1-.45 1-1-.45-1-1-1zm0 8c-.55 0-1 .45-1 1s.45 1 1 1 1-.45 1-1-.45-1-1-1zm-4 0a1.5 1.5 0 100 3 1.5 1.5 0 000-3z'],
  ['pick', 'Pick color (I)', 'M20.71 5.63l-2.34-2.34a1 1 0 00-1.41 0l-3.12 3.12-1.93-1.91-1.41 1.41 1.42 1.42L3 16.25V21h4.75l8.92-8.92 1.42 1.42 1.41-1.41-1.92-1.92 3.12-3.12a1 1 0 00.01-1.42zM6.92 19L5 17.08l8.06-8.06 1.92 1.92L6.92 19z'],
];
const KEY_TOOL: Record<string, Tool> = { c: 'crop', p: 'pen', a: 'arrow', r: 'box', h: 'highlight', t: 'text', x: 'pixelate', b: 'blur', i: 'pick' };

const ROTATE_L = 'M7.11 8.53L5.7 7.11C4.8 8.27 4.24 9.61 4.07 11h2.02c.14-.87.49-1.72 1.02-2.47zM6.09 13H4.07c.17 1.39.72 2.73 1.62 3.89l1.41-1.42c-.52-.75-.87-1.59-1.01-2.47zm1.01 5.32c1.16.9 2.51 1.45 3.9 1.61v-2.02c-.87-.15-1.71-.49-2.46-1.03L7.1 18.32zM13 4.07V1L8.45 5.55 13 10V6.09c2.84.48 5 2.94 5 5.91s-2.16 5.43-5 5.91v2.02c3.95-.49 7-3.85 7-7.93s-3.05-7.44-7-7.93z';
const FLIP_H = 'M15 21h2v-2h-2v2zm4-12h2V7h-2v2zM3 5v14c0 1.1.9 2 2 2h4v-2H5V5h4V3H5c-1.1 0-2 .9-2 2zm16-2v2h2c0-1.1-.9-2-2-2zm-8 20h2V1h-2v22zm8-6h2v-2h-2v2zM15 5h2V3h-2v2zm4 8h2v-2h-2v2zm0 8c1.1 0 2-.9 2-2h-2v2z';
const UNDO = 'M12.5 8c-2.65 0-5.05.99-6.9 2.6L2 7v9h9l-3.62-3.62c1.39-1.16 3.16-1.88 5.12-1.88 3.54 0 6.55 2.31 7.6 5.5l2.37-.78C21.08 11.03 17.15 8 12.5 8z';

const SWATCHES = ['#ff3b30', '#ff9500', '#ffcc00', '#34c759', '#007aff', '#af52de', '#ffffff', '#000000'];

function Glyph({ d, flip }: { d: string; flip?: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style={flip ? { transform: 'scaleX(-1)' } : undefined}>
      <path d={d} />
    </svg>
  );
}

/**
 * The image editor: crop (with aspect presets), rotate, flip, resize and
 * markup — pen, arrow, rectangle, highlighter, text, pixelate and blur —
 * plus an eyedropper and a dominant-color palette. Everything is an op
 * replayed over the original, so undo is exact; Save writes a new file.
 */
export function ImageEditor({ path, onClose }: { path: string; onClose: () => void }) {
  const recordOutputs = useAppStore(s => s.recordOutputs);
  const addToast = useAppStore(s => s.addToast);

  const [base, setBase] = useState<ImageBitmap | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ops, setOps] = useState<EditOp[]>([]);
  const [redo, setRedo] = useState<EditOp[]>([]);
  const rendered = useRef<HTMLCanvasElement | null>(null);
  const [version, setVersion] = useState(0);

  const [tool, setTool] = useState<Tool>('crop');
  const [color, setColor] = useState('#ff3b30');
  const [stroke, setStroke] = useState(4);
  const [textSize, setTextSize] = useState(28);
  const [aspect, setAspect] = useState<number | null | 'orig'>(null);
  const [crop, setCrop] = useState<Rect | null>(null);
  const [textAt, setTextAt] = useState<{ at: Pt; left: number; top: number } | null>(null);
  const [textValue, setTextValue] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [colors, setColors] = useState<string[] | null>(null);
  const [sizeW, setSizeW] = useState('');
  const [sizeH, setSizeH] = useState('');
  const [lock, setLock] = useState(true);
  const [format, setFormat] = useState<SaveFormat>(defaultFormatFor(extOf(path)));
  const [quality, setQuality] = useState(90);
  const [saving, setSaving] = useState(false);

  const stageRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  useWindowClose(onClose, rootRef);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [stage, setStage] = useState({ w: 600, h: 400 });
  const draft = useRef<EditOp | null>(null);
  const drag = useRef<{ handle: CropHandle; start: Rect; from: Pt } | null>(null);

  // ── Load ──
  useEffect(() => {
    let dead = false;
    loadBitmap(path)
      .then(bm => {
        if (dead) return;
        setBase(bm);
        rendered.current = renderOps(bm, []);
        setCrop({ x: 0, y: 0, w: bm.width, h: bm.height });
        setVersion(v => v + 1);
      })
      .catch(e => !dead && setError(String(e)));
    return () => { dead = true; };
  }, [path]);

  const img = rendered.current;
  const W = img?.width ?? 1;
  const H = img?.height ?? 1;

  // Size fields follow the current image.
  useEffect(() => {
    if (!img) return;
    setSizeW(String(img.width));
    setSizeH(String(img.height));
  }, [version, img]);

  // ── Stage size ──
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setStage({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setStage({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  const scale = Math.min((stage.w - 24) / W, (stage.h - 24) / H, 2);
  const dispW = Math.max(1, Math.round(W * scale));
  const dispH = Math.max(1, Math.round(H * scale));

  // ── Ops ──
  const push = useCallback((op: EditOp) => {
    if (!rendered.current) return;
    rendered.current = applyOp(rendered.current, op);
    setOps(o => [...o, op]);
    setRedo([]);
    setColors(null);
    if (isGeometry(op) && op.t !== 'pixelate' && op.t !== 'blur') {
      const c = rendered.current;
      setCrop({ x: 0, y: 0, w: c.width, h: c.height });
    }
    setVersion(v => v + 1);
  }, []);

  const replay = useCallback((next: EditOp[]) => {
    if (!base) return;
    rendered.current = renderOps(base, next);
    const c = rendered.current;
    setCrop({ x: 0, y: 0, w: c.width, h: c.height });
    setColors(null);
    setVersion(v => v + 1);
  }, [base]);

  const undo = useCallback(() => {
    if (!ops.length) return;
    const next = ops.slice(0, -1);
    setRedo(r => [...r, ops[ops.length - 1]]);
    setOps(next);
    replay(next);
  }, [ops, replay]);

  const redoOp = useCallback(() => {
    if (!redo.length || !rendered.current) return;
    const op = redo[redo.length - 1];
    rendered.current = applyOp(rendered.current, op);
    setRedo(redo.slice(0, -1));
    setOps(o => [...o, op]);
    setColors(null);
    if (op.t === 'rotate' || op.t === 'flip' || op.t === 'crop' || op.t === 'resize') {
      const c = rendered.current;
      setCrop({ x: 0, y: 0, w: c.width, h: c.height });
    }
    setVersion(v => v + 1);
  }, [redo]);

  const aspectValue = aspect === 'orig' ? W / H : aspect;

  const applyCrop = useCallback(() => {
    if (!crop || !rendered.current) return;
    const r = clampRect(crop, W, H);
    if (r.w < 2 || r.h < 2 || (r.x === 0 && r.y === 0 && r.w === W && r.h === H)) return;
    push({ t: 'crop', r });
  }, [crop, W, H, push]);

  const pickAspect = (a: number | null | 'orig') => {
    setAspect(a);
    const v = a === 'orig' ? W / H : a;
    setCrop(v ? fitAspect(W, H, v) : { x: 0, y: 0, w: W, h: H });
  };

  // ── Drawing ──
  useEffect(() => {
    const cv = canvasRef.current;
    const src = rendered.current;
    if (!cv || !src) return;
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(dispW * dpr);
    cv.height = Math.round(dispH * dpr);
    const x = ctx2d(cv);
    x.imageSmoothingQuality = 'high';
    x.drawImage(src, 0, 0, cv.width, cv.height);
    const s = scale * dpr;
    if (draft.current) {
      x.save();
      x.scale(s, s);
      paintMarkup(x, draft.current);
      x.restore();
    }
    if (tool === 'crop' && crop) {
      const r = { x: crop.x * s, y: crop.y * s, w: crop.w * s, h: crop.h * s };
      x.save();
      x.fillStyle = 'rgba(0,0,0,0.5)';
      x.beginPath();
      x.rect(0, 0, cv.width, cv.height);
      x.rect(r.x, r.y, r.w, r.h);
      x.fill('evenodd');
      x.strokeStyle = 'rgba(255,255,255,0.9)';
      x.lineWidth = 1.5 * dpr;
      x.strokeRect(r.x, r.y, r.w, r.h);
      x.strokeStyle = 'rgba(255,255,255,0.35)';
      x.lineWidth = 1 * dpr;
      for (let i = 1; i < 3; i++) {
        x.beginPath();
        x.moveTo(r.x + (r.w * i) / 3, r.y); x.lineTo(r.x + (r.w * i) / 3, r.y + r.h);
        x.moveTo(r.x, r.y + (r.h * i) / 3); x.lineTo(r.x + r.w, r.y + (r.h * i) / 3);
        x.stroke();
      }
      x.fillStyle = '#fff';
      const hs = 7 * dpr;
      for (const [hx, hy] of [[0, 0], [0.5, 0], [1, 0], [1, 0.5], [1, 1], [0.5, 1], [0, 1], [0, 0.5]]) {
        x.fillRect(r.x + r.w * hx - hs / 2, r.y + r.h * hy - hs / 2, hs, hs);
      }
      x.restore();
    }
  });

  const toImage = (e: { clientX: number; clientY: number }): Pt => {
    const rect = canvasRef.current!.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(W, ((e.clientX - rect.left) / rect.width) * W)),
      y: Math.max(0, Math.min(H, ((e.clientY - rect.top) / rect.height) * H)),
    };
  };

  const cropHandleAt = (p: Pt): CropHandle => {
    if (!crop) return 'new';
    const tol = 10 / scale;
    const near = (a: number, b: number) => Math.abs(a - b) <= tol;
    const inX = p.x >= crop.x - tol && p.x <= crop.x + crop.w + tol;
    const inY = p.y >= crop.y - tol && p.y <= crop.y + crop.h + tol;
    const n = near(p.y, crop.y) && inX, s = near(p.y, crop.y + crop.h) && inX;
    const w = near(p.x, crop.x) && inY, e = near(p.x, crop.x + crop.w) && inY;
    if (n && w) return 'nw';
    if (n && e) return 'ne';
    if (s && w) return 'sw';
    if (s && e) return 'se';
    if (n) return 'n';
    if (s) return 's';
    if (w) return 'w';
    if (e) return 'e';
    if (p.x > crop.x && p.x < crop.x + crop.w && p.y > crop.y && p.y < crop.y + crop.h) return 'move';
    return 'new';
  };

  const [cursor, setCursor] = useState('crosshair');
  const CURSORS: Record<CropHandle, string> = {
    nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize',
    n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', move: 'move', new: 'crosshair',
  };

  const commitText = useCallback(() => {
    if (textAt && textValue.trim()) {
      push({ t: 'text', at: textAt.at, text: textValue, color, size: Math.max(4, textSize / scale) });
    }
    setTextAt(null);
    setTextValue('');
  }, [textAt, textValue, color, textSize, scale, push]);

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!img || e.button !== 0) return;
    const p = toImage(e);
    if (textAt) { commitText(); return; }
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
    const width = Math.max(0.5, stroke / scale);
    switch (tool) {
      case 'crop': {
        const handle = cropHandleAt(p);
        drag.current = { handle, start: handle === 'new' ? { x: p.x, y: p.y, w: 0, h: 0 } : crop!, from: p };
        break;
      }
      case 'pen': draft.current = { t: 'pen', pts: [p], color, width }; break;
      case 'arrow': draft.current = { t: 'arrow', a: p, b: p, color, width }; break;
      case 'box': draft.current = { t: 'box', a: p, b: p, color, width }; break;
      case 'highlight': draft.current = { t: 'highlight', a: p, b: p, color: color === '#ff3b30' ? '#ffcc00' : color }; break;
      case 'pixelate': draft.current = { t: 'pixelate', a: p, b: p }; break;
      case 'blur': draft.current = { t: 'blur', a: p, b: p }; break;
      case 'text': {
        const stageRect = stageRef.current!.getBoundingClientRect();
        setTextAt({ at: p, left: e.clientX - stageRect.left, top: e.clientY - stageRect.top });
        break;
      }
      case 'pick': {
        const d = ctx2d(img).getImageData(Math.min(W - 1, Math.floor(p.x)), Math.min(H - 1, Math.floor(p.y)), 1, 1).data;
        const h = hex(d[0], d[1], d[2]);
        setPicked(h);
        setColor(h);
        void navigator.clipboard.writeText(h).catch(() => {});
        break;
      }
    }
    setVersion(v => v + 1);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!img) return;
    const p = toImage(e);
    if (tool === 'crop' && !drag.current) setCursor(CURSORS[cropHandleAt(p)]);
    if (drag.current) {
      const { handle, start, from } = drag.current;
      setCrop(dragCrop(start, handle, p.x - from.x, p.y - from.y, aspectValue, W, H));
      return;
    }
    const d = draft.current;
    if (!d) return;
    if (d.t === 'pen') {
      d.pts.push(p);
    } else if ('b' in d) {
      let b = p;
      // Shift: straight horizontal/vertical/45° arrows.
      if (e.shiftKey && d.t === 'arrow') {
        const dx = p.x - d.a.x, dy = p.y - d.a.y;
        const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
        const len = Math.hypot(dx, dy);
        b = { x: d.a.x + Math.cos(ang) * len, y: d.a.y + Math.sin(ang) * len };
      }
      (d as { b: Pt }).b = b;
    }
    setVersion(v => v + 1);
  };

  const onPointerUp = () => {
    if (drag.current) {
      drag.current = null;
      setCrop(c => (c && (c.w < 2 || c.h < 2) ? { x: 0, y: 0, w: W, h: H } : c));
      return;
    }
    const d = draft.current;
    draft.current = null;
    if (!d) return;
    const big = d.t === 'pen' || ('a' in d && 'b' in d && (() => {
      const r = rectOf(d.a, d.b);
      return Math.max(r.w, r.h) * scale > 3;
    })());
    if (big) push(d); else setVersion(v => v + 1);
  };

  // ── Resize ──
  const setW = (v: string) => {
    setSizeW(v);
    const n = Number(v);
    if (lock && n > 0) setSizeH(String(Math.max(1, Math.round((n * H) / W))));
  };
  const setH = (v: string) => {
    setSizeH(v);
    const n = Number(v);
    if (lock && n > 0) setSizeW(String(Math.max(1, Math.round((n * W) / H))));
  };
  const nw = Math.round(Number(sizeW)), nh = Math.round(Number(sizeH));
  const sizeChanged = nw > 0 && nh > 0 && (nw !== W || nh !== H);
  const applySize = () => {
    if (!sizeChanged) return;
    if (nw > 20000 || nh > 20000) { addToast('Maximum size is 20000 px', 'error'); return; }
    push({ t: 'resize', w: nw, h: nh });
  };

  // ── Save ──
  const save = useCallback(async () => {
    if (!rendered.current || saving) return;
    setSaving(true);
    try {
      const out = await saveCanvas(path, rendered.current, format, quality, ' edited');
      await recordOutputs([out], `Saved "${basename(out)}"`);
      onClose();
    } catch (e) {
      addToast(`Couldn't save: ${String(e)}`, 'error');
    } finally {
      setSaving(false);
    }
  }, [path, format, quality, saving, recordOutputs, onClose, addToast]);

  // ── Keys ──
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing = target?.closest?.('input, textarea, select');
      const inside = !!target && !!rootRef.current?.contains(target);
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (textAt) { setTextAt(null); setTextValue(''); return; }
        onClose();
        return;
      }
      // Fields inside the editor get their keys (Enter commits text); the
      // editor root stops them before they reach the file list's shortcuts.
      if (typing && inside) return;
      // Everything else belongs to the editor — Delete must never trash the
      // file underneath, ⌘Z must undo the edit, not a file operation.
      e.stopPropagation();
      if (e.metaKey && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redoOp(); else undo(); return; }
      if (e.metaKey && e.key.toLowerCase() === 's') { e.preventDefault(); void save(); return; }
      if (e.key === 'Enter' && tool === 'crop') { e.preventDefault(); applyCrop(); return; }
      if (!e.metaKey && !e.ctrlKey && !e.altKey && KEY_TOOL[e.key.toLowerCase()]) {
        setTool(KEY_TOOL[e.key.toLowerCase()]);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [textAt, tool, undo, redoOp, save, applyCrop, onClose]);

  const showPalette = () => {
    if (rendered.current) setColors(palette(rendered.current, 6));
  };

  const cropDirty = crop && img && !(Math.round(crop.x) === 0 && Math.round(crop.y) === 0 &&
    Math.round(crop.w) === W && Math.round(crop.h) === H);

  return (
    <div className="modal-backdrop img-editor-backdrop">
      <div ref={rootRef} className="modal img-editor" data-own-escape="" role="dialog" aria-modal="true" aria-label={`Edit ${basename(path)}`}
        onKeyDown={e => e.stopPropagation()}>
        <div className="img-editor-bar">
          <div className="img-editor-group" role="toolbar" aria-label="Tools">
            {TOOL_INFO.map(([t, label, d]) => (
              <button key={t} className={`img-tool${tool === t ? ' active' : ''}`} title={label} aria-label={label}
                aria-pressed={tool === t} onClick={() => { commitText(); setTool(t); }}>
                <Glyph d={d} />
              </button>
            ))}
          </div>
          <div className="img-editor-group" role="toolbar" aria-label="Transform">
            <button className="img-tool" title="Rotate left" aria-label="Rotate left" onClick={() => push({ t: 'rotate', deg: -90 })}><Glyph d={ROTATE_L} /></button>
            <button className="img-tool" title="Rotate right" aria-label="Rotate right" onClick={() => push({ t: 'rotate', deg: 90 })}><Glyph d={ROTATE_L} flip /></button>
            <button className="img-tool" title="Flip horizontal" aria-label="Flip horizontal" onClick={() => push({ t: 'flip', axis: 'h' })}><Glyph d={FLIP_H} /></button>
            <button className="img-tool" title="Flip vertical" aria-label="Flip vertical" onClick={() => push({ t: 'flip', axis: 'v' })}>
              <span style={{ display: 'inline-flex', transform: 'rotate(90deg)' }}><Glyph d={FLIP_H} /></span>
            </button>
          </div>
          <div className="img-editor-group">
            <button className="img-tool" title="Undo (⌘Z)" aria-label="Undo" disabled={!ops.length} onClick={undo}><Glyph d={UNDO} /></button>
            <button className="img-tool" title="Redo (⇧⌘Z)" aria-label="Redo" disabled={!redo.length} onClick={redoOp}><Glyph d={UNDO} flip /></button>
          </div>
          <div className="img-editor-spacer" />
          <span className="img-editor-name" title={path}>{basename(path)}</span>
        </div>

        {/* Tool options */}
        <div className="img-editor-opts">
          {tool === 'crop' && (
            <>
              <span className="tool-hint">Aspect</span>
              {ASPECTS.map(([label, a]) => (
                <button key={label} className={`chip${aspect === a ? ' active' : ''}`} onClick={() => pickAspect(a)}>{label}</button>
              ))}
              {crop && <span className="tool-hint img-editor-dim">{Math.round(crop.w)} × {Math.round(crop.h)}</span>}
              <div className="img-editor-spacer" />
              <button className="btn btn-primary btn-sm" disabled={!cropDirty} onClick={applyCrop}>Crop</button>
            </>
          )}
          {(tool === 'pen' || tool === 'arrow' || tool === 'box' || tool === 'highlight' || tool === 'text') && (
            <>
              <div className="swatches" role="radiogroup" aria-label="Color">
                {SWATCHES.map(c => (
                  <button key={c} role="radio" aria-checked={color === c} aria-label={c}
                    className={`swatch${color === c ? ' active' : ''}`} style={{ background: c }} onClick={() => setColor(c)} />
                ))}
                <input type="color" aria-label="Custom color" value={color} onChange={e => setColor(e.target.value)} />
              </div>
              {tool === 'text' ? (
                <label className="tool-check">Size <input type="range" min={10} max={120} value={textSize} onChange={e => setTextSize(Number(e.target.value))} /> {textSize}</label>
              ) : tool !== 'highlight' && (
                <label className="tool-check">Width <input type="range" min={1} max={24} value={stroke} onChange={e => setStroke(Number(e.target.value))} /> {stroke}</label>
              )}
              <span className="tool-hint">{tool === 'text' ? 'Click where the text goes' : tool === 'arrow' ? 'Drag to draw · ⇧ snaps angles' : 'Drag on the image'}</span>
            </>
          )}
          {(tool === 'pixelate' || tool === 'blur') && (
            <span className="tool-hint">Drag over faces, names or numbers to hide them for good.</span>
          )}
          {tool === 'pick' && (
            <>
              <span className="tool-hint">Click the image to pick a color.</span>
              {picked && (
                <button className="chip color-chip" onClick={() => { void navigator.clipboard.writeText(picked); addToast(`Copied ${picked}`, 'success'); }}
                  title="Copy">
                  <span className="swatch" style={{ background: picked }} /> {picked}
                </button>
              )}
              <div className="img-editor-spacer" />
              <button className="btn btn-ghost btn-sm" onClick={showPalette}>Show palette</button>
              {colors?.map(c => (
                <button key={c} className="chip color-chip" title={`Copy ${c}`}
                  onClick={() => { void navigator.clipboard.writeText(c); addToast(`Copied ${c}`, 'success'); }}>
                  <span className="swatch" style={{ background: c }} /> {c}
                </button>
              ))}
            </>
          )}
        </div>

        <div ref={stageRef} className="img-editor-stage">
          {error && <div className="modal-text">Couldn't open this image: {error}</div>}
          {!error && !base && <div className="modal-text">Loading…</div>}
          {base && (
            <canvas
              ref={canvasRef}
              className="img-editor-canvas"
              style={{ width: dispW, height: dispH, cursor: tool === 'crop' ? cursor : tool === 'text' ? 'text' : 'crosshair' }}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
              data-version={version}
            />
          )}
          {textAt && (
            <textarea
              className="img-editor-text"
              autoFocus
              aria-label="Text to add"
              style={{ left: textAt.left, top: textAt.top, color, fontSize: textSize }}
              value={textValue}
              onChange={e => setTextValue(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitText(); }
              }}
              onBlur={commitText}
              placeholder="Type, then Enter"
            />
          )}
        </div>

        <div className="img-editor-foot">
          <div className="img-editor-size">
            <span className="tool-hint">Size</span>
            <input className="modal-input tool-num" aria-label="Width in pixels" type="number" min={1} value={sizeW} onChange={e => setW(e.target.value)} />
            <button className={`img-tool lock${lock ? ' active' : ''}`} title={lock ? 'Keep proportions (on)' : 'Keep proportions (off)'}
              aria-label="Keep proportions" aria-pressed={lock} onClick={() => setLock(l => !l)}>
              <Glyph d={lock
                ? 'M18 8h-1V6A5 5 0 007 6v2H6a2 2 0 00-2 2v10a2 2 0 002 2h12a2 2 0 002-2V10a2 2 0 00-2-2zM9 6a3 3 0 016 0v2H9V6z'
                : 'M18 8h-1V6A5 5 0 007.1 5h2.02A3 3 0 0115 6v2H6a2 2 0 00-2 2v10a2 2 0 002 2h12a2 2 0 002-2V10a2 2 0 00-2-2z'} />
            </button>
            <input className="modal-input tool-num" aria-label="Height in pixels" type="number" min={1} value={sizeH} onChange={e => setH(e.target.value)} />
            <button className="btn btn-ghost btn-sm" disabled={!sizeChanged} onClick={applySize}>Resize</button>
          </div>
          <div className="img-editor-spacer" />
          <label className="tool-check">Format
            <select className="profile-terminal" value={format} onChange={e => setFormat(e.target.value as SaveFormat)}>
              {SAVE_FORMATS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </label>
          {LOSSY.has(format) && (
            <label className="tool-check">Quality <input type="range" min={30} max={100} value={quality} onChange={e => setQuality(Number(e.target.value))} /> {quality}</label>
          )}
          <span className="tool-hint img-editor-out" title="The original isn't changed">
            Saves “{basename(path).replace(/\.[^.]+$/, '')} edited.{format === 'jpeg' ? 'jpg' : format}”
          </span>
          <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={!base || saving || (!ops.length && format === defaultFormatFor(extOf(path)))}
            title="Saves a copy next to the original (⌘S)" onClick={() => void save()}>
            {saving ? 'Saving…' : 'Save Copy'}
          </button>
        </div>
      </div>
    </div>
  );
}
