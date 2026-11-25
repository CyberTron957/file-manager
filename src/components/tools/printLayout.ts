/**
 * Print layout: which page goes where on which sheet of paper. The dialog
 * previews these sheets and the backend (`print_render`) draws exactly
 * them, so what you see is what prints.
 *
 * All units are PDF points (1/72 inch), measured from a sheet's top-left.
 */

export type Layout = 'normal' | 'handout' | 'booklet';
export type Orientation = 'auto' | 'portrait' | 'landscape';
export type Rot = 0 | 90 | 180 | 270;
export type Box = [number, number, number, number];

/** A page to print: which source file, which page of it, its visible size. */
export interface PageRef { src: number; page: number; w: number; h: number }

/** A page on a sheet: drawn into (x, y, w, h) after turning `rot`° clockwise. */
export interface Placed { src: number; page: number; x: number; y: number; w: number; h: number; rot: Rot; clip?: Box }

export interface Sheet {
  w: number;
  h: number;
  items: Placed[];
  /** Note lines, [x1, y1, x2, y2]. */
  lines: Box[];
  /** Page borders, [x, y, w, h]. */
  frames: Box[];
  label?: string;
  labelRight?: string;
}

export interface LayoutOpts {
  layout: Layout;
  /** Pages a sheet: 1, 2, 4, 6, 9 or 16 (normal); slides 1–4 (handout). */
  perSheet: number;
  order: 'across' | 'down';
  /** Paper size, portrait, in points. */
  paper: [number, number];
  orientation: Orientation;
  /** 'fit', or a percentage of actual size (one page a sheet only). */
  scale: 'fit' | number;
  margin: 'auto' | number;
  borders: boolean;
  /** File name and sheet number in small print at the top of each sheet. */
  labels: boolean;
  /** With several pages a sheet, a new file starts on a fresh sheet. */
  newSheetPerFile: boolean;
}

export const DEFAULT_OPTS: LayoutOpts = {
  layout: 'normal', perSheet: 1, order: 'across', paper: [595.28, 841.89], orientation: 'auto',
  scale: 'fit', margin: 'auto', borders: false, labels: false, newSheetPerFile: true,
};

/** Paper sizes by their CUPS names. */
export const PAPERS: Record<string, { size: [number, number]; label: string }> = {
  A4: { size: [595.28, 841.89], label: 'A4' },
  Letter: { size: [612, 792], label: 'US Letter' },
  A5: { size: [419.53, 595.28], label: 'A5' },
  A3: { size: [841.89, 1190.55], label: 'A3' },
  Legal: { size: [612, 1008], label: 'US Legal' },
  Tabloid: { size: [792, 1224], label: 'Tabloid' },
  '4x6': { size: [288, 432], label: '4 × 6 in photo' },
  '5x7': { size: [360, 504], label: '5 × 7 in photo' },
};

const LINE_GAP = 22;
const LABEL_BAND = 24;

/** Columns × rows for `n` pages on a sheet of the given shape. */
export function grid(n: number, landscape: boolean): [number, number] {
  const shapes: Record<number, [number, number]> = { 1: [1, 1], 2: [1, 2], 4: [2, 2], 6: [2, 3], 9: [3, 3], 16: [4, 4] };
  const [c, r] = shapes[n] ?? [Math.ceil(Math.sqrt(n)), Math.ceil(n / Math.ceil(Math.sqrt(n)))];
  return landscape ? [r, c] : [c, r];
}

function marginFor(o: LayoutOpts): number {
  if (o.margin !== 'auto') return o.margin;
  if (o.layout === 'handout') return 36;
  if (o.layout === 'booklet') return 18;
  return o.perSheet === 1 ? 0 : 18;
}

/** The sheet's printable box once margins and the label band are taken off. */
function contentBox(w: number, h: number, o: LayoutOpts): Box {
  const m = marginFor(o);
  const top = o.labels ? Math.max(m, LABEL_BAND) : m;
  return [m, top, w - 2 * m, h - top - m];
}

/**
 * A page fitted into a cell: scale to fit (or `pct`% of actual size),
 * centred, turned 90° when that fits a sideways page bigger. A page
 * larger than its cell is clipped to it.
 */
function place(p: PageRef, cell: Box, opts: { pct?: number; turn?: boolean; alignLeft?: boolean } = {}): Placed {
  const [cx, cy, cw, ch] = cell;
  const fitFor = (w: number, h: number) => Math.min(cw / w, ch / h);
  let rot: Rot = 0;
  let [pw, ph] = [p.w, p.h];
  if (opts.turn && (pw > ph) !== (cw > ch) && fitFor(ph, pw) > fitFor(pw, ph) * 1.05) {
    rot = 90;
    [pw, ph] = [ph, pw];
  }
  const s = opts.pct ? opts.pct / 100 : fitFor(pw, ph);
  const w = pw * s;
  const h = ph * s;
  const x = opts.alignLeft ? cx : cx + (cw - w) / 2;
  const y = cy + (ch - h) / 2;
  const out: Placed = { src: p.src, page: p.page, x, y, w, h, rot };
  if (w > cw + 0.5 || h > ch + 0.5) out.clip = [cx, cy, cw, ch];
  return out;
}

/** Cells of a cols × rows grid inside `box`, in reading order. */
function cells(box: Box, cols: number, rows: number, gap: number, order: 'across' | 'down'): Box[] {
  const [x, y, w, h] = box;
  const cw = (w - gap * (cols - 1)) / cols;
  const ch = (h - gap * (rows - 1)) / rows;
  const out: Box[] = [];
  for (let i = 0; i < cols * rows; i++) {
    const [c, r] = order === 'across' ? [i % cols, Math.floor(i / cols)] : [Math.floor(i / rows), i % rows];
    out.push([x + c * (cw + gap), y + r * (ch + gap), cw, ch]);
  }
  return out;
}

/** Average fit of every page in a grid of this shape, for picking the orientation. */
function averageFit(pages: PageRef[], sheet: [number, number], o: LayoutOpts): number {
  const [cols, rows] = grid(o.perSheet, sheet[0] > sheet[1]);
  const [, , w, h] = contentBox(sheet[0], sheet[1], o);
  const gap = 12;
  const cw = (w - gap * (cols - 1)) / cols;
  const ch = (h - gap * (rows - 1)) / rows;
  const sample = pages.length > 200 ? pages.filter((_, i) => i % Math.ceil(pages.length / 200) === 0) : pages;
  return sample.reduce((a, p) => a + Math.min(cw / p.w, ch / p.h), 0) / Math.max(1, sample.length);
}

function sheetSize(o: LayoutOpts, landscape: boolean): [number, number] {
  const [pw, ph] = o.paper;
  return landscape ? [Math.max(pw, ph), Math.min(pw, ph)] : [Math.min(pw, ph), Math.max(pw, ph)];
}

/** Files are "a.pdf · p. 3–4" on the label; a run of pages across files is listed by file. */
function labelFor(items: Placed[], names: string[]): string {
  const byFile = new Map<number, number[]>();
  for (const it of items) byFile.set(it.src, [...(byFile.get(it.src) ?? []), it.page + 1]);
  return [...byFile.entries()].map(([src, ps]) => {
    const lo = Math.min(...ps);
    const hi = Math.max(...ps);
    return `${names[src] ?? ''} · p. ${lo === hi ? lo : `${lo}–${hi}`}`;
  }).join(', ');
}

function finishLabels(sheets: Sheet[], names: string[], on: boolean): Sheet[] {
  if (!on) return sheets;
  return sheets.map((s, i) => ({ ...s, label: s.items.length ? labelFor(s.items, names) : '', labelRight: `Sheet ${i + 1} of ${sheets.length}` }));
}

function normal(files: PageRef[][], o: LayoutOpts): Sheet[] {
  const all = files.flat();
  const n = o.perSheet;
  const sheets: Sheet[] = [];
  if (n === 1) {
    for (const p of all) {
      const landscape = o.orientation === 'auto' ? p.w > p.h : o.orientation === 'landscape';
      const [w, h] = sheetSize(o, landscape);
      const box = contentBox(w, h, o);
      const it = place(p, box, { pct: o.scale === 'fit' ? undefined : o.scale, turn: o.orientation !== 'auto' && o.scale === 'fit' });
      sheets.push({ w, h, items: [it], lines: [], frames: o.borders ? [[it.x, it.y, it.w, it.h]] : [] });
    }
    return sheets;
  }
  const landscape = o.orientation === 'auto'
    ? averageFit(all, sheetSize(o, true), o) > averageFit(all, sheetSize(o, false), o) * 1.001
    : o.orientation === 'landscape';
  const [w, h] = sheetSize(o, landscape);
  const [cols, rows] = grid(n, landscape);
  const slots = cells(contentBox(w, h, o), cols, rows, 12, o.order);
  const groups = o.newSheetPerFile ? files : [all];
  for (const g of groups) {
    for (let i = 0; i < g.length; i += n) {
      const items = g.slice(i, i + n).map((p, k) => place(p, slots[k]));
      sheets.push({ w, h, items, lines: [], frames: o.borders ? items.map(it => [it.x, it.y, it.w, it.h] as Box) : [] });
    }
  }
  return sheets;
}

function handout(files: PageRef[][], o: LayoutOpts): Sheet[] {
  const all = files.flat();
  const n = Math.max(1, Math.min(4, o.perSheet));
  const [w, h] = sheetSize(o, o.orientation === 'landscape');
  const [bx, by, bw, bh] = contentBox(w, h, o);
  const gap = 18;
  const rowsOf = (pages: PageRef[]): Sheet => {
    const items: Placed[] = [];
    const lines: Box[] = [];
    const ruled = (x1: number, x2: number, top: number, bottom: number) => {
      for (let y = top + LINE_GAP; y <= bottom + 0.01; y += LINE_GAP) lines.push([x1, y, x2, y]);
    };
    if (n === 1) {
      const slideH = (bh - gap) * 0.5;
      const p = pages[0];
      if (p) items.push(place(p, [bx, by, bw, slideH]));
      ruled(bx, bx + bw, by + slideH + gap, by + bh);
    } else {
      const rowH = (bh - gap * (n - 1)) / n;
      const slideW = bw * 0.5;
      pages.forEach((p, k) => {
        const top = by + k * (rowH + gap);
        const it = place(p, [bx, top, slideW, rowH], { alignLeft: true });
        items.push(it);
        // Lines start right after the slide, so an upright page leaves no gap.
        ruled(it.x + it.w + gap, bx + bw, top, top + rowH);
      });
    }
    return { w, h, items, lines, frames: o.borders ? items.map(it => [it.x, it.y, it.w, it.h] as Box) : [] };
  };
  const groups = o.newSheetPerFile ? files : [all];
  const sheets: Sheet[] = [];
  for (const g of groups) for (let i = 0; i < g.length; i += n) sheets.push(rowsOf(g.slice(i, i + n)));
  return sheets;
}

/**
 * Saddle-stitch booklet: two pages a side on sideways paper, ordered so the
 * printed stack folds in half into a book. Blank pages pad the end to a
 * multiple of four.
 */
export function bookletOrder(n: number): (number | null)[][] {
  const total = Math.ceil(n / 4) * 4;
  const at = (i: number) => (i < n ? i : null);
  const sides: (number | null)[][] = [];
  for (let s = 0; s < total / 4; s++) {
    sides.push([at(total - 1 - 2 * s), at(2 * s)]);
    sides.push([at(2 * s + 1), at(total - 2 - 2 * s)]);
  }
  return sides;
}

function booklet(files: PageRef[][], o: LayoutOpts): Sheet[] {
  const all = files.flat();
  const [w, h] = sheetSize(o, true);
  const [bx, by, bw, bh] = contentBox(w, h, o);
  const gutter = 18;
  const half = (bw - gutter) / 2;
  const left: Box = [bx, by, half, bh];
  const right: Box = [bx + half + gutter, by, half, bh];
  return bookletOrder(all.length).map(([l, r]) => {
    const items: Placed[] = [];
    if (l !== null) items.push(place(all[l], left));
    if (r !== null) items.push(place(all[r], right));
    return { w, h, items, lines: [], frames: o.borders ? items.map(it => [it.x, it.y, it.w, it.h] as Box) : [] };
  });
}

/** Every sheet side to print, in order. `names` label the files. */
export function layoutSheets(files: PageRef[][], names: string[], o: LayoutOpts): Sheet[] {
  const live = files.filter(f => f.length);
  if (!live.length) return [];
  const sheets = o.layout === 'booklet' ? booklet(live, o) : o.layout === 'handout' ? handout(live, o) : normal(live, o);
  return finishLabels(sheets, names, o.labels);
}

/** A blank side the size of `like`. */
export const blankLike = (like: Sheet): Sheet => ({ w: like.w, h: like.h, items: [], lines: [], frames: [] });

/**
 * Sides to send: all, or only the odd (fronts) or even (backs) ones,
 * optionally last first. For printing both sides by hand an odd count gets
 * a blank last back so fronts and backs pair up.
 */
export function pickSides(sheets: Sheet[], which: 'all' | 'odd' | 'even', reverse = false): Sheet[] {
  let s = sheets;
  if (which !== 'all') {
    if (s.length % 2 === 1) s = [...s, blankLike(s[s.length - 1])];
    s = s.filter((_, i) => (which === 'odd' ? i % 2 === 0 : i % 2 === 1));
  }
  return reverse ? [...s].reverse() : s;
}

/** Two-sided copies each start on a fresh sheet: pad an odd count with a blank back. */
export function padForDuplex(sheets: Sheet[]): Sheet[] {
  return sheets.length % 2 === 1 ? [...sheets, blankLike(sheets[sheets.length - 1])] : sheets;
}

/** Which way the paper flips for two-sided printing: sideways sheets turn on the short edge. */
export function flipEdge(sheets: Sheet[], layout: Layout): 'long' | 'short' {
  if (layout === 'booklet') return 'short';
  const wide = sheets.filter(s => s.w > s.h).length;
  return wide > sheets.length / 2 ? 'short' : 'long';
}

/** Sheets of paper used: sides ÷ 2 when printing both sides, times copies. */
export function paperCount(sides: number, twoSided: boolean, copies: number): number {
  return (twoSided ? Math.ceil(sides / 2) : sides) * Math.max(1, copies);
}
