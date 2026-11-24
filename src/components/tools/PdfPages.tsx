import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { formatPages, parsePages } from './pages';
import '../../styles/pages.css';

// ── Thumbnails ──────────────────────────────────────────────

export interface Thumb { url: string; w: number; h: number }

// Rendered pages, shared by every dialog for the session. Keys are
// path#page@width; old entries fall out once the map grows large.
const cache = new Map<string, Promise<Thumb>>();
const queue: (() => void)[] = [];
let running = 0;
const MAX_PARALLEL = 3;

function pump() {
  while (running < MAX_PARALLEL && queue.length) {
    running++;
    queue.shift()!();
  }
}

export function loadThumb(path: string, page: number, width: number): Promise<Thumb> {
  const key = `${path}#${page}@${width}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const p = new Promise<Thumb>((resolve, reject) => {
    queue.push(() => {
      invoke<[string, number, number]>('pdf_page_image', { path, page, width })
        .then(([url, w, h]) => resolve({ url, w, h }), reject)
        .finally(() => { running--; pump(); });
    });
    pump();
  });
  p.catch(() => cache.delete(key));
  cache.set(key, p);
  if (cache.size > 600) cache.delete(cache.keys().next().value!);
  return p;
}

/** Forget cached renders of `path` (after it was rewritten). */
export function forgetThumbs(path: string) {
  for (const k of [...cache.keys()]) if (k.startsWith(`${path}#`)) cache.delete(k);
}

/** Thumbnail pixel width for a CSS width, sharp on Retina. */
const px = (css: number) => Math.round(css * Math.min(2, window.devicePixelRatio || 1) / 40) * 40;

/** Page image once it scrolls into view (or immediately with `eager`). */
export function usePageThumb(path: string, page: number, cssWidth: number, eager = false) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(eager);
  const [thumb, setThumb] = useState<Thumb | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (visible || !ref.current) return;
    const io = new IntersectionObserver(es => {
      if (es.some(e => e.isIntersecting)) { setVisible(true); io.disconnect(); }
    }, { rootMargin: '200px' });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [visible]);
  useEffect(() => {
    if (!visible) return;
    let live = true;
    setFailed(false);
    loadThumb(path, page, px(cssWidth)).then(t => { if (live) setThumb(t); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [visible, path, page, cssWidth]);
  return { ref, thumb, failed };
}

/**
 * A page picture at `width` CSS px, turned by `rotate` degrees (the box
 * swaps its aspect for 90/270). Shows a paper-coloured placeholder until
 * the render arrives.
 */
export function PageImage({ path, page, width, rotate = 0, eager, aspect }: {
  path: string; page: number; width: number; rotate?: number; eager?: boolean;
  /** Height ÷ width guess until the page is measured. */
  aspect?: number;
}) {
  const { ref, thumb, failed } = usePageThumb(path, page, width, eager);
  const r = ((rotate % 360) + 360) % 360;
  const turned = r === 90 || r === 270;
  const a = thumb ? thumb.h / thumb.w : aspect ?? 1.294;
  const boxAspect = turned ? 1 / a : a;
  return (
    <div ref={ref} className="pg-img" style={{ width, height: Math.round(width * boxAspect) }}>
      {thumb ? (
        <img
          src={thumb.url}
          alt=""
          draggable={false}
          style={turned
            ? { width: `${boxAspect * 100}%`, height: `${100 / boxAspect}%`, transform: `translate(-50%, -50%) rotate(${r}deg)` }
            : { width: '100%', height: '100%', transform: `translate(-50%, -50%) rotate(${r}deg)` }}
        />
      ) : failed ? <span className="pg-img-err">Can't show</span> : <span className="pg-img-wait" />}
    </div>
  );
}

// ── Picker ──────────────────────────────────────────────────

const CHECK = (
  <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M1.5 5.2l2.3 2.3 4.7-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
);
const ZOOM = (
  <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><circle cx="5" cy="5" r="3.6" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M7.7 7.7L11 11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
);

/** Selection presets + the typed-range box that mirrors the grid. */
export function PageSelectBar({ count, value, onChange, label = 'Pages' }: {
  count: number; value: Set<number>; onChange: (s: Set<number>) => void; label?: string;
}) {
  const [text, setText] = useState(() => formatPages(value));
  const [err, setErr] = useState<string | null>(null);
  const editing = useRef(false);
  useEffect(() => { if (!editing.current) { setText(formatPages(value)); setErr(null); } }, [value]);
  const all = () => new Set(Array.from({ length: count }, (_, i) => i));
  const pick = (f: (i: number) => boolean) => onChange(new Set(Array.from({ length: count }, (_, i) => i).filter(f)));
  const commit = (t: string) => {
    try { onChange(new Set(parsePages(t, count))); setErr(null); } catch (e) { setErr((e as Error).message); }
  };
  return (
    <div className="pg-bar">
      <div className="pg-presets" role="group" aria-label="Select pages">
        <button className="chip" onClick={() => onChange(all())}>All</button>
        <button className="chip" onClick={() => onChange(new Set())}>None</button>
        {count > 2 && <button className="chip" onClick={() => pick(i => i % 2 === 0)}>Odd</button>}
        {count > 2 && <button className="chip" onClick={() => pick(i => i % 2 === 1)}>Even</button>}
        <button className="chip" onClick={() => pick(i => !value.has(i))}>Invert</button>
      </div>
      <label className={`pg-range${err ? ' invalid' : ''}`}>
        <span>{label}</span>
        <input
          className="modal-input"
          value={text}
          placeholder="e.g. 1-3, 5, 8-"
          spellCheck={false}
          aria-invalid={!!err}
          onFocus={() => { editing.current = true; }}
          onBlur={() => { editing.current = false; commit(text); }}
          onChange={e => { setText(e.target.value); try { onChange(new Set(parsePages(e.target.value, count))); setErr(null); } catch (x) { setErr((x as Error).message); } }}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commit(text); } }}
        />
      </label>
      <span className={`pg-count${err ? ' invalid' : ''}`} aria-live="polite">
        {err ?? `${value.size} of ${count} selected`}
      </span>
    </div>
  );
}

/**
 * Pick pages from thumbnails. Click toggles, Shift-click selects a run,
 * dragging across pages paints them, arrow keys + Space work, ⌘A selects
 * all. The magnifier opens a large view (← → to flip, Space to toggle).
 */
export function PagePicker({ path, count, value, onChange, thumb = 92, single, maxHeight, bar = true, label }: {
  path: string;
  count: number;
  value: Set<number>;
  onChange: (s: Set<number>) => void;
  thumb?: number;
  /** One page at a time (radio behaviour). */
  single?: boolean;
  maxHeight?: number | string;
  bar?: boolean;
  label?: string;
}) {
  const [focus, setFocus] = useState(() => (value.size ? Math.min(...value) : 0));
  const [zoom, setZoom] = useState<number | null>(null);
  const anchor = useRef<number | null>(null);
  const paint = useRef<boolean | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const valRef = useRef(value);
  valRef.current = value;

  const set = useCallback((i: number, on: boolean, base = valRef.current) => {
    if (single) { if (on) onChange(new Set([i])); return; }
    const n = new Set(base);
    if (on) n.add(i); else n.delete(i);
    onChange(n);
  }, [onChange, single]);

  const range = (a: number, b: number, on: boolean) => {
    const n = new Set(valRef.current);
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) { if (on) n.add(i); else n.delete(i); }
    onChange(n);
  };

  const cols = () => {
    const g = grid.current;
    if (!g || g.children.length < 2) return 1;
    const top = (g.children[0] as HTMLElement).offsetTop;
    let c = 0;
    for (const el of g.children) { if ((el as HTMLElement).offsetTop !== top) break; c++; }
    return Math.max(1, c);
  };

  useLayoutEffect(() => {
    const el = grid.current?.children[focus] as HTMLElement | undefined;
    if (el && grid.current?.contains(document.activeElement)) el.focus({ preventScroll: false });
  }, [focus]);

  useEffect(() => {
    const up = () => { paint.current = null; };
    window.addEventListener('pointerup', up);
    return () => window.removeEventListener('pointerup', up);
  }, []);

  const onKey = (e: React.KeyboardEvent) => {
    const c = cols();
    const move: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -c, ArrowDown: c, Home: -count, End: count };
    if (e.key in move) {
      e.preventDefault();
      const next = Math.max(0, Math.min(count - 1, focus + move[e.key]));
      if (single) set(next, true);
      else if (e.shiftKey) range(anchor.current ?? focus, next, true);
      else anchor.current = next;
      setFocus(next);
    } else if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      set(focus, single ? true : !value.has(focus));
      anchor.current = focus;
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a' && !single) {
      e.preventDefault();
      onChange(new Set(Array.from({ length: count }, (_, i) => i)));
    }
  };

  return (
    <div className="pg-picker">
      {bar && !single && <PageSelectBar count={count} value={value} onChange={onChange} label={label} />}
      <div
        ref={grid}
        className="pg-grid"
        role="listbox"
        aria-multiselectable={!single}
        aria-label={single ? 'Choose a page' : 'Choose pages'}
        style={{ maxHeight, gridTemplateColumns: `repeat(auto-fill, minmax(${thumb + 16}px, 1fr))` }}
        onKeyDown={onKey}
      >
        {Array.from({ length: count }, (_, i) => {
          const on = value.has(i);
          return (
            <div
              key={i}
              role="option"
              aria-selected={on}
              aria-label={`Page ${i + 1}`}
              tabIndex={i === focus ? 0 : -1}
              className={`pg-cell${on ? ' on' : ''}`}
              onPointerDown={e => {
                if (e.button !== 0 || (e.target as HTMLElement).closest('.pg-zoom-btn')) return;
                e.preventDefault();
                (e.currentTarget as HTMLElement).focus();
                setFocus(i);
                if (single) { set(i, true); return; }
                if (e.shiftKey && anchor.current !== null) { range(anchor.current, i, true); return; }
                const next = !on;
                paint.current = next;
                anchor.current = i;
                set(i, next);
              }}
              onPointerEnter={e => {
                if (paint.current === null || !(e.buttons & 1) || single) return;
                set(i, paint.current);
              }}
              onDoubleClick={() => setZoom(i)}
            >
              <div className="pg-frame">
                <PageImage path={path} page={i} width={thumb} />
                {!single && <span className="pg-check" aria-hidden="true">{on && CHECK}</span>}
                <button className="pg-zoom-btn" tabIndex={-1} aria-label={`Look at page ${i + 1}`} title="Look closer"
                  onClick={() => setZoom(i)}>{ZOOM}</button>
              </div>
              <span className="pg-num">{i + 1}</span>
            </div>
          );
        })}
      </div>
      <div className="pg-hint">
        {single ? 'Click a page to choose it.' : 'Click pages to pick them, Shift-click for a run, or drag across.'} Double-click a page, or hover and click the magnifier, to see it bigger.
      </div>
      {zoom !== null && (
        <PageZoom path={path} page={zoom} count={count} index={zoom} onIndex={setZoom} onClose={() => { setFocus(zoom); setZoom(null); }}
          selected={value.has(zoom)} onToggle={() => set(zoom, single ? true : !value.has(zoom))} single={single} />
      )}
    </div>
  );
}

/**
 * Large view of one page over the dialog. ← → flip, Esc closes; Space
 * toggles `onToggle` when given, otherwise closes (like Quick Look).
 */
export function PageZoom({ count, index, onIndex, path, page, rotate = 0, onClose, selected, onToggle, single, label }: {
  count: number; index: number; onIndex: (i: number) => void;
  path: string; page: number; rotate?: number;
  onClose: () => void;
  selected?: boolean; onToggle?: () => void; single?: boolean;
  /** Caption; defaults to "Page n of N". */
  label?: string;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const stop = () => { e.preventDefault(); e.stopPropagation(); };
      if (e.key === 'Escape') { stop(); onClose(); }
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { stop(); onIndex(Math.max(0, index - 1)); }
      else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { stop(); onIndex(Math.min(count - 1, index + 1)); }
      else if (e.key === ' ') { stop(); if (onToggle) onToggle(); else onClose(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [index, count, onIndex, onClose, onToggle]);
  const [w, setW] = useState(520);
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const fit = () => setW(Math.max(200, Math.min(900, el.clientWidth - 80, (el.clientHeight - 90) / 1.414)));
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <div className="pg-zoom" ref={box} data-esc-layer="" onClick={onClose} role="dialog" aria-label={label ?? `Page ${index + 1} of ${count}`}>
      <div className="pg-zoom-page" onClick={e => e.stopPropagation()}>
        <PageImage path={path} page={page} width={Math.round(w)} rotate={rotate} eager />
      </div>
      <div className="pg-zoom-bar" onClick={e => e.stopPropagation()}>
        <button className="btn btn-ghost btn-sm" disabled={index === 0} onClick={() => onIndex(index - 1)} aria-label="Previous page">‹</button>
        <span className="pg-zoom-num">{label ?? `Page ${index + 1} of ${count}`}</span>
        <button className="btn btn-ghost btn-sm" disabled={index >= count - 1} onClick={() => onIndex(index + 1)} aria-label="Next page">›</button>
        {onToggle && (
          <button className={`btn btn-sm ${selected ? 'btn-primary' : 'btn-ghost'}`} onClick={onToggle}>
            {single ? (selected ? 'Chosen' : 'Choose This Page') : selected ? '✓ Selected' : 'Select'}
          </button>
        )}
        <button className="btn btn-ghost btn-sm" onClick={onClose}>Done</button>
      </div>
    </div>
  );
}

/** Page count + size of the first page, for dialogs that need both. */
export function usePdfPages(path: string) {
  const [count, setCount] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    invoke<number>('pdf_page_count', { path }).then(n => { if (live) setCount(n); }, e => { if (live) setErr(String(e)); });
    return () => { live = false; };
  }, [path]);
  return { count, err };
}
