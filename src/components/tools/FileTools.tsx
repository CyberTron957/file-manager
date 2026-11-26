import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../../store';
import { formatSize, getFileType } from '../../utils';
import type { FileEntry, ItemInfo } from '../../types';
import { FileIcon } from '../FileIcon';
import { Field, Modal, OutName, PasswordInput, PasswordMeter, Stepper, basename, dirname, extOf, shortDir, useFreeName } from './Modal';

/**
 * File and folder dialogs: what's using space, large & old files, sort into
 * folders / flatten, compare & sync two folders, split a big file, change
 * dates, encrypted disk image. Plus Finder tags and Copy Path for menus.
 */

const rel = (root: string, p: string) => (p.startsWith(`${root}/`) ? p.slice(root.length + 1) : basename(p));
/** "a/b" for "a/b/c.txt"; "" when there's no folder part. */
const parentOf = (r: string) => { const i = r.lastIndexOf('/'); return i > 0 ? r.slice(0, i) : ''; };
const size = (n: number) => formatSize(n, false);
const plural = (n: number, word: string, many = `${word}s`) => `${n.toLocaleString()} ${n === 1 ? word : many}`;
const kindOf = (name: string, isDir = false) => getFileType({ is_dir: isDir, ext: extOf(name) } as FileEntry);

/** "3 months ago" from seconds since the epoch. */
export function ago(secs: number, now = Date.now() / 1000): string {
  if (!secs) return '—';
  const days = (now - secs) / 86_400;
  if (days < 1) return 'today';
  if (days < 2) return 'yesterday';
  if (days < 31) return `${Math.floor(days)} days ago`;
  if (days < 365) { const m = Math.floor(days / 30.44); return `${m} month${m > 1 ? 's' : ''} ago`; }
  const y = Math.floor(days / 365.25);
  return `${y} year${y > 1 ? 's' : ''} ago`;
}

/** Size, dates etc. of a file, from the listing when it's there, else asked for. */
function useItemInfo(path: string): ItemInfo | null {
  const listed = useAppStore(s => s.entries.find(e => e.path === path));
  const [info, setInfo] = useState<ItemInfo | null>(null);
  useEffect(() => {
    if (listed) return;
    let dead = false;
    invoke<ItemInfo>('get_item_info', { path }).then(i => { if (!dead) setInfo(i); }).catch(() => {});
    return () => { dead = true; };
  }, [path, listed]);
  return (listed as unknown as ItemInfo | undefined) ?? info;
}

function ErrorCard({ text }: { text: string }) {
  return (
    <div className="validate-card bad">
      <span className="validate-icon" aria-hidden="true">!</span>
      <div><b>Something went wrong</b><div className="tool-hint">{text}</div></div>
    </div>
  );
}

function Loading({ text }: { text: string }) {
  return <div className="ft-loading"><div className="spinner" />{text}</div>;
}

// ── Space usage ─────────────────────────────────────────────

interface UsageItem { path: string; name: string; is_dir: boolean; size: number; files: number }

/** The biggest few get a colour in the bar; the rest share grey. */
const SEG_COLORS = ['#0a84ff', '#30d158', '#ff9f0a', '#bf5af2', '#ff375f', '#64d2ff'];

export function SpaceUsageModal({ dir, onClose }: { dir: string; onClose: () => void }) {
  const { trashPaths, revealPath } = useAppStore();
  const [stack, setStack] = useState<string[]>([dir]);
  const [items, setItems] = useState<UsageItem[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  // Going back up is instant: each folder is measured once until Rescan.
  const cache = useRef(new Map<string, UsageItem[]>());
  const current = stack[stack.length - 1];

  useEffect(() => {
    const hit = cache.current.get(current);
    setErr(null);
    if (hit) { setItems(hit); return; }
    let dead = false;
    setItems(null);
    invoke<UsageItem[]>('space_usage', { path: current })
      .then(r => {
        const sorted = [...r].sort((a, b) => b.size - a.size);
        cache.current.set(current, sorted);
        if (!dead) setItems(sorted);
      })
      .catch(e => { if (!dead) setErr(String(e)); });
    return () => { dead = true; };
  }, [current, tick]);

  const total = (items ?? []).reduce((a, i) => a + i.size, 0);
  const files = (items ?? []).reduce((a, i) => a + i.files, 0);
  const max = items?.[0]?.size || 1;
  // Colour the items that are at least 2% of the folder, up to six.
  const colors = new Map<string, string>();
  for (const it of items ?? []) {
    if (colors.size >= SEG_COLORS.length || !total || it.size / total < 0.02) break;
    colors.set(it.path, SEG_COLORS[colors.size]);
  }
  const rest = total - (items ?? []).filter(i => colors.has(i.path)).reduce((a, i) => a + i.size, 0);

  const open = (it: UsageItem) => { if (it.is_dir) setStack([...stack, it.path]); };
  const trash = async (it: UsageItem) => {
    if (!(await trashPaths([it.path]))) return;
    const left = (items ?? []).filter(i => i.path !== it.path);
    // Every folder above this one is now smaller: measure them again later.
    cache.current.clear();
    cache.current.set(current, left);
    setItems(left);
  };
  const rescan = () => { cache.current.clear(); setTick(t => t + 1); };

  return (
    <Modal title="What's Using Space" subtitle={current} onClose={onClose} size="lg" className="ft-modal"
      note="Click a folder to look inside. Anything you trash can be put back from the Trash."
      footer={<>
        <button className="btn btn-ghost" onClick={rescan}>Rescan</button>
        <button className="btn btn-primary" onClick={onClose}>Done</button>
      </>}>
      <div className="su-crumbs">
        <button className="su-back" disabled={stack.length < 2} onClick={() => setStack(stack.slice(0, -1))} aria-label="Back" title="Back">
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M7.5 2.5L4 6l3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
        {stack.map((p, i) => (
          <span key={p} className="su-crumb-wrap">
            {i > 0 && <span className="su-sep">›</span>}
            <button className="su-crumb" disabled={i === stack.length - 1} onClick={() => setStack(stack.slice(0, i + 1))}>
              {basename(p) || p}
            </button>
          </span>
        ))}
      </div>

      {err ? (
        <ErrorCard text={err} />
      ) : !items ? (
        <Loading text={`Measuring “${basename(current)}”… big folders take a moment.`} />
      ) : items.length === 0 ? (
        <div className="ft-empty">This folder is empty.</div>
      ) : (
        <>
          <div className="su-summary">
            <div className="su-total"><b>{size(total)}</b><span>{plural(files, 'file')} in {plural(items.length, 'item')}</span></div>
            <div className="su-bar" role="img" aria-label="Share of space by item">
              {items.filter(i => colors.has(i.path)).map(i => (
                <span key={i.path} className={hover === i.path ? 'hot' : ''} title={`${i.name} — ${size(i.size)}`}
                  style={{ flexGrow: i.size, background: colors.get(i.path) }}
                  onMouseEnter={() => setHover(i.path)} onMouseLeave={() => setHover(null)} onClick={() => open(i)} />
              ))}
              {rest > 0 && <span className="su-rest" style={{ flexGrow: rest }} title={`Everything else — ${size(rest)}`} />}
            </div>
          </div>
          <div className="ft-list su-list">
            {items.map(it => {
              const pct = total ? (it.size / total) * 100 : 0;
              return (
                <div key={it.path} className={`su-row${it.is_dir ? ' is-dir' : ''}${hover === it.path ? ' hot' : ''}`}
                  role={it.is_dir ? 'button' : undefined} tabIndex={it.is_dir ? 0 : undefined}
                  onClick={() => open(it)} onKeyDown={e => { if (e.key === 'Enter') open(it); }}
                  onMouseEnter={() => setHover(it.path)} onMouseLeave={() => setHover(null)}
                  title={it.is_dir ? `Look inside “${it.name}”` : it.path}>
                  <span className="su-dot" style={{ background: colors.get(it.path) ?? 'transparent' }} />
                  <FileIcon type={kindOf(it.name, it.is_dir)} size={18} />
                  <span className="su-name">
                    <span>{it.name}</span>
                    {it.is_dir && <small>{plural(it.files, 'file')}</small>}
                  </span>
                  <span className="su-meter"><i style={{ width: `${Math.max(1, (it.size / max) * 100)}%`, background: colors.get(it.path) }} /></span>
                  <span className="su-size">{size(it.size)}</span>
                  <span className="su-pct">{pct >= 1 ? `${Math.round(pct)}%` : pct > 0 ? '<1%' : ''}</span>
                  <span className="ft-actions" onClick={e => e.stopPropagation()}>
                    <button className="btn btn-ghost btn-sm" onClick={() => { onClose(); void revealPath(it.path); }}>Show</button>
                    <button className="btn btn-ghost btn-sm danger" onClick={() => void trash(it)}>Trash</button>
                  </span>
                  <span className="su-chev" aria-hidden="true">{it.is_dir ? '›' : ''}</span>
                </div>
              );
            })}
          </div>
        </>
      )}
    </Modal>
  );
}

// ── Large & old files ───────────────────────────────────────

interface FoundFile { path: string; size: number; modified: number; accessed: number }

export const MIN_SIZES: [number, string][] = [[10, '10 MB'], [50, '50 MB'], [100, '100 MB'], [500, '500 MB'], [1000, '1 GB'], [5000, '5 GB']];
export const AGES: [number, string][] = [[0, 'Any time'], [30, '1 month'], [90, '3 months'], [180, '6 months'], [365, '1 year'], [730, '2 years']];
/** Where Large & Old remembers its last filters (Settings → Tools shows them). */
export const LARGE_OLD_MIN_KEY = 'largeold_min';
export const LARGE_OLD_AGE_KEY = 'largeold_age';
const LIMIT = 500;

export function LargeOldModal({ dir, onClose }: { dir: string; onClose: () => void }) {
  const { trashPaths, revealPath } = useAppStore();
  // The last filters used come back next time (a per-viewer convenience).
  const saved = (k: string, d: number) => { try { const v = Number(localStorage.getItem(k)); return Number.isFinite(v) && localStorage.getItem(k) !== null ? v : d; } catch { return d; } };
  const [minMb, setMinMbState] = useState(() => saved(LARGE_OLD_MIN_KEY, 100));
  const [age, setAgeState] = useState(() => saved(LARGE_OLD_AGE_KEY, 0));
  const setMinMb = (v: number) => { setMinMbState(v); try { localStorage.setItem(LARGE_OLD_MIN_KEY, String(v)); } catch { /* private mode */ } };
  const setAge = (v: number) => { setAgeState(v); try { localStorage.setItem(LARGE_OLD_AGE_KEY, String(v)); } catch { /* private mode */ } };
  const [found, setFound] = useState<FoundFile[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const seq = useRef(0);

  // Search again whenever a filter changes; only the latest answer counts.
  useEffect(() => {
    const n = ++seq.current;
    setFound(null);
    setErr(null);
    invoke<FoundFile[]>('find_large_old', { path: dir, minMb, olderThanDays: age, limit: LIMIT })
      .then(r => { if (n === seq.current) { setFound(r); setPicked(new Set()); } })
      .catch(e => { if (n === seq.current) setErr(String(e)); });
  }, [dir, minMb, age]);

  const toggle = (p: string) => setPicked(s => {
    const next = new Set(s);
    if (next.has(p)) next.delete(p); else next.add(p);
    return next;
  });
  const list = found ?? [];
  const allOn = list.length > 0 && list.every(f => picked.has(f.path));
  const pickedSize = list.filter(f => picked.has(f.path)).reduce((a, f) => a + f.size, 0);
  const totalSize = list.reduce((a, f) => a + f.size, 0);

  const trash = async () => {
    setBusy(true);
    if (await trashPaths([...picked])) {
      setFound(l => l?.filter(f => !picked.has(f.path)) ?? null);
      setPicked(new Set());
    }
    setBusy(false);
  };

  return (
    <Modal title="Large & Old Files" subtitle={`In “${basename(dir)}” and its subfolders`} onClose={onClose} size="lg" className="ft-modal"
      note={picked.size
        ? <><b>{plural(picked.size, 'file')} · {size(pickedSize)}</b> will go to the Trash, so you can still put them back.</>
        // Nothing found means nothing to tick: the empty card says what to try.
        : list.length ? 'Tick the files you no longer need. The biggest are at the top.' : undefined}
      footer={<>
        <button className="btn btn-ghost" onClick={onClose}>Done</button>
        <button className="btn btn-primary danger" disabled={busy || picked.size === 0} onClick={() => void trash()}>
          {busy ? 'Moving…' : picked.size ? `Move ${picked.size} to Trash` : 'Move to Trash'}
        </button>
      </>}>
      <div className="lo-filters">
        <div className="lo-filter">
          <span className="lo-label">Bigger than</span>
          <div className="chip-row" role="radiogroup" aria-label="Bigger than">
            {MIN_SIZES.map(([n, l]) => (
              <button key={n} role="radio" aria-checked={minMb === n} className={`chip${minMb === n ? ' active' : ''}`} onClick={() => setMinMb(n)}>{l}</button>
            ))}
          </div>
        </div>
        <div className="lo-filter">
          <span className="lo-label">Not changed for</span>
          <div className="chip-row" role="radiogroup" aria-label="Not changed for">
            {AGES.map(([n, l]) => (
              <button key={n} role="radio" aria-checked={age === n} className={`chip${age === n ? ' active' : ''}`} onClick={() => setAge(n)}>{n ? l : 'Any time'}</button>
            ))}
          </div>
        </div>
      </div>

      {err ? (
        <ErrorCard text={err} />
      ) : !found ? (
        <Loading text="Looking through every subfolder…" />
      ) : found.length === 0 ? (
        <div className="ft-empty">
          Nothing bigger than {MIN_SIZES.find(([n]) => n === minMb)?.[1]}{age ? ` that's been left alone for ${AGES.find(([n]) => n === age)?.[1]}` : ''}.
          <span>{minMb > MIN_SIZES[0][0] ? `Try a smaller size${age ? ' or a shorter time' : ''}.` : age ? 'Try a shorter time.' : 'This folder has no big files.'}</span>
        </div>
      ) : (
        <div className="ft-list lo-list">
          <label className="lo-head">
            <input type="checkbox" checked={allOn} onChange={() => setPicked(allOn ? new Set() : new Set(list.map(f => f.path)))} />
            <span>{plural(list.length, 'file')} · {size(totalSize)}{list.length >= LIMIT ? ` (the ${LIMIT} biggest)` : ''}</span>
            <span className="lo-col">Last changed</span>
            <span className="lo-col lo-col-size">Size</span>
          </label>
          {list.map(f => (
            <label key={f.path} className={`lo-row${picked.has(f.path) ? ' on' : ''}`} title={f.path}>
              <input type="checkbox" checked={picked.has(f.path)} onChange={() => toggle(f.path)} />
              <FileIcon type={kindOf(f.path)} size={20} />
              <span className="lo-name">
                <span>{basename(f.path)}</span>
                <small>{[basename(dir), parentOf(rel(dir, f.path))].filter(Boolean).join('/')}</small>
              </span>
              <span className="ft-actions" onClick={e => e.preventDefault()}>
                <button className="btn btn-ghost btn-sm" onClick={() => { onClose(); void revealPath(f.path); }}>Show</button>
              </span>
              <span className="lo-date" title={new Date(f.modified * 1000).toLocaleString()}>{ago(f.modified)}</span>
              <span className="lo-size">{size(f.size)}</span>
            </label>
          ))}
        </div>
      )}
    </Modal>
  );
}

// ── Sort into folders / flatten ─────────────────────────────

type OrganizeMode = 'type' | 'ext' | 'month' | 'year' | 'flatten';
const ORGANIZE: readonly { mode: OrganizeMode; title: string; desc: string }[] = [
  { mode: 'type', title: 'By kind', desc: 'Images, Documents, Videos, Music, Archives — one folder each.' },
  { mode: 'ext', title: 'By extension', desc: 'One folder per file type: PDF, JPG, ZIP…' },
  { mode: 'month', title: 'By month', desc: 'Folders like “2024-07”, from when each file last changed.' },
  { mode: 'year', title: 'By year', desc: 'Folders like “2024”, from when each file last changed.' },
  { mode: 'flatten', title: 'Flatten', desc: 'Pull every file out of the subfolders, then remove the empty folders.' },
];

export function OrganizeModal({ dir, initial, onClose }: { dir: string; initial?: OrganizeMode; onClose: () => void }) {
  const { addToast, refresh, refreshJournal } = useAppStore();
  const [mode, setMode] = useState<OrganizeMode>(initial ?? 'type');
  const [moves, setMoves] = useState<[string, string][] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const flatten = mode === 'flatten';

  useEffect(() => {
    let dead = false;
    setMoves(null);
    setErr(null);
    invoke<{ moves: [string, string][] }>('organize_folder', { path: dir, mode, apply: false })
      .then(r => { if (!dead) setMoves(r.moves); })
      .catch(e => { if (!dead) setErr(String(e)); });
    return () => { dead = true; };
  }, [dir, mode]);

  const apply = async () => {
    setBusy(true);
    try {
      const r = await invoke<{ moves: [string, string][] }>('organize_folder', { path: dir, mode, apply: true });
      if (r.moves.length) {
        await invoke('journal_record', { op: { kind: 'renameBatch', pairs: r.moves } });
        void refreshJournal();
      }
      await refresh();
      addToast(`Moved ${plural(r.moves.length, 'file')} — ⌘Z to undo`, 'success');
      onClose();
    } catch (e) {
      setErr(String(e));
      setBusy(false);
    }
  };

  // Sorting: group by the folder each file lands in. Flattening: by the
  // subfolder it comes out of.
  const groups = useMemo(() => {
    const g = new Map<string, [string, string][]>();
    for (const m of moves ?? []) {
      const key = flatten ? rel(dir, dirname(m[0])) : rel(dir, dirname(m[1]));
      g.set(key, [...(g.get(key) ?? []), m]);
    }
    return [...g].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  }, [moves, dir, flatten]);

  const n = moves?.length ?? 0;
  return (
    <Modal title={flatten ? `Flatten “${basename(dir)}”` : `Tidy Up “${basename(dir)}”`} subtitle={dir} onClose={onClose} size="lg" className="ft-modal"
      note={n === 0 ? 'Nothing will change.' : flatten
        ? <>Moves <b>{plural(n, 'file')}</b> out of {plural(groups.length, 'subfolder')} into “{basename(dir)}”. ⌘Z undoes it.</>
        : <>Moves <b>{plural(n, 'file')}</b> into {plural(groups.length, 'folder')} inside “{basename(dir)}”. ⌘Z undoes it.</>}
      footer={<>
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !n} onClick={() => void apply()}>
          {busy ? 'Moving…' : n ? `Move ${plural(n, 'File')}` : 'Move Files'}
        </button>
      </>}>
      <div className="og-layout">
        <div className="og-modes" role="radiogroup" aria-label="How to sort">
          {ORGANIZE.map(o => (
            <button key={o.mode} role="radio" aria-checked={mode === o.mode} className={`opt-card og-mode${mode === o.mode ? ' on' : ''}`} onClick={() => setMode(o.mode)}>
              <b>{o.title}</b>
              <span>{o.desc}</span>
            </button>
          ))}
        </div>
        <div className="og-preview">
          <div className="og-preview-title">{flatten ? 'Files that move up' : 'After'}</div>
          {err ? (
            <ErrorCard text={err} />
          ) : !moves ? (
            <Loading text="Working out what goes where…" />
          ) : n === 0 ? (
            <div className="ft-empty">Nothing to move — “{basename(dir)}” is already {flatten ? 'flat' : 'sorted this way'}.</div>
          ) : (
            <div className="ft-list og-tree">
              {groups.map(([folder, items], gi) => (
                <details key={folder} className="og-group" open={gi === 0 && groups.length < 4}>
                  <summary>
                    <span className="og-twist" aria-hidden="true">›</span>
                    <FileIcon type="folder" size={18} />
                    <span className="og-folder">{folder || basename(dir)}</span>
                    <span className="og-count">{flatten ? `${items.length} out` : plural(items.length, 'file')}</span>
                  </summary>
                  {items.slice(0, 50).map(([from, to]) => (
                    <div key={from} className="og-item" title={from}>
                      <FileIcon type={kindOf(from)} size={14} />
                      <span>{basename(from)}</span>
                      {basename(to) !== basename(from) && <small>→ {basename(to)}</small>}
                    </div>
                  ))}
                  {items.length > 50 && <div className="og-item og-more">and {items.length - 50} more</div>}
                </details>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

// ── Compare & sync folders ──────────────────────────────────

interface FolderDiff { only_left: string[]; only_right: string[]; changed: [string, boolean][]; same: number }
type CmpKind = 'left' | 'right' | 'newerLeft' | 'newerRight';
type CmpFilter = 'all' | 'left' | 'right' | 'changed';
const CMP_LABEL: Record<CmpKind, string> = { left: 'Only left', right: 'Only right', newerLeft: 'Newer left', newerRight: 'Newer right' };
const CMP_MAX = 400;

export function CompareFoldersModal({ left: initialLeft, right: initialRight, onClose }: { left: string; right?: string; onClose: () => void }) {
  const { recordOutputs, addToast } = useAppStore();
  const [left, setLeft] = useState(initialLeft);
  const [right, setRight] = useState<string | null>(initialRight ?? null);
  const [diff, setDiff] = useState<FolderDiff | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<CmpFilter>('all');
  const [tick, setTick] = useState(0);
  // A ref, not state: StrictMode's double effect must not open two sheets.
  const asked = useRef(false);

  const pickRight = (first: boolean) => {
    invoke<string | null>('choose_folder', { prompt: `Compare “${basename(left)}” with…`, start: dirname(left) })
      .then(p => { if (p) setRight(p); else if (first) onClose(); })
      .catch(e => setErr(String(e)));
  };
  // No second folder yet: ask with the system sheet.
  useEffect(() => {
    if (right || asked.current) return;
    asked.current = true;
    pickRight(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!right) return;
    let dead = false;
    setDiff(null);
    setErr(null);
    invoke<FolderDiff>('compare_folders', { left, right })
      .then(d => { if (!dead) setDiff(d); })
      .catch(e => { if (!dead) setErr(String(e)); });
    return () => { dead = true; };
  }, [left, right, tick]);

  const toR = diff ? [...diff.only_left, ...diff.changed.filter(([, ln]) => ln).map(([r]) => r)] : [];
  const toL = diff ? [...diff.only_right, ...diff.changed.filter(([, ln]) => !ln).map(([r]) => r)] : [];

  const sync = async (toRight: boolean) => {
    if (!right) return;
    const rels = toRight ? toR : toL;
    const dest = toRight ? right : left;
    setBusy(true);
    try {
      const created = await invoke<string[]>('sync_copy', { from: toRight ? left : right, to: dest, rels });
      await recordOutputs(created, `Copied ${plural(rels.length, 'item')} into “${basename(dest)}”`);
      setTick(t => t + 1);
    } catch (e) {
      addToast(`Copy failed: ${String(e)}`, 'error');
    }
    setBusy(false);
  };

  if (!right) {
    return err ? (
      <Modal title="Compare Folders" onClose={onClose} size="sm" footer={<button className="btn btn-primary" onClick={onClose}>OK</button>}>
        <ErrorCard text={err} />
      </Modal>
    ) : null;
  }

  const rows: [string, CmpKind][] = diff ? [
    ...diff.only_left.map(r => [r, 'left'] as [string, CmpKind]),
    ...diff.only_right.map(r => [r, 'right'] as [string, CmpKind]),
    ...diff.changed.map(([r, ln]) => [r, ln ? 'newerLeft' : 'newerRight'] as [string, CmpKind]),
  ].sort((a, b) => a[0].localeCompare(b[0])) : [];
  const shown = rows.filter(([, k]) => filter === 'all'
    || (filter === 'left' && k === 'left') || (filter === 'right' && k === 'right')
    || (filter === 'changed' && (k === 'newerLeft' || k === 'newerRight')));
  const counts: Record<CmpFilter, number> = {
    all: rows.length, left: diff?.only_left.length ?? 0, right: diff?.only_right.length ?? 0, changed: diff?.changed.length ?? 0,
  };
  const L = basename(left);
  const R = basename(right);

  const Side = ({ path, side }: { path: string; side: 'left' | 'right' }) => (
    <div className={`cf-side cf-${side}`}>
      <span className="cf-side-label">{side === 'left' ? 'Left' : 'Right'}</span>
      <div className="cf-side-main">
        <FileIcon type="folder" size={28} />
        <span className="cf-side-text">
          <b>{basename(path)}</b>
          <small title={path}>{shortDir(dirname(path))}</small>
        </span>
      </div>
      {side === 'right' && <button className="link-btn cf-change" onClick={() => pickRight(false)}>Change…</button>}
    </div>
  );

  return (
    <Modal title="Compare Folders" onClose={onClose} size="lg" className="ft-modal"
      note="Copies what's missing or newer to the other side. An older copy it replaces goes to the Trash."
      footer={<>
        <button className="btn btn-ghost" disabled={busy || toL.length === 0} onClick={() => void sync(false)} title={`Copy into “${L}”`}>
          ← Copy {toL.length} to Left
        </button>
        <button className="btn btn-ghost" disabled={busy || toR.length === 0} onClick={() => void sync(true)} title={`Copy into “${R}”`}>
          Copy {toR.length} to Right →
        </button>
        <button className="btn btn-primary" onClick={onClose}>Done</button>
      </>}>
      <div className="cf-pair">
        <Side path={left} side="left" />
        <button className="cf-swap" onClick={() => { setLeft(right); setRight(left); }} title="Swap left and right" aria-label="Swap left and right">
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 5.5h9.5M10 3l2.5 2.5L10 8M13 10.5H3.5M6 8l-2.5 2.5L6 13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
        <Side path={right} side="right" />
      </div>

      {err ? (
        <ErrorCard text={err} />
      ) : !diff ? (
        <Loading text="Comparing every file…" />
      ) : rows.length === 0 ? (
        <div className="validate-card ok">
          <span className="validate-icon" aria-hidden="true">✓</span>
          <div><b>The folders match</b><div className="tool-hint">{plural(diff.same, 'file')} — same names, same contents.</div></div>
        </div>
      ) : (
        <>
          <div className="cf-filters">
            <div className="tool-modes" role="tablist">
              {([['all', 'All differences'], ['left', 'Only left'], ['right', 'Only right'], ['changed', 'Different']] as [CmpFilter, string][]).map(([k, l]) => (
                <button key={k} role="tab" aria-selected={filter === k} disabled={k !== 'all' && counts[k] === 0}
                  className={`btn btn-ghost tool-mode${filter === k ? ' active' : ''}`} onClick={() => setFilter(k)}>
                  {l} <span className="cf-n">{counts[k]}</span>
                </button>
              ))}
            </div>
            {diff.same > 0 && <span className="tool-hint">{plural(diff.same, 'file')} identical</span>}
          </div>
          <div className="ft-list cf-list">
            {shown.slice(0, CMP_MAX).map(([r, k]) => {
              const d = parentOf(r);
              return (
                <div key={`${k}:${r}`} className="cf-row" title={r}>
                  <span className={`cf-badge cf-${k}`}>{CMP_LABEL[k]}</span>
                  <FileIcon type={kindOf(r)} size={16} />
                  <span className="cf-path">{d && <small>{d}/</small>}{basename(r)}</span>
                </div>
              );
            })}
            {shown.length > CMP_MAX && <div className="cf-row og-more">and {shown.length - CMP_MAX} more</div>}
          </div>
        </>
      )}
    </Modal>
  );
}

// ── Split a big file ────────────────────────────────────────

const PART_PRESETS: { mb: number; title: string; desc: string }[] = [
  { mb: 25, title: '25 MB', desc: 'Email attachments' },
  { mb: 100, title: '100 MB', desc: 'Upload limits' },
  { mb: 700, title: '700 MB', desc: 'A CD' },
  { mb: 4095, title: '4 GB', desc: 'FAT32 USB drives' },
];
const MB = 1024 * 1024;

export function SplitFileModal({ path, onClose }: { path: string; onClose: () => void }) {
  const toolRun = useAppStore(s => s.toolRun);
  const info = useItemInfo(path);
  const [by, setBy] = useState<'size' | 'count'>('size');
  const [partMb, setPartMb] = useState(25);
  const [count, setCount] = useState(2);
  const [busy, setBusy] = useState(false);
  const bytes = info?.size ?? 0;
  const name = basename(path);
  // Smaller than the smallest preset: start on "a number of parts".
  const chose = useRef(false);
  useEffect(() => {
    if (!chose.current && bytes && bytes <= PART_PRESETS[0].mb * MB) setBy('count');
  }, [bytes]);
  const pick = (b: 'size' | 'count') => { chose.current = true; setBy(b); };

  // Into N parts: part size rounded up so there are exactly N. MB is a power
  // of two, so bytes → MB → bytes on the Rust side is exact.
  const partBytes = by === 'size' ? Math.round(partMb * MB) : Math.ceil(bytes / Math.max(2, count));
  const parts = bytes && partBytes ? Math.ceil(bytes / partBytes) : 0;
  const last = parts ? bytes - partBytes * (parts - 1) : 0;
  const ext = (i: number) => `.${String(i).padStart(3, '0')}`;
  // split_file refuses to overwrite: say so before the click, not after.
  const taken = useFreeName(dirname(path), `${name}${ext(1)}`) !== `${name}${ext(1)}`;

  const run = async () => {
    setBusy(true);
    const out = await toolRun('split_file', { path, partMb: partBytes / MB }, 'Split', { done: o => `Split into ${o.length} parts` });
    setBusy(false);
    if (out) onClose();
  };

  return (
    <Modal title="Split into Parts" subtitle={<>{name}{bytes ? ` · ${size(bytes)}` : ''}</>} onClose={onClose} size="md" className="ft-modal"
      note={taken ? <b className="hash-miss">“{name}{ext(1)}” already exists here. Move or rename the old parts first.</b>
        : parts >= 2 ? <>Saves <b>“{name}{ext(1)}”</b> to <b>“{ext(parts)}”</b> next to the original, which stays as it is.</> : 'Choose a part size smaller than the file.'}
      footer={<>
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || parts < 2 || taken} onClick={() => void run()}>
          {busy ? 'Splitting…' : parts >= 2 ? `Split into ${parts} Parts` : 'Split'}
        </button>
      </>}>
      <div className="tool-modes" role="tablist">
        <button role="tab" aria-selected={by === 'size'} className={`btn btn-ghost tool-mode${by === 'size' ? ' active' : ''}`} onClick={() => pick('size')}>Parts of a size</button>
        <button role="tab" aria-selected={by === 'count'} className={`btn btn-ghost tool-mode${by === 'count' ? ' active' : ''}`} onClick={() => pick('count')}>A number of parts</button>
      </div>

      {by === 'size' ? (
        <>
          <div className="opt-cards sf-presets" role="radiogroup" aria-label="Part size">
            {PART_PRESETS.map(p => {
              const tooBig = bytes > 0 && p.mb * MB >= bytes;
              return (
                <button key={p.mb} role="radio" aria-checked={partMb === p.mb} disabled={tooBig}
                  className={`opt-card${partMb === p.mb ? ' on' : ''}${tooBig ? ' it-dim' : ''}`} onClick={() => setPartMb(p.mb)}>
                  <b>{p.title}</b>
                  <span>{tooBig ? 'Bigger than the file' : p.desc}</span>
                </button>
              );
            })}
          </div>
          <Field label="Or each part">
            <input className="modal-input tool-num" type="number" min={1} value={partMb} aria-label="Part size in MB"
              onChange={e => setPartMb(Math.max(1, Number(e.target.value) || 1))} />
            <span>MB</span>
          </Field>
        </>
      ) : (
        <Field label="Split into">
          <Stepper value={count} onChange={setCount} min={2} max={999} label="Number of parts" />
          <span>parts{bytes ? ` of about ${size(partBytes)}` : ''}</span>
        </Field>
      )}

      {parts >= 2 && (
        <div className="sf-preview">
          <div className="sf-bar" aria-hidden="true">
            {Array.from({ length: Math.min(parts, 48) }, (_, i) => (
              <span key={i} style={{ flexGrow: parts > 48 ? 1 : i === parts - 1 ? last : partBytes }} />
            ))}
          </div>
          <div className="sf-names">
            {(parts <= 4 ? Array.from({ length: parts }, (_, i) => i + 1) : [1, 2, 0, parts]).map(i => i === 0
              ? <div key="gap" className="sf-gap">⋯ {parts - 3} more of {size(partBytes)}</div>
              : <div key={i}><span>{name}{ext(i)}</span><b>{size(i === parts ? last : partBytes)}</b></div>)}
          </div>
        </div>
      )}
      <div className="tool-hint">
        To put it back together, select the {ext(1)} file and choose Tools → Join Parts. On another Mac without this app:
        <code className="sf-code">cat "{name}".0* &gt; "{name}"</code>
      </div>
    </Modal>
  );
}

// ── Change dates ────────────────────────────────────────────

/** Seconds → the value a datetime-local input wants, in local time. */
const toLocalInput = (secs: number) => {
  if (!secs) return '';
  const d = new Date(secs * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const fromLocalInput = (v: string) => (v ? Math.floor(new Date(v).getTime() / 1000) : null);
const longDate = (secs: number) => (secs ? new Date(secs * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—');

export function FileDatesModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const { refresh, addToast } = useAppStore();
  const info = useItemInfo(paths[0]);
  const [modified, setModified] = useState('');
  const [created, setCreated] = useState('');
  const [doModified, setDoModified] = useState(true);
  const [doCreated, setDoCreated] = useState(false);
  const [busy, setBusy] = useState(false);
  const many = paths.length > 1;

  // Start from the first item's current dates once they're known.
  const seeded = useRef(false);
  useEffect(() => {
    if (!info || seeded.current) return;
    seeded.current = true;
    setModified(toLocalInput(info.modified));
    setCreated(toLocalInput(info.created));
  }, [info]);

  const run = async () => {
    setBusy(true);
    try {
      await invoke('set_file_dates', { paths, modified: doModified ? fromLocalInput(modified) : null, created: doCreated ? fromLocalInput(created) : null });
      await refresh();
      addToast(`Changed the dates of ${plural(paths.length, 'item')}`, 'success');
      onClose();
    } catch (e) {
      addToast(`Couldn't change dates: ${String(e)}`, 'error');
      setBusy(false);
    }
  };
  const now = () => toLocalInput(Math.floor(Date.now() / 1000));
  const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return toLocalInput(d.getTime() / 1000); };
  const m = fromLocalInput(modified);
  const c = fromLocalInput(created);
  const backwards = doModified && doCreated && m !== null && c !== null && c > m;
  const which = [doModified && 'date modified', doCreated && 'date created'].filter(Boolean).join(' and ');
  const ready = (doModified && !!modified) || (doCreated && !!created);

  const Card = ({ on, setOn, title, current, value, setValue, other, otherLabel }: {
    on: boolean; setOn: (b: boolean) => void; title: string; current?: number; value: string; setValue: (v: string) => void; other: string; otherLabel: string;
  }) => (
    <div className={`fd-card${on ? ' on' : ''}`}>
      <label className="fd-head">
        <input type="checkbox" checked={on} onChange={e => setOn(e.target.checked)} />
        <b>{title}</b>
        {!many && current !== undefined && <span>Currently {longDate(current)}</span>}
      </label>
      {on && (
        <div className="fd-edit">
          <input className="modal-input fd-input" type="datetime-local" value={value} onChange={e => setValue(e.target.value)} aria-label={title} />
          <div className="chip-row">
            <button className="chip" onClick={() => setValue(now())}>Now</button>
            <button className="chip" onClick={() => setValue(startOfToday())}>Today, 00:00</button>
            {other && <button className="chip" onClick={() => setValue(other)}>{otherLabel}</button>}
          </div>
        </div>
      )}
    </div>
  );

  return (
    <Modal title="Change Dates" subtitle={many ? `${plural(paths.length, 'item')} — ${basename(paths[0])} and others` : basename(paths[0])}
      onClose={onClose} size="md" className="ft-modal"
      note={which ? <>Sets the {which} of {many ? <b>all {paths.length} items</b> : 'this item'}. The contents aren't touched.</> : 'Tick a date to change it.'}
      footer={<>
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !ready} onClick={() => void run()}>{busy ? 'Changing…' : 'Change Dates'}</button>
      </>}>
      {Card({ on: doModified, setOn: setDoModified, title: 'Date Modified', current: info?.modified, value: modified, setValue: setModified, other: created, otherLabel: 'Same as created' })}
      {Card({ on: doCreated, setOn: setDoCreated, title: 'Date Created', current: info?.created, value: created, setValue: setCreated, other: modified, otherLabel: 'Same as modified' })}
      {many && <div className="tool-hint">Every selected item gets the same date and time.</div>}
      {backwards && <div className="tool-hint hash-miss">Created is later than modified. It works, but it looks odd in Finder.</div>}
    </Modal>
  );
}

// ── Encrypted disk image ────────────────────────────────────

export function EncryptDmgModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const toolRun = useAppStore(s => s.toolRun);
  const entries = useAppStore(s => s.entries);
  const [name, setName] = useState(paths.length === 1 ? basename(paths[0]).replace(/\.[^.]+$/, '') : 'Encrypted');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const mismatch = pw2.length > 0 && pw !== pw2;
  const short = pw.length > 0 && pw.length < 4;
  const ok = pw.length >= 4 && pw === pw2;
  const vol = name.trim().replace(/\//g, '-') || 'Encrypted';
  // Folders outside the current listing still get a folder icon.
  const [dirs, setDirs] = useState<Set<string>>(new Set());
  useEffect(() => {
    let dead = false;
    const unknown = paths.slice(0, 6).filter(p => !entries.some(e => e.path === p));
    Promise.all(unknown.map(p => invoke<ItemInfo>('get_item_info', { path: p }).catch(() => null)))
      .then(r => { if (!dead) setDirs(new Set(r.filter((i): i is ItemInfo => !!i?.is_dir).map(i => i.path))); });
    return () => { dead = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paths]);

  const run = async () => {
    if (!ok) return;
    setBusy(true);
    const out = await toolRun('encrypt_to_dmg', { paths, password: pw, name: vol }, 'Created encrypted disk image', {
      done: o => `Created “${basename(o[0])}” — double-click it and enter the password to open`,
    });
    setBusy(false);
    if (out) onClose();
  };

  return (
    <Modal title="Encrypt into a Disk Image" subtitle={paths.length === 1 ? basename(paths[0]) : plural(paths.length, 'item')}
      onClose={onClose} size="md" className="ft-modal"
      note={<>Saves <OutName dir={dirname(paths[0])} name={`${vol}.dmg`} /> next to the {paths.length === 1 ? 'original, which stays' : 'originals, which stay'} as {paths.length === 1 ? 'it is' : 'they are'}.</>}
      footer={<>
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !ok} onClick={() => void run()}>{busy ? 'Encrypting…' : 'Create Disk Image'}</button>
      </>}>
      <div className="modal-text">
        Puts a copy of {paths.length === 1 ? 'this' : 'these'} inside an AES-256 encrypted .dmg. Any Mac opens it with a double-click and the password.
      </div>
      <div className="ed-items">
        {paths.slice(0, 6).map(p => {
          const e = entries.find(x => x.path === p);
          return (
            <span key={p} className="ed-item" title={p}>
              <FileIcon type={e ? getFileType(e) : kindOf(p, dirs.has(p))} size={16} />
              <span>{basename(p)}</span>
            </span>
          );
        })}
        {paths.length > 6 && <span className="ed-item ed-more">+{paths.length - 6} more</span>}
      </div>
      <Field label="Name" stack>
        <span className="ed-name">
          <input className="modal-input" value={name} onChange={e => setName(e.target.value)} spellCheck={false} aria-label="Disk image name" />
          <span>.dmg</span>
        </span>
      </Field>
      <Field label="Password" stack><PasswordInput value={pw} onChange={setPw} autoFocus label="Password" /></Field>
      <PasswordMeter pw={pw} />
      <Field label="Type it again" stack><PasswordInput value={pw2} onChange={setPw2} onEnter={() => void run()} label="Confirm password" /></Field>
      {short && <div className="tool-hint hash-miss">Use at least 4 characters.</div>}
      {mismatch && !short && <div className="tool-hint hash-miss">The passwords don't match yet.</div>}
      <div className="ed-warn">There's no way to open it without the password, so keep it somewhere safe.</div>
    </Modal>
  );
}

// ── Tags ────────────────────────────────────────────────────

export const TAG_COLORS: [string, string][] = [
  ['Red', '#ff5f57'], ['Orange', '#ff9f0a'], ['Yellow', '#ffd60a'], ['Green', '#32d74b'],
  ['Blue', '#0a84ff'], ['Purple', '#bf5af2'], ['Gray', '#98989d'],
];
export const tagColor = (t: string) => TAG_COLORS.find(([n]) => n === t)?.[1];

/** Finder's row of colour dots: click to toggle that tag on the selection. */
export function TagRow({ paths, close }: { paths: string[]; close: () => void }) {
  const { entries, refresh, addToast } = useAppStore();
  const current = new Set(entries.filter(e => paths.includes(e.path)).flatMap(e => e.tags ?? []));
  const all = (t: string) => paths.every(p => entries.find(e => e.path === p)?.tags?.includes(t));

  const toggle = async (tag: string) => {
    close();
    try {
      await invoke('toggle_tag', { paths, tag });
      await refresh({ force: true });
    } catch (e) {
      addToast(`Couldn't tag: ${String(e)}`, 'error');
    }
  };
  const clear = async () => {
    close();
    try {
      await invoke('clear_tags', { paths });
      await refresh({ force: true });
    } catch (e) {
      addToast(`Couldn't remove tags: ${String(e)}`, 'error');
    }
  };

  return (
    <div className="ctx-tags" role="group" aria-label="Tags">
      {TAG_COLORS.map(([name, color]) => (
        <button
          key={name}
          className={`ctx-tag${all(name) ? ' on' : current.has(name) ? ' some' : ''}`}
          style={{ background: color }}
          title={all(name) ? `Remove ${name}` : `Tag ${name}`}
          aria-label={`${name} tag`}
          aria-pressed={all(name)}
          onClick={() => void toggle(name)}
        />
      ))}
      {current.size > 0 && (
        <button className="ctx-tag-clear" title="Remove all tags" aria-label="Remove all tags" onClick={() => void clear()}>×</button>
      )}
    </div>
  );
}

/** Small dots after a file name for its colour tags. */
export function TagDots({ tags }: { tags?: string[] }) {
  if (!tags?.length) return null;
  const colored = tags.map(tagColor).filter((c): c is string => Boolean(c));
  if (!colored.length) return null;
  return (
    <span className="tag-dots" title={tags.join(', ')}>
      {colored.slice(0, 3).map((c, i) => <span key={i} className="tag-dot" style={{ background: c }} />)}
    </span>
  );
}

// ── Copy path ───────────────────────────────────────────────

export async function copyPaths(paths: string[]) {
  const { addToast } = useAppStore.getState();
  if (!paths.length) return;
  try {
    await navigator.clipboard.writeText(paths.join('\n'));
    addToast(paths.length === 1 ? `Copied path of “${basename(paths[0])}”` : `Copied ${paths.length} paths`, 'success');
  } catch (e) {
    addToast(`Couldn't copy: ${String(e)}`, 'error');
  }
}

/** ⌥⌘C copies the selected items' paths, like Finder. */
export function useCopyPathShortcut() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey && e.altKey && !e.ctrlKey && !e.shiftKey && e.code === 'KeyC')) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))) return;
      const { selected, toolModal } = useAppStore.getState();
      if (toolModal || !selected.size) return;
      e.preventDefault();
      void copyPaths([...selected]);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
