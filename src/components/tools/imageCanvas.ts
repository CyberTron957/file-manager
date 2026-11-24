import { convertFileSrc, invoke } from '@tauri-apps/api/core';

/**
 * Canvas plumbing for the in-app image tools (editor, watermark, stitch).
 * Images decode in the WebView — WebKit uses ImageIO, so HEIC/TIFF/WebP/AVIF
 * all load and EXIF orientation is applied — and the finished pixels go to
 * Rust as a PNG, which writes the chosen format next to the source.
 */

export async function loadBitmap(path: string): Promise<ImageBitmap> {
  const res = await fetch(convertFileSrc(path));
  if (!res.ok) throw new Error(`cannot read "${path.split('/').pop()}"`);
  return createImageBitmap(await res.blob());
}

export async function loadBitmapFromFile(file: Blob): Promise<ImageBitmap> {
  return createImageBitmap(file);
}

export function newCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

export function ctx2d(c: HTMLCanvasElement): CanvasRenderingContext2D {
  const x = c.getContext('2d');
  if (!x) throw new Error('canvas unavailable');
  return x;
}

export function canvasFrom(src: CanvasImageSource & { width: number; height: number }): HTMLCanvasElement {
  const c = newCanvas(src.width, src.height);
  ctx2d(c).drawImage(src, 0, 0);
  return c;
}

/** Output formats the save path supports, as [value, label]. */
export const SAVE_FORMATS = [
  ['png', 'PNG'], ['jpeg', 'JPEG'], ['heic', 'HEIC'], ['webp', 'WebP'], ['avif', 'AVIF'], ['tiff', 'TIFF'],
] as const;
export type SaveFormat = typeof SAVE_FORMATS[number][0];

/** Formats where a quality slider means something. */
export const LOSSY = new Set<string>(['jpeg', 'heic', 'webp', 'avif']);

/** Keep the source's format when we can write it; PNG otherwise. */
export function defaultFormatFor(ext: string): SaveFormat {
  switch (ext) {
    case 'jpg': case 'jpeg': return 'jpeg';
    case 'heic': case 'heif': return 'heic';
    case 'webp': return 'webp';
    case 'avif': return 'avif';
    case 'tif': case 'tiff': return 'tiff';
    default: return 'png';
  }
}

/** Write `canvas` next to `source` as "<stem><suffix>.<ext>"; returns the new path. */
export function saveCanvas(
  source: string, canvas: HTMLCanvasElement, format: string, quality: number, suffix: string,
): Promise<string> {
  return invoke<string>('image_save_edited', {
    source,
    data: canvas.toDataURL('image/png'),
    format,
    quality: LOSSY.has(format) ? quality : undefined,
    suffix,
  });
}

// ── Edit operations ─────────────────────────────────────────

export type Pt = { x: number; y: number };
export type Rect = { x: number; y: number; w: number; h: number };

export type EditOp =
  | { t: 'rotate'; deg: 90 | -90 | 180 }
  | { t: 'flip'; axis: 'h' | 'v' }
  | { t: 'crop'; r: Rect }
  | { t: 'resize'; w: number; h: number }
  | { t: 'pen'; pts: Pt[]; color: string; width: number }
  | { t: 'arrow'; a: Pt; b: Pt; color: string; width: number }
  | { t: 'box'; a: Pt; b: Pt; color: string; width: number }
  | { t: 'highlight'; a: Pt; b: Pt; color: string }
  | { t: 'text'; at: Pt; text: string; color: string; size: number }
  | { t: 'pixelate'; a: Pt; b: Pt }
  | { t: 'blur'; a: Pt; b: Pt };

export function rectOf(a: Pt, b: Pt): Rect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}

/** Clamp a rect to integer pixels inside a w×h image. */
export function clampRect(r: Rect, w: number, h: number): Rect {
  const x = Math.max(0, Math.min(w, Math.round(r.x)));
  const y = Math.max(0, Math.min(h, Math.round(r.y)));
  return {
    x, y,
    w: Math.max(0, Math.min(w - x, Math.round(r.w))),
    h: Math.max(0, Math.min(h - y, Math.round(r.h))),
  };
}

/** Ops that replace the canvas (geometry) vs. paint onto it (markup). */
export const isGeometry = (op: EditOp) =>
  op.t === 'rotate' || op.t === 'flip' || op.t === 'crop' || op.t === 'resize' ||
  op.t === 'pixelate' || op.t === 'blur';

/** High-quality resize: halve repeatedly, then one final smooth step. */
export function resizeCanvas(src: HTMLCanvasElement, w: number, h: number): HTMLCanvasElement {
  let cur = src;
  while (cur.width / 2 >= w && cur.height / 2 >= h) {
    const half = newCanvas(cur.width / 2, cur.height / 2);
    const x = ctx2d(half);
    x.imageSmoothingQuality = 'high';
    x.drawImage(cur, 0, 0, half.width, half.height);
    cur = half;
  }
  const out = newCanvas(w, h);
  const x = ctx2d(out);
  x.imageSmoothingQuality = 'high';
  x.drawImage(cur, 0, 0, out.width, out.height);
  return out;
}

function drawArrow(x: CanvasRenderingContext2D, a: Pt, b: Pt, width: number) {
  const ang = Math.atan2(b.y - a.y, b.x - a.x);
  const head = Math.max(width * 4, 12);
  const back = { x: b.x - Math.cos(ang) * head * 0.8, y: b.y - Math.sin(ang) * head * 0.8 };
  x.beginPath();
  x.moveTo(a.x, a.y);
  x.lineTo(back.x, back.y);
  x.stroke();
  x.beginPath();
  x.moveTo(b.x, b.y);
  x.lineTo(b.x - head * Math.cos(ang - Math.PI / 7), b.y - head * Math.sin(ang - Math.PI / 7));
  x.lineTo(b.x - head * Math.cos(ang + Math.PI / 7), b.y - head * Math.sin(ang + Math.PI / 7));
  x.closePath();
  x.fill();
}

export const FONT_STACK = '-apple-system, "SF Pro Text", "Helvetica Neue", Helvetica, Arial, sans-serif';

/** Paint a markup op onto `x` (in image coordinates). Also used for live previews. */
export function paintMarkup(x: CanvasRenderingContext2D, op: EditOp) {
  x.save();
  x.lineCap = 'round';
  x.lineJoin = 'round';
  switch (op.t) {
    case 'pen': {
      x.strokeStyle = op.color;
      x.lineWidth = op.width;
      x.beginPath();
      op.pts.forEach((p, i) => (i ? x.lineTo(p.x, p.y) : x.moveTo(p.x, p.y)));
      if (op.pts.length === 1) x.lineTo(op.pts[0].x + 0.01, op.pts[0].y);
      x.stroke();
      break;
    }
    case 'arrow':
      x.strokeStyle = op.color;
      x.fillStyle = op.color;
      x.lineWidth = op.width;
      drawArrow(x, op.a, op.b, op.width);
      break;
    case 'box': {
      const r = rectOf(op.a, op.b);
      x.strokeStyle = op.color;
      x.lineWidth = op.width;
      x.strokeRect(r.x, r.y, r.w, r.h);
      break;
    }
    case 'highlight': {
      const r = rectOf(op.a, op.b);
      x.globalCompositeOperation = 'multiply';
      x.globalAlpha = 0.45;
      x.fillStyle = op.color;
      x.fillRect(r.x, r.y, r.w, r.h);
      break;
    }
    case 'text': {
      x.font = `600 ${op.size}px ${FONT_STACK}`;
      x.textBaseline = 'top';
      // A thin contrasting outline keeps text legible on any background.
      x.lineWidth = Math.max(1, op.size / 12);
      x.strokeStyle = isLight(op.color) ? 'rgba(0,0,0,0.55)' : 'rgba(255,255,255,0.7)';
      op.text.split('\n').forEach((line, i) => {
        x.strokeText(line, op.at.x, op.at.y + i * op.size * 1.2);
        x.fillStyle = op.color;
        x.fillText(line, op.at.x, op.at.y + i * op.size * 1.2);
      });
      break;
    }
    case 'pixelate':
    case 'blur': {
      // Preview only: the real effect is applied in applyOp.
      const r = rectOf(op.a, op.b);
      x.setLineDash([6, 4]);
      x.strokeStyle = '#fff';
      x.lineWidth = 1.5;
      x.strokeRect(r.x, r.y, r.w, r.h);
      x.strokeStyle = '#000';
      x.lineDashOffset = 5;
      x.strokeRect(r.x, r.y, r.w, r.h);
      break;
    }
    default:
      break;
  }
  x.restore();
}

export function isLight(hex: string): boolean {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return true;
  const n = parseInt(m[1], 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return 0.299 * r + 0.587 * g + 0.114 * b > 150;
}

function obscure(src: HTMLCanvasElement, op: { t: 'pixelate' | 'blur'; a: Pt; b: Pt }): HTMLCanvasElement {
  const r = clampRect(rectOf(op.a, op.b), src.width, src.height);
  if (r.w < 2 || r.h < 2) return src;
  const out = canvasFrom(src);
  const x = ctx2d(out);
  const short = Math.min(src.width, src.height);
  if (op.t === 'pixelate') {
    const block = Math.max(6, Math.round(short / 70));
    const tiny = newCanvas(Math.ceil(r.w / block), Math.ceil(r.h / block));
    ctx2d(tiny).drawImage(src, r.x, r.y, r.w, r.h, 0, 0, tiny.width, tiny.height);
    x.imageSmoothingEnabled = false;
    x.drawImage(tiny, 0, 0, tiny.width, tiny.height, r.x, r.y, r.w, r.h);
  } else {
    // Downscale hard, then upscale in two smooth steps: a heavy, even blur
    // (strong enough that text can't be read back) that needs no ctx.filter.
    const f = Math.max(12, Math.round(short / 40), Math.round(Math.min(r.w, r.h) / 4));
    const a = newCanvas(Math.max(1, r.w / f), Math.max(1, r.h / f));
    const ax = ctx2d(a);
    ax.imageSmoothingQuality = 'high';
    ax.drawImage(src, r.x, r.y, r.w, r.h, 0, 0, a.width, a.height);
    const b = newCanvas(Math.max(1, a.width * 2), Math.max(1, a.height * 2));
    const bx = ctx2d(b);
    bx.imageSmoothingQuality = 'high';
    bx.drawImage(a, 0, 0, b.width, b.height);
    x.save();
    x.beginPath();
    x.rect(r.x, r.y, r.w, r.h);
    x.clip();
    x.imageSmoothingQuality = 'high';
    x.drawImage(b, 0, 0, b.width, b.height, r.x, r.y, r.w, r.h);
    x.restore();
  }
  return out;
}

/**
 * Apply one op. Geometry ops return a new canvas; markup paints onto `src`
 * in place and returns it.
 */
export function applyOp(src: HTMLCanvasElement, op: EditOp): HTMLCanvasElement {
  switch (op.t) {
    case 'rotate': {
      const swap = op.deg !== 180;
      const out = newCanvas(swap ? src.height : src.width, swap ? src.width : src.height);
      const x = ctx2d(out);
      x.translate(out.width / 2, out.height / 2);
      x.rotate((op.deg * Math.PI) / 180);
      x.drawImage(src, -src.width / 2, -src.height / 2);
      return out;
    }
    case 'flip': {
      const out = newCanvas(src.width, src.height);
      const x = ctx2d(out);
      if (op.axis === 'h') { x.translate(src.width, 0); x.scale(-1, 1); }
      else { x.translate(0, src.height); x.scale(1, -1); }
      x.drawImage(src, 0, 0);
      return out;
    }
    case 'crop': {
      const r = clampRect(op.r, src.width, src.height);
      if (r.w < 1 || r.h < 1) return src;
      const out = newCanvas(r.w, r.h);
      ctx2d(out).drawImage(src, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
      return out;
    }
    case 'resize':
      return resizeCanvas(src, op.w, op.h);
    case 'pixelate':
    case 'blur':
      return obscure(src, op);
    default:
      paintMarkup(ctx2d(src), op);
      return src;
  }
}

/** Replay every op over the original. */
export function renderOps(base: ImageBitmap | HTMLCanvasElement, ops: EditOp[]): HTMLCanvasElement {
  let c = canvasFrom(base);
  for (const op of ops) c = applyOp(c, op);
  return c;
}

// ── Color tools ─────────────────────────────────────────────

export const hex = (r: number, g: number, b: number) =>
  '#' + [r, g, b].map(v => Math.round(v).toString(16).padStart(2, '0')).join('');

/** Dominant colors via a few rounds of k-means on a 64px thumbnail. */
export function palette(src: HTMLCanvasElement, k = 6): string[] {
  const scale = Math.min(1, 64 / Math.max(src.width, src.height));
  const t = newCanvas(src.width * scale, src.height * scale);
  const tx = ctx2d(t);
  tx.drawImage(src, 0, 0, t.width, t.height);
  const d = tx.getImageData(0, 0, t.width, t.height).data;
  const px: [number, number, number][] = [];
  for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 128) px.push([d[i], d[i + 1], d[i + 2]]);
  if (!px.length) return [];
  // Seed centers spread across the brightness range for stable results.
  const sorted = [...px].sort((a, b) => a[0] + a[1] + a[2] - (b[0] + b[1] + b[2]));
  let centers = Array.from({ length: Math.min(k, px.length) }, (_, i) =>
    [...sorted[Math.floor(((i + 0.5) / k) * sorted.length)]] as [number, number, number]);
  let counts: number[] = [];
  for (let iter = 0; iter < 10; iter++) {
    const sums = centers.map(() => [0, 0, 0]);
    counts = centers.map(() => 0);
    for (const p of px) {
      let best = 0, bd = Infinity;
      centers.forEach((c, j) => {
        const dd = (p[0] - c[0]) ** 2 + (p[1] - c[1]) ** 2 + (p[2] - c[2]) ** 2;
        if (dd < bd) { bd = dd; best = j; }
      });
      sums[best][0] += p[0]; sums[best][1] += p[1]; sums[best][2] += p[2];
      counts[best]++;
    }
    centers = centers.map((c, j) => counts[j]
      ? [sums[j][0] / counts[j], sums[j][1] / counts[j], sums[j][2] / counts[j]] as [number, number, number]
      : c);
  }
  return centers
    .map((c, j) => ({ c, n: counts[j] }))
    .filter(x => x.n > 0)
    .sort((a, b) => b.n - a.n)
    .map(({ c }) => hex(c[0], c[1], c[2]))
    .filter((h, i, all) => all.indexOf(h) === i);
}

/** Aspect presets for the crop tool: [label, w/h or null for free/original]. */
export const ASPECTS: [string, number | null | 'orig'][] = [
  ['Free', null], ['Original', 'orig'], ['1:1', 1], ['4:5', 4 / 5], ['3:2', 3 / 2],
  ['4:3', 4 / 3], ['16:9', 16 / 9], ['9:16', 9 / 16],
];

/** The largest centered rect of `aspect` inside w×h. */
export function fitAspect(w: number, h: number, aspect: number): Rect {
  let cw = w, ch = w / aspect;
  if (ch > h) { ch = h; cw = h * aspect; }
  return { x: (w - cw) / 2, y: (h - ch) / 2, w: cw, h: ch };
}

// ── Crop handle math ────────────────────────────────────────

export type CropHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'move' | 'new';

/**
 * The crop rect after dragging `handle` from `start` by (dx, dy) image px,
 * keeping `aspect` (w/h) when set, always inside the W×H image. For 'new',
 * `start` is a zero-size rect at the press point.
 */
export function dragCrop(
  start: Rect, handle: CropHandle, dx: number, dy: number,
  aspect: number | null, W: number, H: number,
): Rect {
  if (handle === 'move') {
    return {
      ...start,
      x: Math.max(0, Math.min(W - start.w, start.x + dx)),
      y: Math.max(0, Math.min(H - start.h, start.y + dy)),
    };
  }
  let l = start.x, t = start.y, r = start.x + start.w, b = start.y + start.h;
  if (handle === 'new') {
    r = l + dx; b = t + dy;
    if (aspect) {
      const w = Math.abs(r - l);
      b = t + Math.sign(dy || 1) * (w / aspect);
    }
  } else {
    if (handle.includes('w')) l += dx;
    if (handle.includes('e')) r += dx;
    if (handle.includes('n')) t += dy;
    if (handle.includes('s')) b += dy;
    if (aspect) {
      if (handle === 'n' || handle === 's') {
        const h = b - t, cx = (l + r) / 2, w = Math.abs(h) * aspect;
        l = cx - w / 2; r = cx + w / 2;
      } else if (handle === 'e' || handle === 'w') {
        const w = r - l, cy = (t + b) / 2, h = Math.abs(w) / aspect;
        t = cy - h / 2; b = cy + h / 2;
      } else {
        // Corners: width leads, height follows; the opposite corner stays put.
        const w = Math.abs(r - l);
        const h = w / aspect;
        if (handle.includes('n')) t = b - h; else b = t + h;
      }
    }
  }
  let x = Math.min(l, r), y = Math.min(t, b);
  let w = Math.abs(r - l), h = Math.abs(b - t);
  // Keep it inside the image; with an aspect, shrink both sides together.
  if (x < 0) { if (aspect) { w += x; h = w / aspect; } else w += x; x = 0; }
  if (y < 0) { if (aspect) { h += y; w = h * aspect; } else h += y; y = 0; }
  if (x + w > W) { w = W - x; if (aspect) h = w / aspect; }
  if (y + h > H) { h = H - y; if (aspect) w = h * aspect; }
  return { x, y, w: Math.max(0, w), h: Math.max(0, h) };
}
