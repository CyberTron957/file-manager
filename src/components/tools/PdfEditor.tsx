import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../../store';
import { Modal, OutName, basename, dirname, outName } from './Modal';
import { PageImage, PageZoom } from './PdfPages';

/**
 * Visual page organizer: drag pages to reorder, rotate / duplicate / delete
 * them, splice in pages from other PDFs, then save a new PDF (or just the
 * selected pages). Opened with several PDFs it's the merge dialog.
 */

/** `copy` marks a page made with Duplicate, so its card can say so. */
interface Item { id: number; path: string; page: number; rotate: number; copy?: boolean }

const SOURCE_COLORS = ['#0a84ff', '#ff9f0a', '#30d158', '#bf5af2', '#ff375f', '#64d2ff', '#ffd60a', '#ac8e68'];

let nextId = 1;
const mk = (path: string, page: number): Item => ({ id: nextId++, path, page, rotate: 0 });

const Icon = {
  rotL: <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 6.5A5 5 0 1 1 4 11" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /><path d="M2.5 2.8v4h4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>,
  rotR: <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M12.5 6.5A5 5 0 1 0 12 11" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /><path d="M13.5 2.8v4h-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>,
  dup: <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><rect x="5" y="5" width="8.5" height="9" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M3 10.5V3.5A1.5 1.5 0 0 1 4.5 2H10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>,
  del: <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 9h5.6l.7-9" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>,
  add: <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 1.8h5l3.5 3.5V14H4z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" /><path d="M8.2 7.5v4.5M6 9.75h4.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>,
  undo: <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 3 2.5 6l3 3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /><path d="M3 6h6.5a4 4 0 0 1 0 8H7" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>,
  redo: <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M10.5 3l3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /><path d="M13 6H6.5a4 4 0 0 0 0 8H9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>,
  rev: <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5v11M4 13.5l-2-2M4 13.5l2-2M12 13.5v-11M12 2.5l-2 2M12 2.5l2 2" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>,
  zoom: <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><circle cx="5" cy="5" r="3.6" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M7.7 7.7L11 11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>,
};

/** Where Edit Pages remembers its thumbnail size (Settings → Tools shows it). */
export const PDF_THUMB_KEY = 'pdf_editor_thumb';
/** Edit Pages' thumbnail size slider bounds. */
export const PDF_THUMB_MIN = 72;
export const PDF_THUMB_MAX = 220;

export function PdfEditor({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const merge = paths.length > 1;
  const recordOutputs = useAppStore(s => s.recordOutputs);
  const addToast = useAppStore(s => s.addToast);

  const [sources, setSources] = useState<string[]>(paths);
  const [items, setItems] = useState<Item[] | null>(null);
  const [initial, setInitial] = useState<string>('');
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [focus, setFocus] = useState(0);
  const [size, setSize] = useState(() => { try { return Number(localStorage.getItem(PDF_THUMB_KEY)) || 112; } catch { return 112; } });
  const [zoom, setZoom] = useState<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const hist = useRef<{ past: Item[][]; future: Item[][] }>({ past: [], future: [] });
  const [, bump] = useState(0);
  const anchor = useRef<number | null>(null);
  const grid = useRef<HTMLDivElement>(null);

  // Load every source's pages.
  useEffect(() => {
    let live = true;
    Promise.all(paths.map(p => invoke<number>('pdf_page_count', { path: p }).then(n => ({ p, n }))))
      .then(list => {
        if (!live) return;
        const all = list.flatMap(({ p, n }) => Array.from({ length: n }, (_, i) => mk(p, i)));
        setItems(all);
        setInitial(sig(all));
      })
      .catch(e => { if (live) setErr(String(e)); });
    return () => { live = false; };
  }, [paths]);

  useEffect(() => { try { localStorage.setItem(PDF_THUMB_KEY, String(size)); } catch { /* storage off */ } }, [size]);

  const list = items ?? [];
  const colorOf = useCallback((p: string) => SOURCE_COLORS[Math.max(0, sources.indexOf(p)) % SOURCE_COLORS.length], [sources]);

  /** Apply an edit, keeping history. */
  const edit = useCallback((next: Item[], nextSel?: Set<number>) => {
    if (!items) return;
    hist.current.past.push(items);
    if (hist.current.past.length > 100) hist.current.past.shift();
    hist.current.future = [];
    setItems(next);
    if (nextSel) setSel(nextSel);
    bump(n => n + 1);
  }, [items]);

  const undo = () => {
    const prev = hist.current.past.pop();
    if (!prev || !items) return;
    hist.current.future.push(items);
    setItems(prev);
    setSel(s => new Set([...s].filter(id => prev.some(i => i.id === id))));
    bump(n => n + 1);
  };
  const redo = () => {
    const nx = hist.current.future.pop();
    if (!nx || !items) return;
    hist.current.past.push(items);
    setItems(nx);
    bump(n => n + 1);
  };

  // The pages an action applies to: the selection, else the focused page.
  const targets = (): Set<number> => {
    if (sel.size) return sel;
    const f = list[focus];
    return f ? new Set([f.id]) : new Set();
  };

  const rotate = (deg: number, only?: number) => {
    const t = only !== undefined ? new Set([only]) : targets();
    if (!t.size) return;
    edit(list.map(i => (t.has(i.id) ? { ...i, rotate: (((i.rotate + deg) % 360) + 360) % 360 } : i)));
  };
  const remove = (only?: number) => {
    const t = only !== undefined ? new Set([only]) : targets();
    if (!t.size) return;
    const next = list.filter(i => !t.has(i.id));
    edit(next, new Set());
    setFocus(f => Math.min(f, Math.max(0, next.length - 1)));
  };
  const duplicate = (only?: number) => {
    const t = only !== undefined ? new Set([only]) : targets();
    if (!t.size) return;
    const next: Item[] = [];
    const fresh = new Set<number>();
    for (const i of list) {
      next.push(i);
      if (t.has(i.id)) { const c = { ...i, id: nextId++, copy: true }; next.push(c); fresh.add(c.id); }
    }
    edit(next, fresh);
  };
  const reverse = () => {
    const t = sel.size > 1 ? sel : null;
    if (!t) { edit([...list].reverse()); return; }
    // Reverse just the selected pages among their own slots.
    const picked = list.filter(i => t.has(i.id)).reverse();
    let k = 0;
    edit(list.map(i => (t.has(i.id) ? picked[k++] : i)));
  };
  const moveBy = (delta: number) => {
    const t = targets();
    if (!t.size) return;
    const next = [...list];
    const idxs = next.map((it, i) => (t.has(it.id) ? i : -1)).filter(i => i >= 0);
    if (delta < 0 && idxs[0] === 0) return;
    if (delta > 0 && idxs[idxs.length - 1] === next.length - 1) return;
    const order = delta < 0 ? idxs : [...idxs].reverse();
    for (const i of order) { const j = i + delta; [next[i], next[j]] = [next[j], next[i]]; }
    edit(next);
    setFocus(f => Math.max(0, Math.min(next.length - 1, f + delta)));
  };
  const selectAll = () => setSel(new Set(list.map(i => i.id)));

  const insertPdfs = async () => {
    let picked: string[] | null = null;
    try {
      picked = await invoke<string[] | null>('choose_files', { prompt: 'Choose PDFs to insert', types: ['pdf'], start: dirname(paths[0]), multiple: true });
    } catch (e) { addToast(`Couldn't open the file chooser: ${String(e)}`, 'error'); return; }
    if (!picked?.length) return;
    try {
      const counts = await Promise.all(picked.map(p => invoke<number>('pdf_page_count', { path: p })));
      const added = picked.flatMap((p, k) => Array.from({ length: counts[k] }, (_, i) => mk(p, i)));
      // After the last selected page, else at the end.
      const lastSel = list.reduce((acc, it, i) => (sel.has(it.id) ? i : acc), -1);
      const at = lastSel >= 0 ? lastSel + 1 : list.length;
      setSources(s => [...s, ...picked!.filter(p => !s.includes(p))]);
      edit([...list.slice(0, at), ...added, ...list.slice(at)], new Set(added.map(a => a.id)));
      setFocus(at);
      requestAnimationFrame(() => (grid.current?.children[at] as HTMLElement | undefined)?.scrollIntoView({ block: 'nearest' }));
    } catch (e) { addToast(`Couldn't read that PDF: ${String(e)}`, 'error'); }
  };

  const save = async (onlySelected: boolean) => {
    const pages = (onlySelected ? list.filter(i => sel.has(i.id)) : list)
      .map(i => ({ path: i.path, page: i.page, rotate: i.rotate }));
    if (!pages.length) return;
    const suffix = onlySelected ? 'selected pages' : merge ? 'merged' : 'edited';
    setBusy(onlySelected ? 'extract' : 'save');
    try {
      const out = await invoke<string>('pdf_compose', { pages, base: paths[0], suffix });
      await recordOutputs([out], onlySelected
        ? `Saved ${pages.length} page${pages.length === 1 ? '' : 's'} as "${basename(out)}"`
        : merge ? `Merged into "${basename(out)}"` : `Saved "${basename(out)}"`);
      onClose();
    } catch (e) {
      addToast(`Couldn't save: ${String(e)}`, 'error');
      setBusy(null);
    }
  };

  // ── Selection by pointer + drag to reorder ─────────────────
  const drag = useRef<{ id: number; x: number; y: number; moved: boolean; ids: number[]; wasSel: boolean; mod: boolean } | null>(null);
  const [dragging, setDragging] = useState<{ ids: number[]; x: number; y: number } | null>(null);
  const [drop, setDrop] = useState<{ index: number; left: number; top: number; height: number } | null>(null);
  const dropRef = useRef(drop);
  dropRef.current = drop;

  const clickSelect = (i: number, e: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => {
    const id = list[i].id;
    setFocus(i);
    if (e.shiftKey && anchor.current !== null) {
      const a = Math.min(anchor.current, i), b = Math.max(anchor.current, i);
      const n = new Set(e.metaKey || e.ctrlKey ? sel : []);
      for (let k = a; k <= b; k++) n.add(list[k].id);
      setSel(n);
      return;
    }
    anchor.current = i;
    if (e.metaKey || e.ctrlKey) {
      const n = new Set(sel);
      if (n.has(id)) n.delete(id); else n.add(id);
      setSel(n);
    } else {
      setSel(new Set([id]));
    }
  };

  const computeDrop = (x: number, y: number) => {
    const g = grid.current;
    if (!g) return null;
    const gr = g.getBoundingClientRect();
    const cards = [...g.querySelectorAll<HTMLElement>('.pg-card')];
    if (!cards.length) return null;
    // Nearest card in the pointer's row, then before/after by its centre.
    let best = -1, bestD = Infinity;
    cards.forEach((c, i) => {
      const r = c.getBoundingClientRect();
      const dy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
      const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
      const d = dy * 4 + dx;
      if (d < bestD) { bestD = d; best = i; }
    });
    const r = cards[best].getBoundingClientRect();
    const after = x > r.left + r.width / 2;
    const index = best + (after ? 1 : 0);
    return {
      index,
      left: (after ? r.right + 2 : r.left - 4) - gr.left + g.scrollLeft,
      top: r.top - gr.top + g.scrollTop,
      height: r.height,
    };
  };

  useEffect(() => {
    let scrollTimer: number | null = null;
    let lastY = 0;
    const autoScroll = () => {
      const g = grid.current;
      if (!g || !drag.current?.moved) return;
      const r = g.getBoundingClientRect();
      const edge = 40;
      if (lastY < r.top + edge) g.scrollTop -= Math.ceil((r.top + edge - lastY) / 3);
      else if (lastY > r.bottom - edge) g.scrollTop += Math.ceil((lastY - (r.bottom - edge)) / 3);
      scrollTimer = window.setTimeout(autoScroll, 16);
    };
    const move = (e: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      lastY = e.clientY;
      if (!d.moved) {
        if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) return;
        d.moved = true;
        autoScroll();
      }
      setDragging({ ids: d.ids, x: e.clientX, y: e.clientY });
      setDrop(computeDrop(e.clientX, e.clientY));
    };
    const up = (e: PointerEvent) => {
      const d = drag.current;
      drag.current = null;
      if (scrollTimer) clearTimeout(scrollTimer);
      if (!d) return;
      if (!d.moved) {
        // A plain click on an already-selected page narrows to it on release
        // (so a multi-page drag stays possible on press).
        if (d.wasSel && !d.mod) setSel(new Set([d.id]));
        return;
      }
      // Measure at release: a quick flick can end before a re-render.
      const dp = computeDrop(e.clientX, e.clientY) ?? dropRef.current;
      setDragging(null);
      setDrop(null);
      if (!dp || !items) return;
      const moving = new Set(d.ids);
      const before = items.slice(0, dp.index).filter(i => !moving.has(i.id));
      const after = items.slice(dp.index).filter(i => !moving.has(i.id));
      const moved = items.filter(i => moving.has(i.id));
      const next = [...before, ...moved, ...after];
      if (next.every((it, k) => it.id === items[k].id)) return;
      edit(next, moving);
      setFocus(before.length);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (scrollTimer) clearTimeout(scrollTimer);
    };
  }, [items, edit]);

  // ── Keyboard ───────────────────────────────────────────────
  const cols = () => {
    const g = grid.current;
    const cards = g ? [...g.querySelectorAll<HTMLElement>('.pg-card')] : [];
    if (cards.length < 2) return 1;
    const top = cards[0].offsetTop;
    let c = 0;
    for (const el of cards) { if (el.offsetTop !== top) break; c++; }
    return Math.max(1, c);
  };
  useLayoutEffect(() => {
    if (!grid.current?.contains(document.activeElement)) return;
    grid.current.querySelectorAll<HTMLElement>('.pg-card')[focus]?.focus();
  }, [focus]);

  const onKey = (e: React.KeyboardEvent) => {
    const meta = e.metaKey || e.ctrlKey;
    const k = e.key;
    if (meta && k.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
    if (meta && k.toLowerCase() === 'a') { e.preventDefault(); selectAll(); return; }
    if (meta && k.toLowerCase() === 'd') { e.preventDefault(); duplicate(); return; }
    if (meta && (k === 'ArrowLeft' || k === 'ArrowRight')) { e.preventDefault(); moveBy(k === 'ArrowLeft' ? -1 : 1); return; }
    if (k === 'Delete' || k === 'Backspace') { e.preventDefault(); remove(); return; }
    if (k.toLowerCase() === 'r' && !meta) { e.preventDefault(); rotate(e.shiftKey ? -90 : 90); return; }
    if (k === ' ') { e.preventDefault(); if (list.length) setZoom(focus); return; }
    const c = cols();
    const moves: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -c, ArrowDown: c, Home: -list.length, End: list.length };
    if (k in moves && list.length) {
      e.preventDefault();
      const next = Math.max(0, Math.min(list.length - 1, focus + moves[k]));
      if (e.shiftKey) {
        const a = anchor.current ?? focus;
        const n = new Set<number>();
        for (let i = Math.min(a, next); i <= Math.max(a, next); i++) n.add(list[i].id);
        setSel(n);
      } else {
        anchor.current = next;
        setSel(new Set([list[next].id]));
      }
      setFocus(next);
    }
  };

  const dirty = items !== null && sig(list) !== initial;
  const total = list.length;
  const selCount = sel.size;
  const firstCount = useRef<number>(0);
  if (items && !firstCount.current) firstCount.current = items.length;

  // Closing with unsaved edits asks first (Esc or a stray click outside).
  const [ask, setAsk] = useState(false);
  const confirmClose = () => { if (dirty && !busy) setAsk(true); else onClose(); };
  // Back to the page that had focus, so the keyboard shortcuts work straight away.
  const keepEditing = () => {
    setAsk(false);
    setTimeout(() => grid.current?.querySelectorAll<HTMLElement>('.pg-card')[focus]?.focus(), 0);
  };

  const title = merge ? `Merge ${paths.length} PDFs` : 'Edit Pages';
  const subtitle = merge
    ? `${total} pages — drag to set the order, then Merge`
    : `${basename(paths[0])} · ${total} page${total === 1 ? '' : 's'}${dirty && firstCount.current !== total ? ` (was ${firstCount.current})` : ''}`;

  const zItem = zoom !== null ? list[zoom] : null;

  return (
    <Modal
      title={title}
      subtitle={subtitle}
      onClose={confirmClose}
      size="xl"
      className="pdf-editor"
      note={
        ask ? <b>Discard your changes to the pages?</b> : <>
          {merge ? 'Merge' : 'Save as Copy'} saves <OutName dir={dirname(paths[0])} name={outName(paths[0], merge ? 'merged' : 'edited', 'pdf')} />
          {selCount > 0 && selCount < total
            ? <>; Save {selCount} Selected saves just those as <OutName dir={dirname(paths[0])} name={outName(paths[0], 'selected pages', 'pdf')} />.</>
            : <> next to the original, which isn't changed.</>}
        </>
      }
      footer={ask ? (
        <>
          <button className="btn btn-ghost" onClick={keepEditing} autoFocus>Keep Editing</button>
          <button className="btn btn-primary danger" onClick={onClose}>Discard</button>
        </>
      ) : (
        <>
          {selCount > 0 && selCount < total && (
            <button className="btn btn-ghost" disabled={!!busy} onClick={() => void save(true)}>
              {busy === 'extract' ? 'Saving…' : `Save ${selCount} Selected`}
            </button>
          )}
          <button className="btn btn-ghost" onClick={confirmClose}>Cancel</button>
          <button className="btn btn-primary" disabled={!!busy || !total || (!merge && !dirty)} onClick={() => void save(false)}
            title={!merge && !dirty ? 'Make a change first — drag, rotate or delete pages' : undefined}>
            {busy === 'save' ? 'Saving…' : merge ? 'Merge' : 'Save as Copy'}
          </button>
        </>
      )}
    >
      <div className="pe-bar" role="toolbar" aria-label="Page actions">
        <button className="pe-btn" onClick={() => rotate(-90)} disabled={!total} title="Rotate left (⇧R)" aria-label="Rotate left">{Icon.rotL}<span className="pe-label">Left</span></button>
        <button className="pe-btn" onClick={() => rotate(90)} disabled={!total} title="Rotate right (R)" aria-label="Rotate right">{Icon.rotR}<span className="pe-label">Right</span></button>
        <button className="pe-btn" onClick={() => duplicate()} disabled={!total} title="Duplicate (⌘D)" aria-label="Duplicate">{Icon.dup}<span className="pe-label">Duplicate</span></button>
        <button className="pe-btn danger" onClick={() => remove()} disabled={!total} title="Delete (⌫)" aria-label="Delete">{Icon.del}<span className="pe-label">Delete</span></button>
        <span className="sep" />
        <button className="pe-btn" onClick={() => void insertPdfs()} title="Insert pages from other PDFs after the selection">{Icon.add}Insert PDF…</button>
        <button className="pe-btn" onClick={reverse} disabled={total < 2} title={selCount > 1 ? 'Reverse the selected pages' : 'Reverse all pages'}>{Icon.rev}Reverse</button>
        <span className="sep" />
        <button className="pe-btn" onClick={undo} disabled={!hist.current.past.length} title="Undo (⌘Z)" aria-label="Undo">{Icon.undo}</button>
        <button className="pe-btn" onClick={redo} disabled={!hist.current.future.length} title="Redo (⇧⌘Z)" aria-label="Redo">{Icon.redo}</button>
        <span className="spacer" />
        <span className="pe-sel" aria-live="polite">
          {selCount ? `${selCount} selected` : `${total} pages`}
          {selCount > 0 && <> · <button className="link-btn" onClick={() => setSel(new Set())}>Deselect</button></>}
          {selCount === 0 && total > 0 && <> · <button className="link-btn" onClick={selectAll}>Select all</button></>}
        </span>
        <label className="pe-size" title="Thumbnail size">
          <svg width="10" height="12" viewBox="0 0 10 12" aria-hidden="true"><rect x="1" y="1" width="8" height="10" rx="1" fill="none" stroke="currentColor" /></svg>
          <input type="range" min={PDF_THUMB_MIN} max={PDF_THUMB_MAX} step={4} value={size} onChange={e => setSize(Number(e.target.value))} aria-label="Thumbnail size" />
          <svg width="14" height="16" viewBox="0 0 14 16" aria-hidden="true"><rect x="1" y="1" width="12" height="14" rx="1.5" fill="none" stroke="currentColor" /></svg>
        </label>
      </div>
      {sources.length > 1 && (
        <div className="pe-sources">
          {sources.map(s => (
            <span key={s} className="pe-source" title={s}>
              <span className="pg-src-dot" style={{ background: colorOf(s) }} />
              <span>{basename(s)}</span>
            </span>
          ))}
        </div>
      )}
      <div
        ref={grid}
        className={`pe-grid${dragging ? ' is-dragging' : ''}`}
        role="listbox"
        aria-multiselectable="true"
        aria-label="Pages — drag to reorder"
        tabIndex={-1}
        style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${size + 22}px, 1fr))`, position: 'relative' }}
        onKeyDown={onKey}
        onPointerDown={e => { if (e.target === e.currentTarget) setSel(new Set()); }}
      >
        {err && <div className="pe-empty">Couldn't open: {err}</div>}
        {!items && !err && <div className="pe-empty">Reading pages…</div>}
        {items && !total && <div className="pe-empty">No pages left. Undo (⌘Z) or Insert PDF… to add some.</div>}
        {list.map((it, i) => {
          const on = sel.has(it.id);
          return (
            <div
              key={it.id}
              className={`pg-card${on ? ' on' : ''}${dragging?.ids.includes(it.id) ? ' dragging' : ''}`}
              role="option"
              aria-selected={on}
              aria-label={`Page ${i + 1}${it.copy ? `, a copy of page ${it.page + 1}` : ''}${sources.length > 1 ? ` of ${basename(it.path)}` : !it.copy && it.page !== i ? `, was page ${it.page + 1}` : ''}${it.rotate ? `, rotated ${it.rotate}°` : ''}`}
              tabIndex={i === focus ? 0 : -1}
              onPointerDown={e => {
                if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
                e.preventDefault();
                (e.currentTarget as HTMLElement).focus();
                const wasSel = on;
                const mod = e.shiftKey || e.metaKey || e.ctrlKey;
                if (!wasSel || mod) clickSelect(i, e);
                else setFocus(i);
                // Drag the whole selection when pressing on a selected page;
                // modifier clicks only change the selection.
                if (mod) return;
                const ids = wasSel ? list.filter(x => sel.has(x.id)).map(x => x.id) : [it.id];
                drag.current = { id: it.id, x: e.clientX, y: e.clientY, moved: false, ids, wasSel, mod };
              }}
              onDoubleClick={() => setZoom(i)}
            >
              <div className="pg-frame">
                <PageImage path={it.path} page={it.page} width={size} rotate={it.rotate} />
                {it.rotate !== 0 && <span className="pg-rot-badge">{it.rotate}°</span>}
                <button className="pg-zoom-btn" tabIndex={-1} aria-label={`Look at page ${i + 1}`} title="Look closer (Space)" onClick={() => setZoom(i)}>{Icon.zoom}</button>
              </div>
              <div className="pg-card-tools">
                <button tabIndex={-1} aria-label="Rotate left" title="Rotate left" onClick={() => rotate(-90, it.id)}>{Icon.rotL}</button>
                <button tabIndex={-1} aria-label="Rotate right" title="Rotate right" onClick={() => rotate(90, it.id)}>{Icon.rotR}</button>
                <button tabIndex={-1} aria-label="Duplicate" title="Duplicate" onClick={() => duplicate(it.id)}>{Icon.dup}</button>
                <button tabIndex={-1} aria-label="Delete" title="Delete" onClick={() => remove(it.id)}>{Icon.del}</button>
              </div>
              <span className="pg-num">
                {sources.length > 1 && <span className="pg-src-dot" style={{ background: colorOf(it.path) }} />}
                {i + 1}
                {(it.copy || sources.length > 1 || it.page !== i) && <span className="pg-was">{it.copy ? `copy of ${sources.length > 1 ? 'p' : ''}${it.page + 1}` : sources.length > 1 ? `p${it.page + 1}` : `was ${it.page + 1}`}</span>}
              </span>
            </div>
          );
        })}
        {drop && dragging && <div className="pe-caret" style={{ left: drop.left, top: drop.top, height: drop.height }} />}
      </div>
      {dragging && (() => {
        const first = list.find(x => x.id === dragging.ids[0]);
        return first ? (
          <div className="pe-ghost" style={{ left: dragging.x, top: dragging.y }}>
            <PageImage path={first.path} page={first.page} width={Math.min(90, size)} rotate={first.rotate} />
            {dragging.ids.length > 1 && <span className="pg-count-badge">{dragging.ids.length}</span>}
          </div>
        ) : null;
      })()}
      {zItem && zoom !== null && (
        <PageZoom
          count={total}
          index={zoom}
          onIndex={i => { setZoom(i); setFocus(i); }}
          path={zItem.path}
          page={zItem.page}
          rotate={zItem.rotate}
          onClose={() => { setFocus(zoom); setZoom(null); }}
          label={`Page ${zoom + 1} of ${total}${sources.length > 1 ? ` · ${basename(zItem.path)} p${zItem.page + 1}` : ''}`}
        />
      )}
    </Modal>
  );
}

const sig = (l: Item[]) => l.map(i => `${i.path}|${i.page}|${i.rotate}`).join(',');
