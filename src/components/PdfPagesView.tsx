import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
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
 * Pages render only as they scroll into view. A PDF PDFKit can't open
 * (password-protected, damaged) falls back to `fallback` — the system viewer.
 */

const GAP = 14;           // between pages, and round the column
const MAX_PX = 2400;      // the command's own cap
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
  const [visible, setVisible] = useState<Set<number>>(() => new Set([0, 1]));
  const [current, setCurrent] = useState(0);

  // Page count (and whether PDFKit can read it at all).
  useEffect(() => {
    let live = true;
    setCount(null);
    setFailed(false);
    setPages({});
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
      <div ref={scrollRef} className="pdf-pages" onScroll={onScroll} tabIndex={-1}>
        <div className="pdf-pages-col" style={{ width: pageW + 2 * GAP, padding: GAP, gap: GAP }}>
          {ids.map(i => {
            const r = pages[i];
            const h = Math.round(pageW * (r ? r.h / r.w : aspect));
            return (
              <div
                key={i}
                className="pdf-page"
                data-page={i}
                style={{ width: pageW, height: h }}
                ref={el => { if (el) observer.current?.observe(el); }}
              >
                {r && <img src={r.url} alt={`Page ${i + 1}`} draggable={false} />}
              </div>
            );
          })}
        </div>
      </div>
      {count > 1 && <div className="pdf-page-pill" aria-live="polite">{current + 1} / {count}</div>}
    </div>
  );
}
