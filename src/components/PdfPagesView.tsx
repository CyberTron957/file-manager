import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

/**
 * The preview's PDF viewer: pages rendered to images by PDFKit (the
 * `pdf_page_image` command) and stacked in a scrolling column.
 *
 * WebKit's built-in viewer had a zoom of its own that the preview's zoom
 * couldn't drive — two zooms that fought, and a transform-scaled plugin that
 * went soft. Here the preview's zoom (buttons, ⌘+/⌘−, pinch) is the only
 * one: pages are laid out at fit-width × zoom, and re-rendered at the new
 * size a moment after the zoom settles, so text stays sharp at any zoom.
 *
 * Each page's text lies over its image as invisible words in the same
 * places (`pdf_page_text`), so it can be selected and copied as in Preview.
 *
 * Pages render only as they scroll into view. A PDF PDFKit can't open
 * (password-protected, damaged) falls back to `fallback` — the system viewer.
 */

const GAP = 14;           // between pages, and round the column
const MAX_PX = 3600;      // the command's own cap
const SETTLE_MS = 180;    // re-render this long after the zoom stops moving

interface Rendered { url: string; px: number; w: number; h: number }

/** Recent renders, shared by every preview in this window. */
const cache = new Map<string, Rendered>();
const CACHE_MAX = 40;
function remember(key: string, r: Rendered) {
  cache.delete(key);
  cache.set(key, r);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
}

/** Two renders at a time: PDFKit is quick, the PNG encode isn't. */
let running = 0;
const queue: (() => void)[] = [];
function schedule<T>(job: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const run = () => {
      running++;
      job().then(resolve, reject).finally(() => { running--; queue.shift()?.(); });
    };
    if (running < 2) run(); else queue.push(run);
  });
}

/** One request per page and size, however many effects ask for it. */
const inflight = new Map<string, Promise<Rendered>>();
function renderPage(path: string, page: number, px: number, key: string): Promise<Rendered> {
  const hit = cache.get(key);
  if (hit) return Promise.resolve(hit);
  let p = inflight.get(key);
  if (!p) {
    p = schedule(() => invoke<[string, number, number]>('pdf_page_image', { path, page, width: px }))
      .then(([url, w, h]) => { const r = { url, px, w, h }; remember(key, r); return r; })
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}

const bucket = (cssW: number) => {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  return Math.min(MAX_PX, Math.max(160, Math.ceil((cssW * dpr) / 160) * 160));
};

// ── Selectable text ─────────────────────────────────────────

/** A word on a page: centre, length along its line and height, in points. */
interface TextRun { t: string; s: 0 | 1 | 2; x: number; y: number; w: number; h: number }
/** A page's words, and the page's size (points) and rotation as shown. */
export interface PageText { w: number; h: number; rot: number; runs: TextRun[] }

const isPageText = (v: unknown): v is PageText =>
  !!v && typeof v === 'object' && Array.isArray((v as PageText).runs) && (v as PageText).w > 0;

const textCache = new Map<string, PageText>();
const textInflight = new Map<string, Promise<PageText | null>>();
function pageText(path: string, page: number, key: string): Promise<PageText | null> {
  const hit = textCache.get(key);
  if (hit) return Promise.resolve(hit);
  let p = textInflight.get(key);
  if (!p) {
    p = Promise.resolve()
      .then(() => invoke<PageText>('pdf_page_text', { path, page }))
      .then(t => {
        if (!isPageText(t)) return null;
        textCache.delete(key);
        textCache.set(key, t);
        while (textCache.size > CACHE_MAX) textCache.delete(textCache.keys().next().value!);
        return t;
      }, () => null)
      .finally(() => textInflight.delete(key));
    textInflight.set(key, p);
  }
  return p;
}

/** The face the invisible words are set in; any will do, it's only measured. */
const TEXT_FONT = 'Helvetica, Arial, sans-serif';
let measurer: CanvasRenderingContext2D | null | undefined;
/** Width of `t` set at 100 px. */
function width100(t: string): number {
  if (measurer === undefined) {
    measurer = document.createElement('canvas').getContext('2d') ?? null;
    if (measurer) measurer.font = `100px ${TEXT_FONT}`;
  }
  return measurer?.measureText(t).width || t.length * 55;
}

/**
 * A page's invisible words, each set at its line's height and squeezed or
 * stretched to its length on the page, so a selection highlights the text
 * the image shows. Laid out in points, then scaled with the page.
 */
const PdfTextLayer = memo(function PdfTextLayer({ text, scale }: { text: PageText; scale: number }) {
  const words = useMemo(() => text.runs.map((r, i) => {
    const natural = (width100(r.t) * r.h) / 100;
    const squeeze = natural > 0 ? r.w / natural : 1;
    return (
      <span
        key={i}
        data-sep={r.s}
        style={{
          left: r.x - natural / 2,
          top: r.y - r.h / 2,
          fontSize: r.h,
          transform: `${text.rot ? `rotate(${text.rot}deg) ` : ''}scaleX(${squeeze})`,
        }}
      >{r.t}</span>
    );
  }), [text]);
  return (
    <div className="pdf-text" style={{ width: text.w, height: text.h, transform: `scale(${scale})`, fontFamily: TEXT_FONT }}>
      {words}
    </div>
  );
});

/**
 * The selected words of the text layers under `root`, with the spaces and
 * line breaks the PDF has between them. WebKit's own copy would put a line
 * break between every word (each is a box of its own).
 */
export function selectedPdfText(root: HTMLElement | null): string | null {
  const sel = window.getSelection();
  if (!root || !sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer) && !range.intersectsNode(root)) return null;
  let out = '';
  for (const word of root.querySelectorAll<HTMLElement>('.pdf-text > span')) {
    if (!range.intersectsNode(word)) continue;
    const node = word.firstChild;
    const full = node?.textContent ?? '';
    let a = 0;
    let b = full.length;
    if (range.startContainer === node) a = range.startOffset;
    else if (range.startContainer === word && range.startOffset > 0) a = full.length;
    if (range.endContainer === node) b = range.endOffset;
    else if (range.endContainer === word && range.endOffset === 0) b = 0;
    if (b <= a) continue;
    out += full.slice(a, b);
    if (b === full.length) out += ['', ' ', '\n'][Number(word.dataset.sep)] ?? '';
  }
  out = out.replace(/[ \n]$/, '');
  return out || null;
}

export function PdfPagesView({ path, version, zoom, fallback }: {
  path: string;
  /** Changes when the file does, so a rewritten PDF is rendered afresh. */
  version: string;
  /** 1 = pages fit the width. */
  zoom: number;
  fallback: () => React.ReactNode;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [count, setCount] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [boxW, setBoxW] = useState(0);
  const [aspect, setAspect] = useState(1.294); // US Letter until page 1 says otherwise
  const [pages, setPages] = useState<Record<number, Rendered>>({});
  const [texts, setTexts] = useState<Record<number, PageText>>({});
  const [visible, setVisible] = useState<Set<number>>(() => new Set([0, 1]));
  const [current, setCurrent] = useState(0);

  // Page count (and whether PDFKit can read it at all).
  useEffect(() => {
    let live = true;
    setCount(null);
    setFailed(false);
    setPages({});
    setTexts({});
    // Through a resolved promise, so a bridge that throws (or a test stub
    // that returns nothing) lands in the fallback rather than crashing.
    Promise.resolve()
      .then(() => invoke<number>('pdf_page_count', { path }))
      .then(n => { if (live) { if (typeof n === 'number' && n > 0) setCount(n); else setFailed(true); } })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [path, version]);

  // Width of the column.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([e]) => setBoxW(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, [count]);

  const fitW = Math.max(120, boxW - 2 * GAP);
  const pageW = Math.round(fitW * zoom);

  // Re-render resolution follows the zoom once it settles.
  const [renderW, setRenderW] = useState(pageW);
  useEffect(() => {
    if (!renderW) { setRenderW(pageW); return; }
    const t = setTimeout(() => setRenderW(pageW), SETTLE_MS);
    return () => clearTimeout(t);
  }, [pageW]); // eslint-disable-line react-hooks/exhaustive-deps
  const px = bucket(renderW || fitW);

  // Render what's on screen at the current resolution.
  useEffect(() => {
    if (!count || !boxW) return;
    let live = true;
    for (const i of visible) {
      if (i >= count) continue;
      const have = pages[i];
      if (have && have.px >= px) continue;
      const key = `${path}|${version}|${i}|${px}`;
      renderPage(path, i, px, key).then(r => {
        if (!live) return;
        if (i === 0 && r.w > 0) setAspect(r.h / r.w);
        setPages(p => (p[i] && p[i].px >= px ? p : { ...p, [i]: r }));
      }, () => {
        // One unreadable page leaves a blank sheet, not a broken viewer.
      });
    }
    return () => { live = false; };
  }, [count, boxW, visible, px, path, version]); // eslint-disable-line react-hooks/exhaustive-deps

  // And their words, once per page (they don't change with the zoom).
  useEffect(() => {
    if (!count) return;
    let live = true;
    for (const i of visible) {
      if (i >= count || texts[i]) continue;
      void pageText(path, i, `${path}|${version}|${i}`).then(t => {
        if (live && t && t.runs.length) setTexts(m => (m[i] ? m : { ...m, [i]: t }));
      });
    }
    return () => { live = false; };
  }, [count, visible, path, version]); // eslint-disable-line react-hooks/exhaustive-deps

  // ⌘C (or Copy in the right-click menu) copies the selected words.
  const onCopy = useCallback((e: React.ClipboardEvent) => {
    const text = selectedPdfText(scrollRef.current);
    if (text === null) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', text);
  }, []);

  // Which pages are near the viewport.
  const observer = useRef<IntersectionObserver | null>(null);
  useEffect(() => {
    const root = scrollRef.current;
    if (!root || !count || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(entries => {
      setVisible(prev => {
        const next = new Set(prev);
        for (const e of entries) {
          const i = Number((e.target as HTMLElement).dataset.page);
          if (e.isIntersecting) next.add(i); else next.delete(i);
        }
        return next;
      });
    }, { root, rootMargin: '600px 0px' });
    observer.current = io;
    root.querySelectorAll<HTMLElement>('.pdf-page').forEach(el => io.observe(el));
    return () => { io.disconnect(); observer.current = null; };
  }, [count]);

  // Zoom keeps the spot in the middle of the view where it was.
  const anchor = useRef({ x: 0.5, y: 0 });
  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    anchor.current = {
      x: el.scrollWidth > el.clientWidth ? (el.scrollLeft + el.clientWidth / 2) / el.scrollWidth : 0.5,
      y: el.scrollHeight > el.clientHeight ? (el.scrollTop + el.clientHeight / 2) / el.scrollHeight : 0,
    };
    const step = pageW * aspect + GAP;
    setCurrent(Math.min((count ?? 1) - 1, Math.max(0, Math.floor((el.scrollTop + el.clientHeight / 3) / step))));
  }, [pageW, aspect, count]);
  const lastW = useRef(pageW);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || lastW.current === pageW) return;
    lastW.current = pageW;
    const { x, y } = anchor.current;
    if (y > 0) el.scrollTop = y * el.scrollHeight - el.clientHeight / 2;
    el.scrollLeft = Math.max(0, x * el.scrollWidth - el.clientWidth / 2);
  }, [pageW]);

  if (failed) return <>{fallback()}</>;
  if (count === null) {
    return <div className="preview-empty"><div className="preview-empty-hint">Opening PDF…</div></div>;
  }

  const ids = Array.from({ length: count }, (_, i) => i);
  return (
    <div className="pdf-pages-wrap">
      <div ref={scrollRef} className="pdf-pages" onScroll={onScroll} onCopy={onCopy} tabIndex={-1}>
        <div className="pdf-pages-col" style={{ width: pageW + 2 * GAP, padding: GAP, gap: GAP }}>
          {ids.map(i => {
            const r = pages[i];
            const h = Math.round(pageW * (r ? r.h / r.w : aspect));
            const t = texts[i];
            return (
              <div
                key={i}
                className="pdf-page"
                data-page={i}
                style={{ width: pageW, height: h }}
                ref={el => { if (el) observer.current?.observe(el); }}
              >
                {r && <img src={r.url} alt={`Page ${i + 1}`} draggable={false} />}
                {t && <PdfTextLayer text={t} scale={pageW / t.w} />}
              </div>
            );
          })}
        </div>
      </div>
      {count > 1 && <div className="pdf-page-pill" aria-live="polite">{current + 1} / {count}</div>}
    </div>
  );
}
