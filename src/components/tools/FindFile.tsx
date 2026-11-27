import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../../store';
import { formatSize, getFileType } from '../../utils';
import { thumbable, useThumb } from '../../thumbs';
import { parseQuery, type Part } from '../../smartFind';
import type { FileEntry } from '../../types';
import { FileIcon } from '../FileIcon';
import { ErrorCard, Modal, basename, dirname, shortDir } from './Modal';

/**
 * Find a File: describe a file in your own words ("the course PDF I
 * downloaded last month") and find it anywhere on this Mac. The words are
 * read here (src/smartFind.ts) and shown back as chips, each of which can be
 * turned off; Spotlight's index answers in the backend (smartfind.rs).
 */

interface Why { place: 'name' | 'folder' | 'source' | 'text'; term: string | null }
interface Hit { entry: FileEntry; when: [string, number] | null; from: string | null; why: Why | null; score: number }
interface FindResult {
  hits: Hit[];
  others: Hit[];
  folded: { dir: string; more: number }[];
  total: number;
  walked: boolean;
  partial: boolean;
  took_ms: number;
}

const EXAMPLES = [
  'screenshots from yesterday',
  'course PDFs I downloaded last month',
  'photos from last week',
  'presentation I edited on Monday',
  'big videos',
  'receipt from Amazon',
  'song I downloaded from YouTube',
  'notes in this folder',
];

const VERB: Record<string, string> = {
  downloaded: 'Downloaded', added: 'Added', modified: 'Modified', created: 'Created', opened: 'Opened',
};

/** "Today 9:41", "Yesterday", "Tuesday", "Oct 14", "Oct 14, 2025". */
function when(t: number): string {
  const d = new Date(t * 1000);
  const now = new Date();
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(now) - day(d)) / 86_400_000);
  if (days === 0) return `Today ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
  if (days === 1) return 'Yesterday';
  if (days > 1 && days < 7) return d.toLocaleDateString(undefined, { weekday: 'long' });
  return d.toLocaleDateString(undefined, d.getFullYear() === now.getFullYear() ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
}

/** Why a file matched, when it isn't plain from its name. */
function whyText(w: Why | null): string | null {
  if (!w) return null;
  switch (w.place) {
    case 'name': return w.term ? `≈ ${w.term}` : null;
    case 'folder': return w.term ? `Folder ≈ ${w.term}` : 'By its folder';
    case 'source': return w.term ? `Site ≈ ${w.term}` : 'By its site';
    case 'text': return w.term ? `Mentions “${w.term}”` : 'Mentions related words';
  }
}

function Thumb({ entry }: { entry: FileEntry }) {
  const type = getFileType(entry);
  if (!thumbable(entry)) return <FileIcon type={type} size={28} />;
  return <ThumbImg entry={entry} />;
}
function ThumbImg({ entry }: { entry: FileEntry }) {
  const src = useThumb(entry, 36);
  if (!src) return <FileIcon type={getFileType(entry)} size={28} />;
  return <img src={src} alt="" draggable={false} />;
}

function Row({ hit, active, onShow, onOpen, onHover, id }: {
  hit: Hit; active: boolean; id: string;
  onShow: () => void; onOpen: () => void; onHover: () => void;
}) {
  const e = hit.entry;
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (active) ref.current?.scrollIntoView({ block: 'nearest' }); }, [active]);
  const why = whyText(hit.why);
  const meta = [shortDir(dirname(e.path)), hit.from, e.is_dir ? null : formatSize(e.size, false)].filter(Boolean).join(' · ');
  return (
    <button ref={ref} type="button" id={id} role="option" aria-selected={active}
      className={`ff-row${active ? ' on' : ''}`} title={e.path}
      onClick={onShow} onDoubleClick={onOpen} onMouseMove={onHover}>
      <span className="ff-thumb"><Thumb entry={e} /></span>
      <span className="ff-text">
        <span className="ff-name">{e.name}</span>
        <span className="ff-meta">{meta}</span>
      </span>
      <span className="ff-side">
        {hit.when && <span className="ff-when">{VERB[hit.when[0]] ?? ''} {when(hit.when[1])}</span>}
        {why && <span className="ff-why">{why}</span>}
      </span>
    </button>
  );
}

function Chip({ part, off, onToggle }: { part: Part; off: boolean; onToggle: () => void }) {
  const label = part.type === 'word' ? `“${part.label}”` : part.label;
  return (
    <button type="button" className={`ff-chip ff-${part.type}${off ? ' off' : ''}`} onClick={onToggle}
      aria-pressed={!off} title={off ? 'Use this again' : 'Leave this out'}>
      <span>{label}</span>
      {part.detail && <small>{part.detail}</small>}
      <span className="ff-chip-x" aria-hidden="true">{off ? '+' : '×'}</span>
    </button>
  );
}

export function FindFileModal({ dir, query, onClose }: { dir: string; query?: string; onClose: () => void }) {
  const navigate = useAppStore(s => s.navigate);
  const [q, setQ] = useState(query ?? '');
  const [off, setOff] = useState<Set<string>>(() => new Set());
  const [res, setRes] = useState<FindResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);
  const seq = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const parsed = useMemo(() => parseQuery(q, { here: dir, off }), [q, dir, off]);
  const key = JSON.stringify(parsed.filter);

  // The word model and Spotlight check, while the first words are typed.
  useEffect(() => { void invoke('smart_find_warm').catch(() => {}); }, []);

  // Parts that went away with the words can't stay turned off.
  useEffect(() => {
    const ids = new Set(parsed.parts.map(p => p.id));
    if ([...off].some(id => !ids.has(id))) setOff(o => new Set([...o].filter(id => ids.has(id))));
  }, [parsed.parts]); // eslint-disable-line react-hooks/exhaustive-deps

  // Search as you type, a beat after the description changes meaning.
  useEffect(() => {
    if (!parsed.ready) { seq.current++; setRes(null); setBusy(false); setErr(null); return; }
    const n = ++seq.current;
    setBusy(true);
    const t = setTimeout(() => {
      invoke<FindResult>('smart_find', { filter: parsed.filter })
        .then(r => { if (n === seq.current) { setRes(r); setErr(null); setCursor(0); } })
        .catch(e => { if (n === seq.current && String(e) !== 'superseded') setErr(String(e)); })
        .finally(() => { if (n === seq.current) setBusy(false); });
    }, 140);
    return () => clearTimeout(t);
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  const rows = useMemo(() => (res ? [...res.hits, ...res.others] : []), [res]);
  const show = (p: string) => {
    void navigate(dirname(p)).then(() => useAppStore.setState({ selected: new Set([p]), cursorPath: p, anchorPath: p }));
    onClose();
  };
  const open = (p: string) => {
    void invoke('open_file', { path: p }).catch(e => useAppStore.getState().addToast(String(e), 'error'));
    onClose();
  };
  const showFolder = (d: string) => { void navigate(d); onClose(); };
  const toggle = (id: string) => setOff(o => { const n = new Set(o); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const onKey = (e: React.KeyboardEvent) => {
    if (!rows.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setCursor(c => Math.min(rows.length - 1, c + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setCursor(c => Math.max(0, c - 1)); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      const h = rows[Math.min(cursor, rows.length - 1)];
      if (h) { if (e.metaKey) open(h.entry.path); else show(h.entry.path); }
    }
  };

  const words = parsed.parts.filter(p => p.type === 'word' && !off.has(p.id));
  const rest = parsed.parts.filter(p => p.type !== 'word' && !off.has(p.id)).map(p => p.label);
  const sorted = parsed.filter.sort;
  const activeId = rows.length ? `ff-row-${Math.min(cursor, rows.length - 1)}` : undefined;

  return (
    <Modal title="Find a File" subtitle="Describe it in your own words" onClose={onClose} size="lg" className="ft-modal ff-modal"
      note={res?.walked
        ? 'Spotlight is off for these folders, so only names and dates were checked.'
        : 'Uses this Mac’s Spotlight index. Nothing leaves your Mac.'}
      footer={<button className="btn btn-primary" onClick={onClose}>Done</button>}>
      <div className="fs-search ff-search">
        <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" strokeWidth="1.6" /><path d="M11 11l3.5 3.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
        <input ref={inputRef} className="modal-input" value={q} autoFocus spellCheck={false}
          placeholder="“the course PDF I downloaded last month”"
          role="combobox" aria-expanded={rows.length > 0} aria-controls="ff-results" aria-activedescendant={activeId}
          aria-label="Describe the file"
          onChange={e => setQ(e.target.value)} onKeyDown={onKey} />
        {busy && <span className="spinner" />}
      </div>

      <div className="ff-chips" aria-label="Understood as">
        {parsed.parts.map(p => <Chip key={p.id} part={p} off={off.has(p.id)} onToggle={() => toggle(p.id)} />)}
      </div>

      <div className="ff-results">
      {err ? <ErrorCard title="Search failed" text={err} /> : !q.trim() ? (
        <div className="ff-start">
          <div className="ff-start-head">Say what you remember: what kind of file, when, where it came from, what it’s about.</div>
          <div className="ff-examples">
            {EXAMPLES.map(x => (
              <button key={x} type="button" className="ff-example" onClick={() => { setQ(x); inputRef.current?.focus(); }}>{x}</button>
            ))}
          </div>
        </div>
      ) : !parsed.ready ? (
        <div className="ft-empty">Say a bit more.<span>What kind of file, when you had it, or what it’s about.</span></div>
      ) : !res ? (
        <div className="ff-pending" aria-hidden="true" />
      ) : rows.length === 0 && !res.folded.length ? (
        <div className="ft-empty">
          Nothing fits all of that.
          <span>{parsed.parts.length > 1 ? 'Click a part above to leave it out, or describe it another way.' : 'Try describing it another way.'}</span>
        </div>
      ) : (
        <>
          <div className="tool-hint ff-count">
            {res.total > rows.length ? `Best ${rows.length} of ${res.total.toLocaleString()}` : `${rows.length} found`}
            {sorted ? ` · ${{ newest: 'newest', oldest: 'oldest', largest: 'largest', smallest: 'smallest' }[sorted]} first` : words.length ? ' · best matches first' : ''}
            {` · ${(res.took_ms / 1000).toFixed(res.took_ms < 1000 ? 2 : 1)} s`}
            <span className="ff-keys">↵ Show · ⌘↵ Open</span>
          </div>
          <div className="ft-list ff-list" id="ff-results" role="listbox" aria-label="Files found">
            {res.hits.map((h, i) => (
              <Row key={h.entry.path} id={`ff-row-${i}`} hit={h} active={i === cursor}
                onShow={() => show(h.entry.path)} onOpen={() => open(h.entry.path)} onHover={() => setCursor(i)} />
            ))}
            {res.others.length > 0 && (
              <div className="ff-section" role="presentation">
                {res.hits.length ? (rest.length ? `Others that fit: ${rest.join(' · ')}` : 'Others') : `Nothing about ${words.map(w => `“${w.label}”`).join(', ')}. These fit the rest: ${rest.join(' · ')}`}
              </div>
            )}
            {res.others.map((h, j) => {
              const i = res.hits.length + j;
              return (
                <Row key={h.entry.path} id={`ff-row-${i}`} hit={h} active={i === cursor}
                  onShow={() => show(h.entry.path)} onOpen={() => open(h.entry.path)} onHover={() => setCursor(i)} />
              );
            })}
            {res.folded.map(f => (
              <div key={f.dir} className="ff-folded">
                <FileIcon type="folder" size={16} />
                <span className="ff-text"><span>{f.more.toLocaleString()} more in “{basename(f.dir)}”</span><small>{shortDir(f.dir)}</small></span>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => showFolder(f.dir)}>Show Folder</button>
              </div>
            ))}
          </div>
          {res.partial && <div className="tool-hint">There were more than could be looked at; describe it more closely to narrow them down.</div>}
        </>
      )}
      </div>
    </Modal>
  );
}
