import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../../store';
import { formatSize } from '../../utils';
import { Field, Modal, ModeTabs, basename, dirname } from './Modal';

/**
 * File and folder dialogs: what's using space, large & old files, sort into
 * folders / flatten, compare & sync two folders, split a big file, change
 * dates, encrypted disk image. Plus Finder tags and Copy Path for menus.
 */

const fmtDate = (secs: number) => (secs > 0 ? new Date(secs * 1000).toLocaleDateString() : '—');
const rel = (root: string, p: string) => (p.startsWith(`${root}/`) ? p.slice(root.length + 1) : basename(p));

// ── Space usage ─────────────────────────────────────────────

interface UsageItem { path: string; name: string; is_dir: boolean; size: number; files: number }

export function SpaceUsageModal({ dir, onClose }: { dir: string; onClose: () => void }) {
  const { trashPaths, revealPath } = useAppStore();
  const [stack, setStack] = useState<string[]>([dir]);
  const [items, setItems] = useState<UsageItem[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const current = stack[stack.length - 1];

  const load = useCallback(() => {
    let dead = false;
    setItems(null);
    setErr(null);
    invoke<UsageItem[]>('space_usage', { path: current })
      .then(r => { if (!dead) setItems([...r].sort((a, b) => b.size - a.size)); })
      .catch(e => { if (!dead) setErr(String(e)); });
    return () => { dead = true; };
  }, [current]);
  useEffect(load, [load]);

  const total = (items ?? []).reduce((a, i) => a + i.size, 0);
  const max = items?.[0]?.size || 1;

  const trash = async (p: string) => {
    if (await trashPaths([p])) setItems(list => list?.filter(i => i.path !== p) ?? null);
  };

  return (
    <Modal title="Space Usage" onClose={onClose} className="usage-modal">
      <div className="usage-crumbs">
        {stack.map((p, i) => (
          <button key={p} className="btn btn-ghost usage-crumb" disabled={i === stack.length - 1} onClick={() => setStack(stack.slice(0, i + 1))}>
            {i === 0 ? basename(p) || p : basename(p)}
          </button>
        ))}
        {items && <span className="tool-hint usage-total">{formatSize(total, false)}</span>}
      </div>
      {err ? (
        <div className="modal-text hash-miss">{err}</div>
      ) : !items ? (
        <div className="modal-text">Measuring… big folders take a moment.</div>
      ) : items.length === 0 ? (
        <div className="modal-text">This folder is empty.</div>
      ) : (
        <div className="usage-list">
          {items.map(it => (
            <div key={it.path} className={`usage-row${it.is_dir ? ' usage-dir' : ''}`}
              onClick={() => { if (it.is_dir) setStack([...stack, it.path]); }}
              title={it.is_dir ? 'Open' : it.path}>
              <div className="usage-bar" style={{ width: `${Math.max(0.5, (it.size / max) * 100)}%` }} />
              <span className="usage-name">{it.is_dir ? '📁 ' : ''}{it.name}</span>
              <span className="usage-size">{formatSize(it.size, false)}</span>
              <span className="usage-pct">{total ? `${Math.round((it.size / total) * 100)}%` : ''}</span>
              <span className="usage-actions" onClick={e => e.stopPropagation()}>
                <button className="btn btn-ghost btn-sm" onClick={() => { onClose(); void revealPath(it.path); }}>Show</button>
                <button className="btn btn-ghost btn-sm danger" onClick={() => void trash(it.path)}>Trash</button>
              </span>
            </div>
          ))}
        </div>
      )}
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={load}>Rescan</button>
        <button className="btn btn-primary" onClick={onClose}>Done</button>
      </div>
    </Modal>
  );
}

// ── Large & old files ───────────────────────────────────────

interface FoundFile { path: string; size: number; modified: number; accessed: number }

const AGES: [string, string][] = [['0', 'Any age'], ['30', '1 month'], ['90', '3 months'], ['180', '6 months'], ['365', '1 year'], ['730', '2 years']];

export function LargeOldModal({ dir, onClose }: { dir: string; onClose: () => void }) {
  const { trashPaths, revealPath } = useAppStore();
  const [minMb, setMinMb] = useState(100);
  const [age, setAge] = useState('0');
  const [found, setFound] = useState<FoundFile[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const search = async () => {
    setBusy(true);
    setErr(null);
    try {
      setFound(await invoke<FoundFile[]>('find_large_old', { path: dir, minMb, olderThanDays: Number(age), limit: 500 }));
      setPicked(new Set());
    } catch (e) {
      setErr(String(e));
    }
    setBusy(false);
  };
  // Search right away with the defaults.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void search(); }, []);

  const toggle = (p: string) => setPicked(s => {
    const n = new Set(s);
    if (n.has(p)) n.delete(p); else n.add(p);
    return n;
  });
  const pickedSize = (found ?? []).filter(f => picked.has(f.path)).reduce((a, f) => a + f.size, 0);

  const trash = async () => {
    const paths = [...picked];
    setBusy(true);
    if (await trashPaths(paths)) {
      setFound(list => list?.filter(f => !picked.has(f.path)) ?? null);
      setPicked(new Set());
    }
    setBusy(false);
  };

  return (
    <Modal title={`Large & Old Files in “${basename(dir)}”`} onClose={onClose} className="usage-modal">
      <div className="tool-fields">
        <Field label="At least">
          <select className="profile-terminal" value={minMb} onChange={e => setMinMb(Number(e.target.value))}>
            {[10, 50, 100, 250, 500, 1000, 5000].map(n => <option key={n} value={n}>{n >= 1000 ? `${n / 1000} GB` : `${n} MB`}</option>)}
          </select>
        </Field>
        <Field label="Untouched for">
          <select className="profile-terminal" value={age} onChange={e => setAge(e.target.value)}>
            {AGES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </Field>
        <button className="btn btn-ghost" disabled={busy} onClick={() => void search()}>{busy && !found ? 'Searching…' : 'Search'}</button>
      </div>
      {err && <div className="modal-text hash-miss">{err}</div>}
      {found && (found.length === 0 ? (
        <div className="modal-text">Nothing that big{age !== '0' ? ' and that old' : ''} here.</div>
      ) : (
        <div className="usage-list">
          {found.map(f => (
            <label key={f.path} className="usage-row found-row" title={f.path}>
              <input type="checkbox" checked={picked.has(f.path)} onChange={() => toggle(f.path)} />
              <span className="usage-name">{rel(dir, f.path)}</span>
              <span className="usage-size">{formatSize(f.size, false)}</span>
              <span className="found-date" title="Last modified">{fmtDate(f.modified)}</span>
              <span className="usage-actions" onClick={e => e.preventDefault()}>
                <button className="btn btn-ghost btn-sm" onClick={() => { onClose(); void revealPath(f.path); }}>Show</button>
              </span>
            </label>
          ))}
        </div>
      ))}
      <div className="modal-actions">
        {picked.size > 0 && <span className="tool-hint">{picked.size} selected · {formatSize(pickedSize, false)}</span>}
        <button className="btn btn-ghost" onClick={onClose}>Done</button>
        <button className="btn btn-primary danger" disabled={busy || picked.size === 0} onClick={() => void trash()}>
          Move {picked.size || ''} to Trash
        </button>
      </div>
    </Modal>
  );
}

// ── Sort into folders / flatten ─────────────────────────────

type OrganizeMode = 'type' | 'ext' | 'month' | 'year' | 'flatten';
const ORGANIZE_MODES: readonly (readonly [OrganizeMode, string])[] = [
  ['type', 'By Kind'], ['ext', 'By Extension'], ['month', 'By Month'], ['year', 'By Year'], ['flatten', 'Flatten'],
];
const ORGANIZE_HINT: Record<OrganizeMode, string> = {
  type: 'Images, Documents, Videos, Music, Archives… one folder each.',
  ext: 'One folder per file extension (PDF, JPG, ZIP…).',
  month: 'Folders like “2024-07” by date modified.',
  year: 'One folder per year, by date modified.',
  flatten: 'Pull every file out of the subfolders into this folder, then remove the empty folders.',
};

export function OrganizeModal({ dir, initial, onClose }: { dir: string; initial?: OrganizeMode; onClose: () => void }) {
  const { addToast, refresh, refreshJournal } = useAppStore();
  const [mode, setMode] = useState<OrganizeMode>(initial ?? 'type');
  const [moves, setMoves] = useState<[string, string][] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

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
      addToast(`Moved ${r.moves.length} file${r.moves.length !== 1 ? 's' : ''} — ⌘Z to undo`, 'success');
      onClose();
    } catch (e) {
      setErr(String(e));
      setBusy(false);
    }
  };

  // Group the preview by destination folder.
  const groups = new Map<string, string[]>();
  for (const [from, to] of moves ?? []) {
    const key = mode === 'flatten' ? '' : rel(dir, dirname(to));
    groups.set(key, [...(groups.get(key) ?? []), mode === 'flatten' ? rel(dir, from) : basename(from)]);
  }

  return (
    <Modal title={`Sort “${basename(dir)}”`} onClose={onClose} className="organize-modal">
      <ModeTabs modes={ORGANIZE_MODES} value={mode} onChange={setMode} />
      <div className="tool-hint">{ORGANIZE_HINT[mode]}</div>
      {err ? (
        <div className="modal-text hash-miss">{err}</div>
      ) : !moves ? (
        <div className="modal-text">Planning…</div>
      ) : moves.length === 0 ? (
        <div className="modal-text">Nothing to move — already {mode === 'flatten' ? 'flat' : 'sorted'}.</div>
      ) : (
        <div className="organize-preview">
          {[...groups].map(([folder, names]) => (
            <div key={folder} className="organize-group">
              {folder && <div className="organize-folder">📁 {folder} <span className="tool-hint">{names.length}</span></div>}
              {names.slice(0, 8).map(n => <div key={n} className="organize-item">{n}</div>)}
              {names.length > 8 && <div className="organize-item tool-hint">and {names.length - 8} more</div>}
            </div>
          ))}
        </div>
      )}
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !moves?.length} onClick={() => void apply()}>
          {busy ? 'Moving…' : `Move ${moves?.length ?? 0} File${moves?.length === 1 ? '' : 's'}`}
        </button>
      </div>
    </Modal>
  );
}

// ── Compare & sync folders ──────────────────────────────────

interface FolderDiff { only_left: string[]; only_right: string[]; changed: [string, boolean][]; same: number }

export function CompareFoldersModal({ left, right: initialRight, onClose }: { left: string; right?: string; onClose: () => void }) {
  const { recordOutputs, addToast } = useAppStore();
  const [right, setRight] = useState<string | null>(initialRight ?? null);
  const [diff, setDiff] = useState<FolderDiff | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A ref, not state: StrictMode's double effect must not open two sheets.
  const asked = useRef(false);

  // No second folder yet: ask with the system sheet.
  useEffect(() => {
    if (right || asked.current) return;
    asked.current = true;
    invoke<string | null>('choose_folder', { prompt: `Compare “${basename(left)}” with…`, start: dirname(left) })
      .then(p => { if (p) setRight(p); else onClose(); })
      .catch(e => setErr(String(e)));
  }, [right, left, onClose]);

  const compare = useCallback(() => {
    if (!right) return;
    setDiff(null);
    setErr(null);
    invoke<FolderDiff>('compare_folders', { left, right }).then(setDiff).catch(e => setErr(String(e)));
  }, [left, right]);
  useEffect(compare, [compare]);

  const sync = async (toRight: boolean) => {
    if (!diff || !right) return;
    const rels = toRight
      ? [...diff.only_left, ...diff.changed.filter(([, leftNewer]) => leftNewer).map(([r]) => r)]
      : [...diff.only_right, ...diff.changed.filter(([, leftNewer]) => !leftNewer).map(([r]) => r)];
    setBusy(true);
    try {
      const created = await invoke<string[]>('sync_copy', { from: toRight ? left : right, to: toRight ? right : left, rels });
      await recordOutputs(created, `Copied ${rels.length} item${rels.length !== 1 ? 's' : ''} to “${basename(toRight ? right : left)}”`);
      compare();
    } catch (e) {
      addToast(`Sync failed: ${String(e)}`, 'error');
    }
    setBusy(false);
  };

  if (!right) {
    return err ? (
      <Modal title="Compare Folders" onClose={onClose}><div className="modal-text hash-miss">{err}</div></Modal>
    ) : null;
  }
  const L = basename(left);
  const R = basename(right);
  const toRight = diff ? diff.only_left.length + diff.changed.filter(([, n]) => n).length : 0;
  const toLeft = diff ? diff.only_right.length + diff.changed.filter(([, n]) => !n).length : 0;

  const List = ({ title, items, cls }: { title: string; items: string[]; cls: string }) => (items.length ? (
    <div className="cmp-group">
      <div className={`cmp-title ${cls}`}>{title} <span className="tool-hint">{items.length}</span></div>
      {items.slice(0, 200).map(i => <div key={i} className="cmp-item">{i}</div>)}
      {items.length > 200 && <div className="cmp-item tool-hint">and {items.length - 200} more</div>}
    </div>
  ) : null);

  return (
    <Modal title={`Compare “${L}” and “${R}”`} onClose={onClose} className="usage-modal">
      {err ? (
        <div className="modal-text hash-miss">{err}</div>
      ) : !diff ? (
        <div className="modal-text">Comparing…</div>
      ) : (
        <>
          <div className="modal-text">
            {diff.same} identical · {diff.changed.length} different · {diff.only_left.length} only in “{L}” · {diff.only_right.length} only in “{R}”
          </div>
          {diff.changed.length + diff.only_left.length + diff.only_right.length === 0 ? (
            <div className="validate-ok">✓ The folders match.</div>
          ) : (
            <div className="cmp-lists">
              <List title={`Only in “${L}”`} items={diff.only_left} cls="cmp-left" />
              <List title={`Only in “${R}”`} items={diff.only_right} cls="cmp-right" />
              <List title="Different" items={diff.changed.map(([r, ln]) => `${r}  (newer in “${ln ? L : R}”)`)} cls="cmp-changed" />
            </div>
          )}
        </>
      )}
      <div className="modal-actions">
        <button className="btn btn-ghost" disabled={busy || toLeft === 0} onClick={() => void sync(false)} title="Copy what's missing or newer">
          ← Copy {toLeft} to “{L}”
        </button>
        <button className="btn btn-ghost" disabled={busy || toRight === 0} onClick={() => void sync(true)} title="Copy what's missing or newer">
          Copy {toRight} to “{R}” →
        </button>
        <button className="btn btn-primary" onClick={onClose}>Done</button>
      </div>
    </Modal>
  );
}

// ── Split a big file ────────────────────────────────────────

const PART_SIZES: [number, string][] = [
  [10, '10 MB'], [25, '25 MB — email attachments'], [100, '100 MB'], [700, '700 MB — CD'],
  [2000, '2 GB'], [4095, '4 GB — FAT32 drives'],
];

export function SplitFileModal({ path, onClose }: { path: string; onClose: () => void }) {
  const { toolRun, entries } = useAppStore();
  const [part, setPart] = useState(25);
  const [busy, setBusy] = useState(false);
  const size = entries.find(e => e.path === path)?.size ?? 0;
  const parts = size ? Math.ceil(size / (part * 1024 * 1024)) : 0;

  const run = async () => {
    setBusy(true);
    const out = await toolRun('split_file', { path, partMb: part }, 'Split', { done: o => `Split into ${o.length} parts` });
    setBusy(false);
    if (out) onClose();
  };

  return (
    <Modal title={`Split “${basename(path)}”`} onClose={onClose}>
      <Field label="Part size">
        <select className="profile-terminal" value={part} onChange={e => setPart(Number(e.target.value))}>
          {PART_SIZES.map(([n, l]) => <option key={n} value={n}>{l}</option>)}
        </select>
      </Field>
      <div className="tool-hint">
        {parts > 0 && `${parts} part${parts !== 1 ? 's' : ''} (.001, .002…). `}
        Put them back together with Tools → Join Parts on the .001 file.
      </div>
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || parts < 2} onClick={() => void run()}>{busy ? 'Splitting…' : 'Split'}</button>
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

export function FileDatesModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const { entries, refresh, addToast } = useAppStore();
  const first = entries.find(e => e.path === paths[0]);
  const [modified, setModified] = useState(toLocalInput(first?.modified ?? 0));
  const [created, setCreated] = useState(toLocalInput(first?.created ?? 0));
  const [doModified, setDoModified] = useState(true);
  const [doCreated, setDoCreated] = useState(false);
  const [busy, setBusy] = useState(false);

  const secs = (v: string) => (v ? Math.floor(new Date(v).getTime() / 1000) : null);
  const run = async () => {
    setBusy(true);
    try {
      await invoke('set_file_dates', { paths, modified: doModified ? secs(modified) : null, created: doCreated ? secs(created) : null });
      await refresh();
      addToast(`Changed dates of ${paths.length} item${paths.length !== 1 ? 's' : ''}`, 'success');
      onClose();
    } catch (e) {
      addToast(`Couldn't change dates: ${String(e)}`, 'error');
      setBusy(false);
    }
  };
  const now = () => toLocalInput(Math.floor(Date.now() / 1000));

  return (
    <Modal title={paths.length > 1 ? `Change Dates of ${paths.length} Items` : `Change Dates — ${basename(paths[0])}`} onClose={onClose}>
      <div className="tool-col">
        <div className="tool-fields">
          <label className="tool-check dates-label"><input type="checkbox" checked={doModified} onChange={e => setDoModified(e.target.checked)} />Modified</label>
          <input className="modal-input dates-input" type="datetime-local" value={modified} disabled={!doModified} onChange={e => setModified(e.target.value)} />
          <button className="btn btn-ghost btn-sm" disabled={!doModified} onClick={() => setModified(now())}>Now</button>
        </div>
        <div className="tool-fields">
          <label className="tool-check dates-label"><input type="checkbox" checked={doCreated} onChange={e => setDoCreated(e.target.checked)} />Created</label>
          <input className="modal-input dates-input" type="datetime-local" value={created} disabled={!doCreated} onChange={e => setCreated(e.target.value)} />
          <button className="btn btn-ghost btn-sm" disabled={!doCreated} onClick={() => setCreated(now())}>Now</button>
        </div>
      </div>
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || (!doModified && !doCreated)} onClick={() => void run()}>Change</button>
      </div>
    </Modal>
  );
}

// ── Encrypted disk image ────────────────────────────────────

export function EncryptDmgModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const toolRun = useAppStore(s => s.toolRun);
  const [name, setName] = useState(paths.length === 1 ? basename(paths[0]).replace(/\.[^.]+$/, '') : 'Encrypted');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const mismatch = pw2.length > 0 && pw !== pw2;

  const run = async () => {
    setBusy(true);
    const out = await toolRun('encrypt_to_dmg', { paths, password: pw, name: name.trim() || 'Encrypted' }, 'Created encrypted disk image', {
      done: o => `Created “${basename(o[0])}” — double-click it and enter the password to open`,
    });
    setBusy(false);
    if (out) onClose();
  };

  return (
    <Modal title="Encrypt to Disk Image" onClose={onClose}>
      <div className="tool-hint">
        An AES-256 encrypted .dmg any Mac opens with a double-click and the password. The originals stay where they are.
      </div>
      <div className="tool-col">
        <Field label="Name"><input className="modal-input" value={name} onChange={e => setName(e.target.value)} spellCheck={false} /></Field>
        <input className="modal-input" type="password" placeholder="Password" value={pw} onChange={e => setPw(e.target.value)} autoFocus />
        <input className="modal-input" type="password" placeholder="Repeat password" value={pw2} onChange={e => setPw2(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && pw && pw === pw2) void run(); }} />
        {mismatch && <div className="tool-hint hash-miss">The passwords don’t match.</div>}
      </div>
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !pw || pw !== pw2} onClick={() => void run()}>{busy ? 'Encrypting…' : 'Create'}</button>
      </div>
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
