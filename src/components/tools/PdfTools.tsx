import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../../store';
import { formatSize } from '../../utils';
import { Buttons, Field, Modal, ModeTabs, OutName, PasswordInput, PasswordMeter, SavesNote, Stepper, basename, dirname, outName } from './Modal';
import { PageImage, PagePicker, loadThumb, usePdfPages } from './PdfPages';
import { cutsEvery, formatPages, groupsFromCuts, groupsSpec, pagesLabel } from './pages';

interface PdfInfo { pages: number; encrypted: boolean; locked: boolean; hasForm: boolean }

function usePdfInfo(path: string) {
  const [info, setInfo] = useState<PdfInfo | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    invoke<PdfInfo>('pdf_info', { path }).then(setInfo).catch(e => setErr(String(e)));
  }, [path]);
  return { info, err };
}

/** First-page size in points (for pixel estimates and previews). */
function usePageSize(path: string, page = 0) {
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  useEffect(() => {
    let live = true;
    loadThumb(path, page, 120).then(t => { if (live) setSize({ w: t.w, h: t.h }); }, () => {});
    return () => { live = false; };
  }, [path, page]);
  return size;
}

/** Run a tool, close on success. */
function useRun(onClose: () => void) {
  const toolRun = useAppStore(s => s.toolRun);
  const [busy, setBusy] = useState(false);
  const run = async (cmd: string, args: Record<string, unknown>, verb: string, done?: (o: string[]) => string) => {
    setBusy(true);
    const out = await toolRun(cmd, args, verb, done ? { done } : undefined);
    setBusy(false);
    if (out) onClose();
  };
  return { busy, run };
}

const sub = (path: string, pages?: number | null) =>
  `${basename(path)}${pages ? ` · ${pages} page${pages === 1 ? '' : 's'}` : ''}`;

function Loading({ title, path, onClose, err }: { title: string; path: string; onClose: () => void; err?: string | null }) {
  return (
    <Modal title={title} subtitle={basename(path)} onClose={onClose} size="sm" footer={<button className="btn btn-ghost" onClick={onClose}>Close</button>}>
      <div className="modal-text">{err ? `Couldn't open this PDF: ${err}` : 'Reading the PDF…'}</div>
    </Modal>
  );
}

// ── Extract ─────────────────────────────────────────────────

export function PdfExtractModal({ path, onClose }: { path: string; onClose: () => void }) {
  const { count, err } = usePdfPages(path);
  const { busy, run } = useRun(onClose);
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [each, setEach] = useState<'one' | 'each'>('one');
  if (count === null) return <Loading title="Extract Pages" path={path} onClose={onClose} err={err} />;
  const n = sel.size;
  const pages = [...sel].sort((a, b) => a - b);
  const go = () => {
    if (!n) return;
    if (each === 'one' || n === 1) {
      void run('pdf_extract', { path, ranges: formatPages(pages) }, 'Extracted pages from',
        o => `Saved ${n} page${n === 1 ? '' : 's'} as "${basename(o[0])}"`);
    } else {
      void run('pdf_split', { path, mode: 'ranges', spec: pages.map(p => `${p + 1}`).join(', ') }, 'Extracted pages from',
        o => `Saved ${o.length} single-page PDFs`);
    }
  };
  return (
    <Modal
      title="Extract Pages"
      subtitle={sub(path, count)}
      onClose={onClose}
      size="lg"
      note={n === 0 ? 'Click pages to pick them — drag across to pick several, Shift-click for a run.'
        : each === 'each' && n > 1 ? <>Saves {n} PDFs next to the original: <OutName dir={dirname(path)} name={outName(path, `p${pages[0] + 1}`, 'pdf')} />, <OutName dir={dirname(path)} name={outName(path, `p${pages[1] + 1}`, 'pdf')} />{n > 2 ? '…' : ''}</>
        : <SavesNote src={path} name={outName(path, 'pages', 'pdf')} />}
      footer={<Buttons onClose={onClose} busy={busy} disabled={!n} onRun={go}
        label={n ? (each === 'each' && n > 1 ? `Extract ${n} Files` : `Extract ${n} Page${n === 1 ? '' : 's'}`) : 'Extract'} />}
    >
      <PagePicker path={path} count={count} value={sel} onChange={setSel} thumb={88} maxHeight="min(52vh, 460px)" />
      <div className="st-row">
        <span className="tool-field-label tool-hint">Save as</span>
        <ModeTabs modes={[['one', 'One PDF'], ['each', 'A PDF per page']] as const} value={each} onChange={setEach} />
      </div>
    </Modal>
  );
}

// ── Split ───────────────────────────────────────────────────

const GROUP_COLORS = ['#0a84ff', '#ff9f0a', '#30d158', '#bf5af2', '#ff375f', '#64d2ff'];
const SCISSORS = (
  <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><circle cx="4" cy="4" r="2.3" fill="none" stroke="currentColor" strokeWidth="1.4" /><circle cx="4" cy="12" r="2.3" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M5.8 5.4 14 12.5M5.8 10.6 14 3.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
);

export function PdfSplitModal({ path, onClose }: { path: string; onClose: () => void }) {
  const { count, err } = usePdfPages(path);
  const { busy, run } = useRun(onClose);
  const [mode, setMode] = useState<'every' | 'pick' | 'single'>('every');
  const [n, setN] = useState(1);
  const [cuts, setCuts] = useState<Set<number>>(new Set());
  useEffect(() => { if (count && count > 1) setN(Math.max(1, Math.ceil(count / 2))); }, [count]);
  const active = useMemo(() => {
    if (!count) return new Set<number>();
    if (mode === 'single') return cutsEvery(count, 1);
    if (mode === 'every') return cutsEvery(count, n);
    return cuts;
  }, [mode, n, cuts, count]);
  if (count === null) return <Loading title="Split PDF" path={path} onClose={onClose} err={err} />;
  const groups = groupsFromCuts(count, active);
  const groupOf = new Map<number, number>();
  groups.forEach((g, k) => g.forEach(p => groupOf.set(p, k)));
  const toggleCut = (i: number) => {
    // Clicking a gap in a preset mode starts from that preset's cuts.
    const base = new Set(active);
    if (base.has(i)) base.delete(i); else base.add(i);
    setCuts(base);
    setMode('pick');
  };
  const files = groups.length;
  return (
    <Modal
      title="Split PDF"
      subtitle={sub(path, count)}
      onClose={onClose}
      size="lg"
      note={files > 1 ? <>Saves {files} PDFs next to the original, named like <OutName dir={dirname(path)} name={outName(path, groups[0].length > 1 ? `p${groups[0][0] + 1}-${groups[0][groups[0].length - 1] + 1}` : `p${groups[0][0] + 1}`, 'pdf')} /></> : 'Click between two pages to cut the PDF there.'}
      footer={<Buttons onClose={onClose} busy={busy} disabled={files < 2} label={files > 1 ? `Split into ${files} Files` : 'Split'}
        onRun={() => void run('pdf_split', { path, mode: 'ranges', spec: groupsSpec(groups) }, 'Split', o => `Split into ${o.length} PDFs`)} />}
    >
      <div className="st-row">
        <ModeTabs modes={[['every', 'Every few pages'], ['pick', 'Where I click'], ['single', 'Every page']] as const} value={mode} onChange={m => { if (m === 'pick' && mode !== 'pick') setCuts(new Set(active)); setMode(m); }} />
        {mode === 'every' && (
          <label className="tool-field">
            <Stepper value={n} onChange={setN} min={1} max={Math.max(1, count - 1)} label="Pages per file" />
            <span>page{n === 1 ? '' : 's'} per file</span>
          </label>
        )}
        {mode === 'pick' && <span className="tool-hint">Click the gap between two pages to cut or join them.</span>}
      </div>
      <div className="sp-flow" style={{ maxHeight: 'min(50vh, 440px)' }} role="group" aria-label="Pages and cut points">
        {Array.from({ length: count }, (_, i) => (
          <div key={i} className="sp-unit">
            <div className="sp-page" style={{ ['--grp' as string]: GROUP_COLORS[(groupOf.get(i) ?? 0) % GROUP_COLORS.length] }}>
              <PageImage path={path} page={i} width={64} />
              <span className="pg-num">{i + 1}</span>
            </div>
            {i < count - 1 && (
              <button
                className={`sp-gap${active.has(i) ? ' cut' : ''}`}
                aria-pressed={active.has(i)}
                aria-label={active.has(i) ? `Join pages ${i + 1} and ${i + 2}` : `Cut between pages ${i + 1} and ${i + 2}`}
                title={active.has(i) ? 'Join here' : 'Cut here'}
                onClick={() => toggleCut(i)}
              >{SCISSORS}</button>
            )}
          </div>
        ))}
      </div>
      <div className="sp-files" aria-live="polite">
        {groups.map((g, k) => (
          <span key={k} className="sp-file" style={{ ['--grp' as string]: GROUP_COLORS[k % GROUP_COLORS.length] }}>
            <i />File {k + 1}: {pagesLabel(g)}
          </span>
        ))}
      </div>
    </Modal>
  );
}

// ── Password ────────────────────────────────────────────────

export function PdfPasswordModal({ path, onClose }: { path: string; onClose: () => void }) {
  const { info, err } = usePdfInfo(path);
  const { busy, run } = useRun(onClose);
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [owner, setOwner] = useState('');
  const [more, setMore] = useState(false);
  const recordOutputs = useAppStore(s => s.recordOutputs);
  const [unlocking, setUnlocking] = useState(false);
  const [wrong, setWrong] = useState<string | null>(null);
  if (!info) return <Loading title="Password" path={path} onClose={onClose} err={err} />;
  if (info.encrypted) {
    // A wrong password is answered here, next to the field, not in a toast.
    const go = async () => {
      if (!pw || unlocking) return;
      setUnlocking(true);
      setWrong(null);
      try {
        const out = await invoke<string>('pdf_unlock', { path, password: pw });
        await recordOutputs([out], `Removed the password: saved "${basename(out)}"`);
        onClose();
      } catch (e) {
        setWrong(/wrong password/i.test(String(e)) ? "That password isn't right. Check it and try again." : `Couldn't remove the password: ${String(e)}`);
        setUnlocking(false);
      }
    };
    return (
      <Modal title="Remove Password" subtitle={basename(path)} onClose={onClose} size="sm"
        note={<SavesNote src={path} name={outName(path, 'unlocked', 'pdf')} />}
        footer={<Buttons onClose={onClose} busy={unlocking} disabled={!pw} label="Remove Password" onRun={() => void go()} />}>
        <div className="modal-text">Enter the current password once. The copy will open without one.</div>
        <Field label="Current password" stack><PasswordInput value={pw} onChange={v => { setPw(v); setWrong(null); }} autoFocus onEnter={() => void go()} label="Current password" /></Field>
        {wrong && <div className="tool-hint hash-miss" role="alert">{wrong}</div>}
      </Modal>
    );
  }
  const mismatch = pw2.length > 0 && pw !== pw2;
  const go = () => { if (pw && pw === pw2) void run('pdf_protect', { path, password: pw, ownerPassword: owner || undefined }, 'Protected'); };
  return (
    <Modal title="Add a Password" subtitle={basename(path)} onClose={onClose} size="sm"
      note={<SavesNote src={path} name={outName(path, 'protected', 'pdf')} />}
      footer={<Buttons onClose={onClose} busy={busy} disabled={!pw || pw !== pw2} label="Protect PDF" onRun={go} />}>
      <div className="modal-text">Anyone opening the copy will need this password. It's encrypted with AES, so don't lose it — it can't be recovered.</div>
      <Field label="Password" stack><PasswordInput value={pw} onChange={setPw} autoFocus label="Password" /></Field>
      <PasswordMeter pw={pw} />
      <Field label="Type it again" stack><PasswordInput value={pw2} onChange={setPw2} onEnter={go} label="Confirm password" /></Field>
      {mismatch && <div className="tool-hint hash-miss">The passwords don't match yet.</div>}
      {!more ? (
        <button className="link-btn" style={{ alignSelf: 'flex-start', fontSize: 12 }} onClick={() => setMore(true)}>Also stop people editing or printing…</button>
      ) : (
        <Field label="Permissions password (optional)" hint="Needed to edit, print or copy text." stack>
          <PasswordInput value={owner} onChange={setOwner} label="Permissions password" />
        </Field>
      )}
    </Modal>
  );
}

// ── Page numbers / watermark / header & footer ─────────────

type StampMode = 'numbers' | 'watermark' | 'header';
const NUMBER_FORMATS = ['{n}', 'Page {n}', 'Page {n} of {total}', '{n} / {total}', '- {n} -'];
const POSITIONS = ['top-left', 'top-center', 'top-right', 'bottom-left', 'bottom-center', 'bottom-right'] as const;

const today = () => new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
function expandTokens(t: string, n: number, total: number, file: string) {
  return t.replace(/\{n\}/g, String(n)).replace(/\{total\}/g, String(total)).replace(/\{date\}/g, today()).replace(/\{file\}/g, file);
}

export function PdfStampModal({ path, onClose, initial }: { path: string; onClose: () => void; initial?: StampMode }) {
  const { count, err } = usePdfPages(path);
  const { busy, run } = useRun(onClose);
  const [mode, setMode] = useState<StampMode>(initial ?? 'numbers');
  const [fmt, setFmt] = useState('Page {n} of {total}');
  const [pos, setPos] = useState<string>('bottom-center');
  const [start, setStart] = useState(1);
  const [size, setSize] = useState(10);
  const [color, setColor] = useState('#000000');
  const [which, setWhich] = useState<'all' | 'skip' | 'pick'>('all');
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [wmText, setWmText] = useState('CONFIDENTIAL');
  const [wmSize, setWmSize] = useState(60);
  const [wmOpacity, setWmOpacity] = useState(20);
  const [wmAngle, setWmAngle] = useState(45);
  const [wmColor, setWmColor] = useState('#ff0000');
  const [header, setHeader] = useState({ left: '', center: '', right: '' });
  const [footer, setFooter] = useState({ left: '{file}', center: '', right: '{date}' });
  const lastInput = useRef<{ row: 'header' | 'footer'; align: 'left' | 'center' | 'right' }>({ row: 'footer', align: 'center' });
  const [view, setView] = useState(0);

  const total = count ?? 0;
  const chosen = useMemo(() => {
    if (which === 'all') return Array.from({ length: total }, (_, i) => i);
    if (which === 'skip') return Array.from({ length: Math.max(0, total - 1) }, (_, i) => i + 1);
    return [...picked].sort((a, b) => a - b);
  }, [which, picked, total]);
  useEffect(() => { if (chosen.length && !chosen.includes(view)) setView(chosen[0]); }, [chosen, view]);
  const pageSize = usePageSize(path, view);

  if (count === null) return <Loading title="Page Numbers & Watermark" path={path} onClose={onClose} err={err} />;

  const file = basename(path);
  const texts: { text: string; align: string; vertical: string; size: number; color: string }[] = [];
  let watermark: null | { text: string; size: number; color: string; opacity: number; angle: number } = null;
  if (mode === 'numbers') {
    const [vertical, align] = pos.split('-');
    texts.push({ text: fmt, align, vertical, size, color });
  } else if (mode === 'watermark') {
    watermark = { text: wmText, size: wmSize, color: wmColor, opacity: wmOpacity / 100, angle: wmAngle };
  } else {
    for (const [vertical, row] of [['top', header], ['bottom', footer]] as const) {
      for (const align of ['left', 'center', 'right'] as const) {
        if (row[align].trim()) texts.push({ text: row[align], align, vertical, size, color });
      }
    }
  }
  const empty = mode === 'watermark' ? !wmText.trim() : !texts.length;
  const pagesSpec = which === 'all' ? null : formatPages(chosen);
  const suffix = mode === 'numbers' ? 'numbered' : mode === 'watermark' ? 'watermarked' : 'with header';
  const apply = () => void run('pdf_stamp', { path, spec: { texts, watermark, pages: pagesSpec, start }, suffix },
    mode === 'numbers' ? 'Numbered pages of' : mode === 'watermark' ? 'Watermarked' : 'Added header/footer to');

  // Live preview, drawn like the backend does (points → preview px).
  const PW = 260;
  const scale = pageSize ? PW / pageSize.w : PW / 595;
  const pw = pageSize?.w ?? 595, ph = pageSize?.h ?? 842;
  const margin = Math.min(42, Math.max(18, Math.min(pw, ph) * 0.045));
  const nOf = (p: number) => start + Math.max(0, chosen.indexOf(p));
  // The last number printed, as the backend computes it for {total}.
  const shownTotal = Math.max(0, start + chosen.length - 1);
  const stamped = chosen.includes(view);

  const insertToken = (tok: string) => {
    const { row, align } = lastInput.current;
    const set = row === 'header' ? setHeader : setFooter;
    const cur = row === 'header' ? header : footer;
    set({ ...cur, [align]: `${cur[align]}${cur[align] && !cur[align].endsWith(' ') ? ' ' : ''}${tok}` });
  };

  return (
    <Modal
      title={mode === 'numbers' ? 'Add Page Numbers' : mode === 'watermark' ? 'Add a Watermark' : 'Add Header & Footer'}
      subtitle={sub(path, count)}
      onClose={onClose}
      size="lg"
      note={<SavesNote src={path} name={outName(path, suffix, 'pdf')} />}
      footer={<Buttons onClose={onClose} busy={busy} disabled={empty || !chosen.length} onRun={apply}
        label={chosen.length === total ? 'Apply to All Pages' : `Apply to ${chosen.length} Page${chosen.length === 1 ? '' : 's'}`} />}
    >
      <ModeTabs modes={[['numbers', 'Page numbers'], ['watermark', 'Watermark'], ['header', 'Header & footer']] as const} value={mode} onChange={setMode} />
      <div className="st-layout">
        <div className="st-controls">
          {mode === 'numbers' && (
            <>
              <Field label="Style" stack>
                <div className="chip-row" style={{ margin: 0 }}>
                  {NUMBER_FORMATS.map(f => (
                    <button key={f} className={`chip${fmt === f ? ' active' : ''}`} onClick={() => setFmt(f)}>
                      {expandTokens(f, Math.min(3, Math.max(start, shownTotal)), shownTotal, file)}
                    </button>
                  ))}
                </div>
              </Field>
              <div className="st-row st-row-top">
                <Field label="Where" stack>
                  <div className="pos-grid" role="radiogroup" aria-label="Position">
                    {POSITIONS.map(p => {
                      const [v, a] = p.split('-');
                      return <button key={p} role="radio" aria-checked={pos === p} aria-label={p.replace('-', ' ')} title={p.replace('-', ' ')}
                        className={`${v} ${a}${pos === p ? ' on' : ''}`} onClick={() => setPos(p)} />;
                    })}
                  </div>
                </Field>
                <Field label="First number" stack><Stepper value={start} onChange={setStart} min={0} max={9999} label="First number" /></Field>
              </div>
            </>
          )}
          {mode === 'watermark' && (
            <>
              <Field label="Text" stack><input className="modal-input" value={wmText} onChange={e => setWmText(e.target.value)} autoFocus /></Field>
              <div className="st-row">
                <label className="tool-check">Size <input type="range" min={12} max={160} value={wmSize} onChange={e => setWmSize(Number(e.target.value))} /> {wmSize}pt</label>
                <label className="tool-check">Opacity <input type="range" min={5} max={100} value={wmOpacity} onChange={e => setWmOpacity(Number(e.target.value))} /> {wmOpacity}%</label>
              </div>
              <div className="st-row">
                <ModeTabs modes={[['45', 'Diagonal'], ['0', 'Across'], ['90', 'Up']] as const} value={String(wmAngle) as '45' | '0' | '90'} onChange={v => setWmAngle(Number(v))} />
                <Field label="Color"><input type="color" value={wmColor} onChange={e => setWmColor(e.target.value)} /></Field>
              </div>
            </>
          )}
          {mode === 'header' && (
            <>
              {(['header', 'footer'] as const).map(row => {
                const r = row === 'header' ? header : footer;
                const set = row === 'header' ? setHeader : setFooter;
                return (
                  <div key={row} className="tool-fields hf-row" style={{ margin: 0 }}>
                    <span className="tool-field-label hf-label">{row === 'header' ? 'Top' : 'Bottom'}</span>
                    {(['left', 'center', 'right'] as const).map(a => (
                      <input key={a} className="modal-input" aria-label={`${row} ${a}`} placeholder={a[0].toUpperCase() + a.slice(1)}
                        value={r[a]} onFocus={() => { lastInput.current = { row, align: a }; }}
                        onChange={e => set({ ...r, [a]: e.target.value })} />
                    ))}
                  </div>
                );
              })}
              <div className="st-row">
                <span className="tool-hint">Insert:</span>
                {[['{n}', 'Page number'], ['{total}', 'Page count'], ['{date}', 'Date'], ['{file}', 'File name']].map(([t, l]) => (
                  <button key={t} className="chip" onMouseDown={e => e.preventDefault()} onClick={() => insertToken(t)}>{l}</button>
                ))}
              </div>
            </>
          )}
          {mode !== 'watermark' && (
            <div className="st-row">
              <Field label="Text size"><Stepper value={size} onChange={setSize} min={5} max={72} label="Text size" /></Field>
              <Field label="Color"><input type="color" value={color} onChange={e => setColor(e.target.value)} /></Field>
            </div>
          )}
          <div className="st-section">
            <div className="st-section-title">Pages</div>
            <ModeTabs modes={[['all', 'All pages'], ['skip', 'Skip the first page'], ['pick', 'Choose…']] as const}
              value={which} onChange={w => { if (w === 'pick' && !picked.size) setPicked(new Set(chosen)); setWhich(w); }} />
            {which === 'pick' && (
              <PagePicker path={path} count={total} value={picked} onChange={setPicked} thumb={52} maxHeight={170} />
            )}
          </div>
        </div>
        <div className="st-preview">
          <div className="st-page" style={{ width: PW }}>
            <PageImage path={path} page={view} width={PW} eager />
            <div className="st-overlay" aria-hidden="true">
              {stamped && texts.map((t, k) => {
                // Never below 6px so the preview stays readable at thumbnail scale.
                const st: React.CSSProperties = { fontSize: Math.max(6, t.size * scale), color: t.color };
                if (t.align === 'left') st.left = margin * scale;
                else if (t.align === 'right') st.right = margin * scale;
                else { st.left = '50%'; st.transform = 'translateX(-50%)'; }
                if (t.vertical === 'top') st.top = margin * scale; else st.bottom = margin * scale;
                return <span key={k} className={`st-text${mode === 'numbers' ? ' st-picked' : ''}`} style={st}>{expandTokens(t.text, nOf(view), shownTotal, file)}</span>;
              })}
              {stamped && watermark && watermark.text.trim() && (
                <span className="st-wm" style={{
                  fontSize: watermark.size * scale, color: watermark.color, opacity: watermark.opacity,
                  transform: `translate(-50%, -50%) rotate(${-watermark.angle}deg)`,
                }}>{expandTokens(watermark.text, nOf(view), shownTotal, file)}</span>
              )}
              {mode === 'numbers' && POSITIONS.map(p => {
                const [v, a] = p.split('-');
                return (
                  <button key={p} className={`st-spot${pos === p ? ' on' : ''}${pos === p && stamped ? ' by-text' : ''}`} aria-label={`Put numbers ${p.replace('-', ' ')}`}
                    style={{ left: a === 'left' ? margin * scale + 11 : a === 'right' ? PW - margin * scale - 11 : PW / 2, top: v === 'top' ? margin * scale + 6 : (PW * ph / pw) - margin * scale - 6 }}
                    onClick={() => setPos(p)} />
                );
              })}
            </div>
          </div>
          <div className="st-nav">
            <button className="btn btn-ghost btn-sm" disabled={view === 0} onClick={() => setView(v => Math.max(0, v - 1))} aria-label="Previous page">‹</button>
            <span>Page {view + 1} of {total}{!stamped ? ' · not stamped' : ''}</span>
            <button className="btn btn-ghost btn-sm" disabled={view >= total - 1} onClick={() => setView(v => Math.min(total - 1, v + 1))} aria-label="Next page">›</button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

// ── Sign ────────────────────────────────────────────────────

export const SIG_KEY = 'filemanager_signature';
const SCRIPT_FONTS = ['Snell Roundhand', 'Bradley Hand', 'Apple Chancery', 'Noteworthy', 'Zapfino'];

function readSaved(): string | null {
  try { return localStorage.getItem(SIG_KEY); } catch { return null; }
}

// Crop the transparent edges so the box fits the ink.
function trimmed(c: HTMLCanvasElement): string {
  const x = c.getContext('2d')!;
  const d = x.getImageData(0, 0, c.width, c.height).data;
  let x0 = c.width, y0 = c.height, x1 = 0, y1 = 0;
  for (let y = 0; y < c.height; y++) for (let xx = 0; xx < c.width; xx++) {
    if (d[(y * c.width + xx) * 4 + 3] > 10) { x0 = Math.min(x0, xx); y0 = Math.min(y0, y); x1 = Math.max(x1, xx); y1 = Math.max(y1, y); }
  }
  if (x1 <= x0) return c.toDataURL('image/png');
  const out = document.createElement('canvas');
  out.width = x1 - x0 + 8; out.height = y1 - y0 + 8;
  out.getContext('2d')!.drawImage(c, x0 - 4, y0 - 4, out.width, out.height, 0, 0, out.width, out.height);
  return out.toDataURL('image/png');
}

function typedPng(text: string, font: string, ink: string): string | null {
  if (!text.trim()) return null;
  const c = document.createElement('canvas');
  c.width = 1400; c.height = 300;
  const x = c.getContext('2d')!;
  x.font = `120px "${font}", cursive`;
  x.fillStyle = ink;
  x.textBaseline = 'middle';
  x.fillText(text, 20, 150);
  return trimmed(c);
}

export function PdfSignModal({ path, onClose }: { path: string; onClose: () => void }) {
  const { count, err } = usePdfPages(path);
  const { busy, run } = useRun(onClose);
  const [saved, setSaved] = useState(readSaved);
  const [how, setHow] = useState<'draw' | 'type' | 'saved'>(saved ? 'saved' : 'draw');
  const [typed, setTyped] = useState('');
  const [font, setFont] = useState(SCRIPT_FONTS[0]);
  const [inkColor, setInkColor] = useState('#1a2a6c');
  const [remember, setRemember] = useState(true);
  const [page, setPage] = useState(0);
  const [box, setBox] = useState({ x: 0.55, y: 0.8, w: 0.3, h: 0.08 });
  const [allPages, setAllPages] = useState(false);
  const [drawnUrl, setDrawnUrl] = useState<string | null>(null);
  const pad = useRef<HTMLCanvasElement>(null);
  const drawing = useRef<{ x: number; y: number } | null>(null);
  const drag = useRef<{ mode: 'move' | 'size'; sx: number; sy: number; start: typeof box } | null>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const [aspect, setAspect] = useState(4);
  const [viewW, setViewW] = useState(420);
  const wrap = useRef<HTMLDivElement>(null);

  const sigUrl = how === 'saved' ? saved : how === 'draw' ? drawnUrl : typedPng(typed, font, inkColor);

  // Keep the box at the signature's shape.
  useEffect(() => {
    if (!sigUrl) return;
    const img = new Image();
    img.onload = () => {
      const a = img.width / img.height;
      setAspect(a);
      const r = pageRef.current?.getBoundingClientRect();
      if (r) setBox(b => ({ ...b, h: Math.min(1 - b.y, (b.w * r.width) / a / r.height) }));
    };
    img.src = sigUrl;
  }, [sigUrl]);

  // Signature pad
  useEffect(() => {
    const c = pad.current;
    if (!c) return;
    c.width = 900; c.height = 260;
    c.getContext('2d')!.clearRect(0, 0, c.width, c.height);
    setDrawnUrl(null);
  }, [how]);

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const fit = () => setViewW(Math.max(240, Math.min(560, el.clientWidth - 8, (el.clientHeight - 40) / 1.414)));
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [count]);

  if (count === null) return <Loading title="Sign" path={path} onClose={onClose} err={err} />;

  const padPoint = (e: React.PointerEvent) => {
    const r = pad.current!.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * 900, y: ((e.clientY - r.top) / r.height) * 260 };
  };

  const apply = () => {
    if (!sigUrl) return;
    if (remember && how !== 'saved') { try { localStorage.setItem(SIG_KEY, sigUrl); } catch { /* storage off */ } }
    void run('pdf_sign', { path, spec: { page, ...box, png: sigUrl, allPages } }, 'Signed');
  };

  const onBoxDown = (e: React.PointerEvent, mode: 'move' | 'size') => {
    e.stopPropagation();
    try { (e.target as Element).setPointerCapture(e.pointerId); } catch { /* synthetic */ }
    drag.current = { mode, sx: e.clientX, sy: e.clientY, start: box };
  };
  const onBoxMove = (e: React.PointerEvent) => {
    const d = drag.current;
    const el = pageRef.current;
    if (!d || !el) return;
    const r = el.getBoundingClientRect();
    const dx = (e.clientX - d.sx) / r.width, dy = (e.clientY - d.sy) / r.height;
    if (d.mode === 'move') {
      setBox({ ...d.start, x: Math.min(1 - d.start.w, Math.max(0, d.start.x + dx)), y: Math.min(1 - d.start.h, Math.max(0, d.start.y + dy)) });
    } else {
      const w = Math.min(1 - d.start.x, Math.max(0.04, d.start.w + dx));
      const h = (w * r.width) / aspect / r.height;
      setBox({ ...d.start, w, h: Math.min(1 - d.start.y, h) });
    }
  };

  const modes = (saved ? [['saved', 'My signature'], ['draw', 'Draw'], ['type', 'Type']] : [['draw', 'Draw'], ['type', 'Type']]) as [typeof how, string][];

  return (
    <Modal title="Sign PDF" subtitle={sub(path, count)} onClose={onClose} size="xl" className="pdf-sign-modal"
      note={sigUrl ? <>Drag the signature on the page to place it, and its corner to resize. <SavesNote src={path} name={outName(path, 'signed', 'pdf')} /></> : 'First draw or type your signature on the left.'}
      footer={<Buttons onClose={onClose} busy={busy} disabled={!sigUrl} label={allPages ? `Sign All ${count} Pages` : `Sign Page ${page + 1}`} onRun={apply} />}>
      <div className="sign-layout">
        <div className="sign-left">
          <div className="st-section-title">1 · Your signature</div>
          <ModeTabs modes={modes} value={how} onChange={setHow} />
          {how === 'draw' && (
            <>
              <canvas ref={pad} className="sign-pad" aria-label="Draw your signature here"
                onPointerDown={e => { try { (e.target as Element).setPointerCapture(e.pointerId); } catch { /* synthetic */ } drawing.current = padPoint(e); }}
                onPointerMove={e => {
                  if (!drawing.current) return;
                  const p = padPoint(e);
                  const x = pad.current!.getContext('2d')!;
                  x.strokeStyle = inkColor; x.lineWidth = 5; x.lineCap = 'round'; x.lineJoin = 'round';
                  x.beginPath(); x.moveTo(drawing.current.x, drawing.current.y); x.lineTo(p.x, p.y); x.stroke();
                  drawing.current = p;
                }}
                onPointerUp={() => {
                  drawing.current = null;
                  const c = pad.current;
                  if (!c) return;
                  const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
                  let any = false;
                  for (let i = 3; i < d.length; i += 16) if (d[i] > 10) { any = true; break; }
                  setDrawnUrl(any ? trimmed(c) : null);
                }} />
              <div className="st-row">
                <button className="btn btn-ghost btn-sm" onClick={() => { pad.current?.getContext('2d')?.clearRect(0, 0, 900, 260); setDrawnUrl(null); }}>Clear</button>
                <Field label="Ink"><input type="color" value={inkColor} onChange={e => setInkColor(e.target.value)} /></Field>
                {!drawnUrl && <span className="tool-hint">Sign with the trackpad or mouse.</span>}
              </div>
            </>
          )}
          {how === 'type' && (
            <>
              <input className="modal-input sign-typed" placeholder="Type your name" value={typed} autoFocus
                style={{ fontFamily: `"${font}", cursive`, color: inkColor }} onChange={e => setTyped(e.target.value)} />
              <div className="sign-fonts" role="radiogroup" aria-label="Handwriting style">
                {SCRIPT_FONTS.map(f => (
                  <button key={f} role="radio" aria-checked={font === f} className={`chip${font === f ? ' active' : ''}`}
                    style={{ fontFamily: `"${f}", cursive`, fontSize: 15 }} onClick={() => setFont(f)}>{typed.trim() || 'Signature'}</button>
                ))}
              </div>
              <Field label="Ink"><input type="color" value={inkColor} onChange={e => setInkColor(e.target.value)} /></Field>
            </>
          )}
          {how === 'saved' && saved && (
            <div className="sign-saved">
              <img src={saved} alt="Saved signature" />
              <button className="btn btn-ghost btn-sm" onClick={() => { try { localStorage.removeItem(SIG_KEY); } catch { /* */ } setSaved(null); setHow('draw'); }}>Forget</button>
            </div>
          )}
          {how !== 'saved' && (
            <label className="tool-check"><input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} /> Remember it for next time</label>
          )}
          <div className="st-section-title" style={{ marginTop: 6 }}>2 · Where</div>
          <label className="tool-check"><input type="checkbox" checked={allPages} onChange={e => setAllPages(e.target.checked)} /> Same place on every page</label>
          <div className="tool-hint">Pick a page in the strip, then drag the signature into place.</div>
        </div>
        {count > 1 && (
          <div className="sg-strip" role="listbox" aria-label="Pages">
            {Array.from({ length: count }, (_, i) => (
              <div key={i} role="option" aria-selected={page === i} tabIndex={page === i ? 0 : -1}
                className={`pg-cell${page === i ? ' on' : ''}`} onClick={() => setPage(i)}
                onKeyDown={e => {
                  if (e.key === 'ArrowDown' || e.key === 'ArrowRight') { e.preventDefault(); setPage(p => Math.min(count - 1, p + 1)); }
                  if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') { e.preventDefault(); setPage(p => Math.max(0, p - 1)); }
                }}>
                <div className="pg-frame"><PageImage path={path} page={i} width={64} /></div>
                <span className="pg-num">{i + 1}</span>
              </div>
            ))}
          </div>
        )}
        <div className="sign-page-wrap" ref={wrap}>
          <div ref={pageRef} className="sign-page" style={{ width: viewW }} onPointerMove={onBoxMove} onPointerUp={() => { drag.current = null; }}>
            <PageImage path={path} page={page} width={Math.round(viewW)} eager />
            <div className={`sign-box${sigUrl ? ' has-sig' : ''}`} style={{ left: `${box.x * 100}%`, top: `${box.y * 100}%`, width: `${box.w * 100}%`, height: `${box.h * 100}%` }}
              onPointerDown={e => onBoxDown(e, 'move')} title="Drag to move">
              {sigUrl ? <img src={sigUrl} alt="" draggable={false} /> : <span>Signature</span>}
              <div className="sign-handle" onPointerDown={e => onBoxDown(e, 'size')} title="Drag to resize" />
            </div>
          </div>
          <div className="st-nav">
            <button className="btn btn-ghost btn-sm" disabled={page === 0} onClick={() => setPage(p => p - 1)} aria-label="Previous page">‹</button>
            <span>Page {page + 1} of {count}</span>
            <button className="btn btn-ghost btn-sm" disabled={page >= count - 1} onClick={() => setPage(p => p + 1)} aria-label="Next page">›</button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

// ── Export pages as images ──────────────────────────────────

const DPIS: [number, string, string][] = [
  [72, 'Screen', 'Small files for slides or the web'],
  [150, 'Standard', 'Sharp on screen, good for sharing'],
  [300, 'Print', 'For printing or zooming in'],
  [600, 'Maximum', 'Very large files'],
];

export function PdfImagesModal({ path, onClose }: { path: string; onClose: () => void }) {
  const { count, err } = usePdfPages(path);
  const { busy, run } = useRun(onClose);
  const [format, setFormat] = useState<'png' | 'jpeg'>('png');
  const [dpi, setDpi] = useState(150);
  const [quality, setQuality] = useState(90);
  const [sel, setSel] = useState<Set<number> | null>(null);
  const size = usePageSize(path);
  useEffect(() => { if (count !== null && sel === null) setSel(new Set(Array.from({ length: count }, (_, i) => i))); }, [count, sel]);
  if (count === null || sel === null) return <Loading title="Export Pages as Images" path={path} onClose={onClose} err={err} />;
  const n = sel.size;
  const all = n === count;
  // Each card shows the size at its own resolution, not the chosen one.
  const px = (pt: number, at: number) => Math.round((pt * at) / 72);
  const go = () => void run('pdf_to_images', { path, format, dpi, quality: quality / 100, pages: all ? null : formatPages(sel) },
    'Exported pages', o => `Exported ${o.length} image${o.length !== 1 ? 's' : ''}`);
  const stem = basename(path).replace(/\.[^.]+$/, '');
  return (
    <Modal title="Export Pages as Images" subtitle={sub(path, count)} onClose={onClose} size="lg"
      note={n ? <>Saves {n === 1 ? 'an image' : `${n} images`} next to the original, named like <OutName dir={dirname(path)} name={`${stem}-p${String(Math.min(...sel) + 1).padStart(3, '0')}.${format === 'png' ? 'png' : 'jpg'}`} /></> : 'Pick at least one page.'}
      footer={<Buttons onClose={onClose} busy={busy} disabled={!n} onRun={go} label={n === 1 ? 'Export 1 Image' : `Export ${n} Images`} />}>
      <PagePicker path={path} count={count} value={sel} onChange={setSel} thumb={76} maxHeight="min(34vh, 300px)" />
      <div className="st-row">
        <ModeTabs modes={[['png', 'PNG — sharp text'], ['jpeg', 'JPEG — smaller']] as const} value={format} onChange={setFormat} />
        {format === 'jpeg' && (
          <label className="tool-check">Quality <input type="range" min={30} max={100} value={quality} onChange={e => setQuality(Number(e.target.value))} /> {quality}</label>
        )}
      </div>
      <div className="opt-cards" role="radiogroup" aria-label="Resolution">
        {DPIS.map(([d, name, why]) => (
          <button key={d} role="radio" aria-checked={dpi === d} className={`opt-card${dpi === d ? ' on' : ''}`} onClick={() => setDpi(d)}>
            <b>{name} · {d} dpi</b>
            <span>{size ? `${px(size.w, d)} × ${px(size.h, d)} px` : why}</span>
            {size && <span>{why}</span>}
          </button>
        ))}
      </div>
    </Modal>
  );
}

// ── Crop margins ────────────────────────────────────────────

type Margins = { top: number; right: number; bottom: number; left: number };

export function PdfCropModal({ path, onClose }: { path: string; onClose: () => void }) {
  const { count, err } = usePdfPages(path);
  const { busy, run } = useRun(onClose);
  const [mode, setMode] = useState<'auto' | 'manual'>('auto');
  const [unit, setUnit] = useState<'mm' | 'pt'>('mm');
  const [m, setM] = useState<Margins>({ top: 10, right: 10, bottom: 10, left: 10 });
  const [page, setPage] = useState(0);
  const size = usePageSize(path, page);
  const stage = useRef<HTMLDivElement>(null);
  const drag = useRef<{ edge: string; sx: number; sy: number; start: Margins } | null>(null);
  if (count === null) return <Loading title="Crop Margins" path={path} onClose={onClose} err={err} />;
  const toPt = (v: number) => (unit === 'mm' ? (v * 72) / 25.4 : v);
  const fromPt = (v: number) => (unit === 'mm' ? (v * 25.4) / 72 : v);
  const pts: Margins = { top: toPt(m.top), right: toPt(m.right), bottom: toPt(m.bottom), left: toPt(m.left) };
  const W = 300;
  const pw = size?.w ?? 595, ph = size?.h ?? 842;
  const H = (W * ph) / pw;
  const sx = W / pw;
  const box = { l: pts.left * sx, t: pts.top * sx, r: W - pts.right * sx, b: H - pts.bottom * sx };
  const tooBig = pts.left + pts.right >= pw - 20 || pts.top + pts.bottom >= ph - 20;

  const onDown = (edge: string) => (e: React.PointerEvent) => {
    e.preventDefault(); e.stopPropagation();
    try { (e.currentTarget as Element).setPointerCapture(e.pointerId); } catch { /* synthetic */ }
    drag.current = { edge, sx: e.clientX, sy: e.clientY, start: m };
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = fromPt((e.clientX - d.sx) / sx), dy = fromPt((e.clientY - d.sy) / sx);
    const s = d.start, n = { ...s };
    const clamp = (v: number) => Math.max(0, Math.round(v * 10) / 10);
    if (d.edge.includes('l')) n.left = clamp(s.left + dx);
    if (d.edge.includes('r')) n.right = clamp(s.right - dx);
    if (d.edge.includes('t')) n.top = clamp(s.top + dy);
    if (d.edge.includes('b')) n.bottom = clamp(s.bottom - dy);
    if (d.edge === 'move') {
      const mx = Math.max(-s.left, Math.min(s.right, dx)), my = Math.max(-s.top, Math.min(s.bottom, dy));
      n.left = clamp(s.left + mx); n.right = clamp(s.right - mx); n.top = clamp(s.top + my); n.bottom = clamp(s.bottom - my);
    }
    setM(n);
  };
  const handles: [string, number, number][] = [
    ['tl', box.l, box.t], ['t', (box.l + box.r) / 2, box.t], ['tr', box.r, box.t], ['r', box.r, (box.t + box.b) / 2],
    ['br', box.r, box.b], ['b', (box.l + box.r) / 2, box.b], ['bl', box.l, box.b], ['l', box.l, (box.t + box.b) / 2],
  ];
  const cursor: Record<string, string> = { tl: 'nwse-resize', br: 'nwse-resize', tr: 'nesw-resize', bl: 'nesw-resize', t: 'ns-resize', b: 'ns-resize', l: 'ew-resize', r: 'ew-resize' };
  return (
    <Modal title="Crop Margins" subtitle={sub(path, count)} onClose={onClose} size="lg"
      note={<SavesNote src={path} name={outName(path, 'cropped', 'pdf')} />}
      footer={<Buttons onClose={onClose} busy={busy} disabled={mode === 'manual' && tooBig} label="Crop All Pages"
        onRun={() => void run('pdf_crop', { path, margins: mode === 'auto' ? null : pts }, 'Cropped')} />}>
      <ModeTabs modes={[['auto', 'Trim white space automatically'], ['manual', 'Set the margins myself']] as const} value={mode} onChange={setMode} />
      <div className="st-layout">
        <div className="st-controls">
          {mode === 'auto' ? (
            <div className="modal-text">Finds the text and pictures on each page and trims the empty border around them, page by page. Good for scanned pages and slides with wide margins.</div>
          ) : (
            <>
              <div className="modal-text">Drag the edges of the box on the page, or type the amounts. The same margins are cut from every page.</div>
              <div className="crop-fields">
                {(['top', 'right', 'bottom', 'left'] as const).map(k => (
                  <Field key={k} label={k[0].toUpperCase() + k.slice(1)}>
                    <input className="modal-input tool-num" type="number" min={0} value={m[k]} onChange={e => setM({ ...m, [k]: Math.max(0, Number(e.target.value) || 0) })} />
                  </Field>
                ))}
                <ModeTabs modes={[['mm', 'mm'], ['pt', 'points']] as const} value={unit} onChange={u => {
                  const conv = (v: number) => Math.round((u === 'mm' ? (v * 25.4) / 72 : (v * 72) / 25.4) * 10) / 10;
                  setM({ top: conv(m.top), right: conv(m.right), bottom: conv(m.bottom), left: conv(m.left) });
                  setUnit(u);
                }} />
              </div>
              {tooBig && <div className="tool-hint hash-miss">Those margins would cut away the whole page.</div>}
            </>
          )}
        </div>
        <div className="st-preview">
          <div ref={stage} className="cr-stage" style={{ width: W, height: H }} onPointerMove={onMove} onPointerUp={() => { drag.current = null; }}>
            <PageImage path={path} page={page} width={W} eager />
            {mode === 'manual' && !tooBig && (
              <>
                <div className="cr-shade" style={{ left: 0, top: 0, width: W, height: box.t }} />
                <div className="cr-shade" style={{ left: 0, top: box.b, width: W, height: H - box.b }} />
                <div className="cr-shade" style={{ left: 0, top: box.t, width: box.l, height: box.b - box.t }} />
                <div className="cr-shade" style={{ left: box.r, top: box.t, width: W - box.r, height: box.b - box.t }} />
                <div className="cr-box" style={{ left: box.l, top: box.t, width: box.r - box.l, height: box.b - box.t }} onPointerDown={onDown('move')} />
                {handles.map(([k, x, y]) => (
                  <div key={k} className="cr-handle" style={{ left: x, top: y, cursor: cursor[k] }} onPointerDown={onDown(k)} />
                ))}
              </>
            )}
          </div>
          <div className="st-nav">
            <button className="btn btn-ghost btn-sm" disabled={page === 0} onClick={() => setPage(p => p - 1)} aria-label="Previous page">‹</button>
            <span>Page {page + 1} of {count}</span>
            <button className="btn btn-ghost btn-sm" disabled={page >= count - 1} onClick={() => setPage(p => p + 1)} aria-label="Next page">›</button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

// ── Compress ────────────────────────────────────────────────

const PRESETS: { key: string; name: string; why: string; dpi: number; q: number }[] = [
  { key: 'smallest', name: 'Smallest', why: 'For email and upload limits. Images get soft.', dpi: 96, q: 40 },
  { key: 'balanced', name: 'Balanced', why: 'Good on screen at a fraction of the size.', dpi: 120, q: 60 },
  { key: 'high', name: 'High quality', why: 'Still fine to print. Saves less space.', dpi: 200, q: 85 },
];
const TARGETS = [100, 200, 500, 1024, 2048, 5120, 10240, 25600];

export function PdfCompressModal({ path, onClose }: { path: string; onClose: () => void }) {
  const pdfCompress = useAppStore(s => s.pdfCompress);
  const bytes = useAppStore(s => s.entries.find(e => e.path === path)?.size);
  const [mode, setMode] = useState<'preset' | 'target'>('preset');
  const [preset, setPreset] = useState('balanced');
  const [targetKb, setTargetKb] = useState(() => (bytes && bytes > 2.2 * 1024 * 1024 ? 1024 : 500));
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    const p = PRESETS.find(x => x.key === preset)!;
    const ok = await pdfCompress(path, p.dpi, p.q / 100, mode === 'target' ? tk : undefined);
    setBusy(false);
    if (ok) onClose();
  };
  const fmtKb = (k: number) => (k >= 1024 ? `${k / 1024} MB` : `${k} KB`);
  const targets = TARGETS.filter(k => !bytes || k * 1024 < bytes);
  // The picked size, or the nearest one below the file when that isn't offered.
  const tk = targets.includes(targetKb) ? targetKb : targets[targets.length - 1];
  return (
    <Modal title="Compress PDF" subtitle={`${basename(path)}${bytes ? ` · ${formatSize(bytes, false)}` : ''}`} onClose={onClose} size="md"
      note={<SavesNote src={path} name={outName(path, 'compressed', 'pdf')} />}
      footer={<Buttons onClose={onClose} busy={busy} busyLabel="Compressing…" label="Compress" onRun={() => void go()} disabled={mode === 'target' && !targets.length} />}>
      <ModeTabs modes={[['preset', 'Choose a quality'], ['target', 'Fit under a size']] as const} value={mode} onChange={setMode} />
      {mode === 'preset' ? (
        <>
        <div className="opt-cards" role="radiogroup" aria-label="Quality">
          {PRESETS.map(p => (
            <button key={p.key} role="radio" aria-checked={preset === p.key} className={`opt-card${preset === p.key ? ' on' : ''}`} onClick={() => setPreset(p.key)}>
              <b>{p.name}</b><span>{p.why}</span>
            </button>
          ))}
        </div>
        <div className="tool-hint">Pages are turned into pictures to shrink them, so text can't be selected or searched in the copy.</div>
        </>
      ) : targets.length ? (
        <>
          <div className="chip-row" role="radiogroup" aria-label="Target size" style={{ margin: 0 }}>
            {targets.map(k => (
              <button key={k} role="radio" aria-checked={tk === k} className={`chip${tk === k ? ' active' : ''}`} onClick={() => setTargetKb(k)}>
                Under {fmtKb(k)}
              </button>
            ))}
          </div>
          <div className="tool-hint">Tries smaller and smaller versions until one fits. Common limits: email 25 MB, many upload forms 2–10 MB. Text won't be selectable in the copy.</div>
        </>
      ) : (
        <div className="modal-text">
          At {bytes ? formatSize(bytes, false) : 'this size'} the PDF is already under every size limit.{' '}
          <button className="link-btn" onClick={() => setMode('preset')}>Choose a quality</button> to try making it smaller anyway.
        </div>
      )}
    </Modal>
  );
}

// ── Fill form ───────────────────────────────────────────────

interface FormField { id: string; page: number; name: string; kind: string; value: string; checked: boolean; options: string[]; readOnly: boolean }

/** "first_name" / "FirstName" → "First name". */
const pretty = (n: string) => {
  const s = n.replace(/[_.]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').trim();
  return s ? s[0].toUpperCase() + s.slice(1).toLowerCase() : '(unnamed)';
};

export function PdfFormModal({ path, onClose }: { path: string; onClose: () => void }) {
  const { busy, run } = useRun(onClose);
  const [fields, setFields] = useState<FormField[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [initial, setInitial] = useState<Record<string, string>>({});
  const [flatten, setFlatten] = useState(false);
  const [ask, setAsk] = useState(false);
  useEffect(() => {
    invoke<FormField[]>('pdf_form_fields', { path })
      .then(f => {
        setFields(f);
        const v = Object.fromEntries(f.map(x => [x.id, x.kind === 'checkbox' || x.kind === 'radio' ? String(x.checked) : x.value]));
        setValues(v);
        setInitial(v);
      })
      .catch(e => setErr(String(e)));
  }, [path]);

  const setRadio = (f: FormField) => {
    const next = { ...values };
    for (const g of fields ?? []) if (g.kind === 'radio' && g.name === f.name) next[g.id] = String(g.id === f.id);
    setValues(next);
  };

  const editable = (fields ?? []).filter(f => f.kind !== 'signature');
  const pages = [...new Set(editable.map(f => f.page))].sort((a, b) => a - b);
  const filled = editable.filter(f => (f.kind === 'checkbox' || f.kind === 'radio' ? values[f.id] === 'true' : (values[f.id] ?? '').trim())).length;
  // Typing can start right away in the first box.
  const firstText = editable.find(f => !f.readOnly && (f.kind === 'text' || f.kind === 'choice'))?.id;
  const noFields = !!fields && !editable.length;
  // Closing with typed answers asks first (Esc, ×, Cancel or a stray click outside).
  const dirty = Object.keys(values).some(k => values[k] !== initial[k]);
  const close = () => { if (dirty && !busy) setAsk(true); else onClose(); };
  return (
    <Modal title="Fill In Form" subtitle={`${basename(path)}${fields ? ` · ${editable.length} field${editable.length === 1 ? '' : 's'}, ${filled} filled` : ''}`}
      onClose={close} size="lg"
      note={ask ? <b>Discard the answers you typed?</b> : noFields ? undefined : <SavesNote src={path} name={outName(path, 'filled', 'pdf')} />}
      footer={ask ? <>
        <button className="btn btn-ghost" onClick={() => setAsk(false)} autoFocus>Keep Editing</button>
        <button className="btn btn-primary danger" onClick={onClose}>Discard</button>
      </> : noFields ? <button className="btn btn-primary" onClick={onClose}>OK</button> : <Buttons onClose={close} busy={busy} disabled={!editable.length} label="Save Filled Copy"
        extra={<label className="tool-check" style={{ marginRight: 'auto' }}><input type="checkbox" checked={flatten} onChange={e => setFlatten(e.target.checked)} /> Lock answers</label>}
        onRun={() => void run('pdf_form_fill', { path, values, flatten }, 'Filled in')} />}>
      {err && <div className="modal-text">{err}</div>}
      {!fields && !err && <div className="modal-text">Reading the form…</div>}
      {fields && !editable.length && <div className="modal-text">This PDF has no fields to fill in. To write on it anyway, use Sign or Edit Image after exporting the page.</div>}
      {pages.map(p => (
        <div key={p} className="st-section">
          {pages.length > 1 && <div className="st-section-title">Page {p + 1}</div>}
          <div className="form-fields">
            {editable.filter(f => f.page === p).map(f => (
              <label key={f.id} className={`form-field${f.readOnly ? ' readonly' : ''}`}>
                <span className="form-field-name" title={f.name}>{pretty(f.name)}{f.kind === 'radio' && f.value ? ` — ${f.value}` : ''}</span>
                {f.kind === 'text' && (
                  <input className="modal-input" disabled={f.readOnly} autoFocus={f.id === firstText} value={values[f.id] ?? ''} onChange={e => setValues({ ...values, [f.id]: e.target.value })} />
                )}
                {f.kind === 'choice' && (
                  <select className="profile-terminal" disabled={f.readOnly} autoFocus={f.id === firstText} value={values[f.id] ?? ''} onChange={e => setValues({ ...values, [f.id]: e.target.value })}>
                    <option value="">Choose…</option>
                    {f.options.map(o => <option key={o} value={o}>{o}</option>)}
                  </select>
                )}
                {f.kind === 'checkbox' && (
                  <input type="checkbox" disabled={f.readOnly} checked={values[f.id] === 'true'} onChange={e => setValues({ ...values, [f.id]: String(e.target.checked) })} />
                )}
                {f.kind === 'radio' && (
                  <input type="radio" disabled={f.readOnly} checked={values[f.id] === 'true'} onChange={() => setRadio(f)} />
                )}
              </label>
            ))}
          </div>
        </div>
      ))}
    </Modal>
  );
}
