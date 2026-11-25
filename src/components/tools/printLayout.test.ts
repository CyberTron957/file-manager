import { describe, expect, it } from 'vitest';
import {
  DEFAULT_OPTS, PAPERS, bookletOrder, flipEdge, grid, layoutSheets, padForDuplex, paperCount, pickSides,
  type LayoutOpts, type PageRef, type Sheet,
} from './printLayout';

const A4 = PAPERS.A4.size;
const pages = (n: number, w = A4[0], h = A4[1], src = 0): PageRef[] => Array.from({ length: n }, (_, page) => ({ src, page, w, h }));
const slides = (n: number, src = 0) => pages(n, 960, 540, src);
const opts = (o: Partial<LayoutOpts>): LayoutOpts => ({ ...DEFAULT_OPTS, ...o });
const near = (a: number, b: number) => Math.abs(a - b) < 0.01;

/** Every page lies on its sheet (or is clipped to a box that does). */
function onSheet(sheets: Sheet[]) {
  for (const s of sheets) {
    for (const it of s.items) {
      const [x, y, w, h] = it.clip ?? [it.x, it.y, it.w, it.h];
      expect(x).toBeGreaterThanOrEqual(-0.01);
      expect(y).toBeGreaterThanOrEqual(-0.01);
      expect(x + w).toBeLessThanOrEqual(s.w + 0.01);
      expect(y + h).toBeLessThanOrEqual(s.h + 0.01);
    }
  }
}

describe('print layout', () => {
  it('grids turn with the paper', () => {
    expect(grid(2, true)).toEqual([2, 1]);
    expect(grid(2, false)).toEqual([1, 2]);
    expect(grid(6, false)).toEqual([2, 3]);
    expect(grid(6, true)).toEqual([3, 2]);
    expect(grid(16, true)).toEqual([4, 4]);
  });

  it('prints an A4 page on A4 edge to edge, and a slide on sideways paper', () => {
    const [a] = layoutSheets([pages(1)], ['a.pdf'], opts({}));
    expect(a.w).toBe(A4[0]);
    expect(a.items[0]).toMatchObject({ x: 0, y: 0, rot: 0 });
    expect(near(a.items[0].w, A4[0]) && near(a.items[0].h, A4[1])).toBe(true);
    const [s] = layoutSheets([slides(1)], ['s.pdf'], opts({}));
    expect(s.w > s.h).toBe(true);
  });

  it('turns a sideways page on paper forced upright', () => {
    const [s] = layoutSheets([slides(1)], ['s.pdf'], opts({ orientation: 'portrait' }));
    expect(s.w < s.h).toBe(true);
    expect(s.items[0].rot).toBe(90);
    expect(s.items[0].h > s.items[0].w).toBe(true);
    onSheet([s]);
  });

  it('clips an actual-size page that is bigger than the paper', () => {
    const [s] = layoutSheets([pages(1)], ['a.pdf'], opts({ scale: 100, paper: PAPERS.Letter.size }));
    expect(s.items[0].clip).toBeDefined();
    expect(near(s.items[0].w, A4[0])).toBe(true);
    onSheet([s]);
  });

  it('puts two upright pages side by side on sideways paper', () => {
    const sheets = layoutSheets([pages(4)], ['a.pdf'], opts({ perSheet: 2 }));
    expect(sheets).toHaveLength(2);
    expect(sheets[0].w > sheets[0].h).toBe(true);
    const [l, r] = sheets[0].items;
    expect(l.page).toBe(0);
    expect(r.page).toBe(1);
    expect(r.x).toBeGreaterThan(l.x + l.w);
    onSheet(sheets);
  });

  it('keeps six slides upright in two columns', () => {
    const [s] = layoutSheets([slides(6)], ['s.pdf'], opts({ perSheet: 6 }));
    expect(s.w < s.h).toBe(true);
    expect(new Set(s.items.map(i => Math.round(i.x))).size).toBe(2);
    // Down-then-across fills the first column first.
    const [d] = layoutSheets([slides(6)], ['s.pdf'], opts({ perSheet: 6, order: 'down' }));
    expect(d.items[1].x).toBe(d.items[0].x);
  });

  it('starts each file on a fresh sheet only when asked', () => {
    const files = [slides(3, 0), slides(2, 1)];
    expect(layoutSheets(files, ['a', 'b'], opts({ perSheet: 4 }))).toHaveLength(2);
    const mixed = layoutSheets(files, ['a', 'b'], opts({ perSheet: 4, newSheetPerFile: false }));
    expect(mixed.map(s => s.items.length)).toEqual([4, 1]);
  });

  it('lays out handouts with note lines beside each slide', () => {
    const [s] = layoutSheets([slides(3)], ['s.pdf'], opts({ layout: 'handout', perSheet: 3 }));
    expect(s.items).toHaveLength(3);
    const right = Math.max(...s.items.map(i => i.x + i.w));
    expect(s.lines.length).toBeGreaterThan(9);
    expect(s.lines.every(([x1]) => x1 > right)).toBe(true);
    const [one] = layoutSheets([slides(1)], ['s.pdf'], opts({ layout: 'handout', perSheet: 1 }));
    expect(one.lines.every(([, y]) => y > one.items[0].y + one.items[0].h)).toBe(true);
    onSheet([s, one]);
  });

  it('orders a booklet so the folded stack reads in order', () => {
    expect(bookletOrder(8)).toEqual([[7, 0], [1, 6], [5, 2], [3, 4]]);
    expect(bookletOrder(5)).toEqual([[null, 0], [1, null], [null, 2], [3, 4]]);
    const sheets = layoutSheets([pages(6)], ['a.pdf'], opts({ layout: 'booklet' }));
    expect(sheets).toHaveLength(4);
    expect(sheets.every(s => s.w > s.h)).toBe(true);
    expect(sheets[0].items.map(i => i.page)).toEqual([0]); // blank left, page 1 right
    onSheet(sheets);
  });

  it('labels sheets with the file, pages and sheet number', () => {
    const sheets = layoutSheets([slides(6)], ['lecture.pdf'], opts({ perSheet: 4, labels: true }));
    expect(sheets[0].label).toBe('lecture.pdf · p. 1–4');
    expect(sheets[1].labelRight).toBe('Sheet 2 of 2');
    expect(sheets[0].items.every(i => i.y >= 24)).toBe(true);
  });

  it('picks fronts and backs for two-sided printing by hand', () => {
    const five = layoutSheets([pages(5)], ['a'], opts({}));
    const fronts = pickSides(five, 'odd');
    const backs = pickSides(five, 'even', true);
    expect(fronts.map(s => s.items[0]?.page)).toEqual([0, 2, 4]);
    expect(backs.map(s => s.items[0]?.page)).toEqual([undefined, 3, 1]);
    expect(padForDuplex(five)).toHaveLength(6);
    expect(padForDuplex(five.slice(0, 4))).toHaveLength(4);
  });

  it('counts paper and picks the flip edge', () => {
    expect(paperCount(5, true, 2)).toBe(6);
    expect(paperCount(5, false, 1)).toBe(5);
    expect(flipEdge(layoutSheets([pages(4)], ['a'], opts({ perSheet: 2 })), 'normal')).toBe('short');
    expect(flipEdge(layoutSheets([pages(4)], ['a'], opts({})), 'normal')).toBe('long');
  });

  it('keeps every page on the paper for any combination', () => {
    for (const layout of ['normal', 'handout', 'booklet'] as const) {
      for (const perSheet of [1, 2, 3, 4, 6, 9, 16]) {
        for (const orientation of ['auto', 'portrait', 'landscape'] as const) {
          for (const paper of [PAPERS.A4.size, PAPERS.Letter.size, PAPERS['4x6'].size]) {
            onSheet(layoutSheets([pages(3), slides(4, 1)], ['a', 'b'], opts({ layout, perSheet, orientation, paper, labels: true, borders: true })));
          }
        }
      }
    }
  });
});
