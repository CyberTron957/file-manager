import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../../store';
import { formatSize, getFileType } from '../../utils';
import { wfOrder, wfPassThrough, wfStepName, wfZipName } from '../../store/workflow';
import { tokens } from './textDiff';
import type { ArchiveAnalysis, ChatGptModel, DocDiff, FileEntry, HashEntry, MetaGroup, RenamePreviewItem, RenameRule } from '../../types';
import { FileIcon } from '../FileIcon';
import { Field, Modal, ModeTabs, OutName, PasswordInput, Stepper, basename, dirname, extOf, outName, shortDir } from './Modal';

/**
 * The general file dialogs: batch rename, redact, compare documents, OCR and
 * transcript results, metadata, Ask AI, workflows, content search, convert to
 * PDF, checksums, secure delete, compress, archive contents, duplicates.
 */

const plural = (n: number, word: string, many = `${word}s`) => `${n.toLocaleString()} ${n === 1 ? word : many}`;
const size = (n: number) => formatSize(n, false);
const kindOf = (name: string, isDir = false) => getFileType({ is_dir: isDir, ext: extOf(name) } as FileEntry);
const stemOf = (p: string) => basename(p).replace(/\.[^.]+$/, '');
/** The folder name extract_archive unpacks into: the name minus ".zip", ".tar.gz" and the like. */
const archiveStem = (p: string) => {
  const b = basename(p);
  const m = /\.(tar\.gz|tar\.bz2|tar\.xz|tgz|tbz2|txz)$/i.exec(b);
  return m ? b.slice(0, m.index) : stemOf(p) || 'Archive';
};

function Loading({ text }: { text: string }) {
  return <div className="ft-loading"><div className="spinner" />{text}</div>;
}

function ErrorCard({ title = 'Something went wrong', text }: { title?: string; text: string }) {
  return (
    <div className="validate-card bad">
      <span className="validate-icon" aria-hidden="true">!</span>
      <div><b>{title}</b><div className="tool-hint">{text}</div></div>
    </div>
  );
}

/** Up to `max` file chips with icons, then "+N more". */
function FileChips({ paths, max = 6 }: { paths: string[]; max?: number }) {
  const entries = useAppStore(s => s.entries);
  // Folders outside the current listing still get a folder icon.
  const [dirs, setDirs] = useState<Set<string>>(new Set());
  useEffect(() => {
    let dead = false;
    const unknown = paths.slice(0, max).filter(p => !entries.some(e => e.path === p));
    if (!unknown.length) return;
    Promise.all(unknown.map(p => invoke<{ path: string; is_dir: boolean }>('get_item_info', { path: p }).then(i => (i.is_dir ? p : null)).catch(() => null)))
      .then(r => { if (!dead) setDirs(new Set(r.filter((p): p is string => !!p))); });
    return () => { dead = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paths, max]);
  // One file is already named in the dialog's subtitle.
  if (paths.length < 2) return null;
  return (
    <div className="ed-items">
      {paths.slice(0, max).map(p => {
        const e = entries.find(x => x.path === p);
        return (
          <span key={p} className="ed-item" title={p}>
            <FileIcon type={e ? getFileType(e) : kindOf(p, dirs.has(p))} size={16} />
            <span>{basename(p)}</span>
          </span>
        );
      })}
      {paths.length > max && <span className="ed-item ed-more">+{paths.length - max} more</span>}
    </div>
  );
}

function useCopy() {
  const addToast = useAppStore(s => s.addToast);
  return (text: string, what = 'Copied') => {
    void navigator.clipboard.writeText(text).then(() => addToast(what, 'success'), e => addToast(`Couldn't copy: ${String(e)}`, 'error'));
  };
}

/** Write `text` to `out`, record it for ⌘Z, refresh. */
/** Write `text` to `want`, or to "… copy.txt" when that name is taken, so nothing is overwritten. */
async function saveText(want: string, text: string): Promise<boolean> {
  const { addToast, refresh } = useAppStore.getState();
  try {
    const dir = dirname(want);
    const [free] = await invoke<string[]>('free_names', { dir, names: [basename(want)] });
    const out = `${dir}/${free || basename(want)}`;
    await invoke('write_text_file', { path: out, content: text, expectedModified: null });
    void invoke('journal_record', { op: { kind: 'create', items: [[out, false]] } }).catch(() => {});
    await refresh();
    addToast(`Saved “${basename(out)}”`, 'success');
    return true;
  } catch (e) {
    addToast(`Couldn't save: ${String(e)}`, 'error');
    return false;
  }
}

const wordCount = (t: string) => (t.trim() ? t.trim().split(/\s+/).length : 0);

// ── Batch rename ────────────────────────────────────────────

type RenameMode = 'replace' | 'add' | 'format';
const QUICK_REPLACE: { label: string; find: string; replace: string; regex: boolean }[] = [
  { label: 'Spaces → dashes', find: ' ', replace: '-', regex: false },
  { label: 'Underscores → spaces', find: '_', replace: ' ', regex: false },
  { label: 'Remove “ copy”', find: ' copy( \\d+)?(\\.[^.]*)?$', replace: '${2}', regex: true },
  { label: 'Remove “ (1)”', find: ' ?\\(\\d+\\)(\\.[^.]*)?$', replace: '${1}', regex: true },
];
const FORMAT_PRESETS: [string, string][] = [['{name} {n}', 'Name + number'], ['Photo {n}', 'Photo 1, 2, 3'], ['{date} {name}', 'Date first']];
const TOKENS: [string, string][] = [['{name}', 'Name'], ['{n}', 'Number'], ['{date}', 'Date changed'], ['{ext}', 'Extension']];
const today = () => new Date().toISOString().slice(0, 10);

const isSep = (c: string | undefined) => c !== undefined && /[\s\-_.()[\]{},]/.test(c);
/**
 * The new name split into [unchanged start, changed middle, unchanged end],
 * with the cuts moved to word boundaries so a rename reads as whole words
 * ("L5-" changed in "L5-p1.pdf"), never as a letter-by-letter jumble.
 */
export function nameDiff(before: string, after: string): [string, string, string] {
  let p = 0;
  while (p < before.length && p < after.length && before[p] === after[p]) p++;
  let q = 0;
  while (q < before.length - p && q < after.length - p && before[before.length - 1 - q] === after[after.length - 1 - q]) q++;
  let start = p;
  let end = after.length - q;
  const boundary = (i: number) => i <= 0 || i >= after.length || isSep(after[i - 1]) || isSep(after[i]);
  while (start > 0 && !boundary(start)) start--;
  while (end < after.length && !boundary(end)) end++;
  if (end < start) end = start;
  return [after.slice(0, start), after.slice(start, end), after.slice(end)];
}

export function BatchRenameModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const applyBatchRename = useAppStore(s => s.applyBatchRename);
  const [mode, setMode] = useState<RenameMode>('replace');
  const [find, setFind] = useState('');
  const [replace, setReplace] = useState('');
  const [useRegex, setUseRegex] = useState(false);
  const [addText, setAddText] = useState('');
  const [addPos, setAddPos] = useState<'before' | 'after'>('after');
  const [pattern, setPattern] = useState('{name} {n}');
  const [start, setStart] = useState(1);
  const [pad, setPad] = useState(String(paths.length).length);
  const [items, setItems] = useState<RenamePreviewItem[]>([]);
  const [applying, setApplying] = useState(false);
  const patternRef = useRef<HTMLInputElement>(null);

  const rule: RenameRule = useMemo(() => {
    switch (mode) {
      case 'replace': return { mode, find, replace, regex: useRegex };
      case 'add': return { mode, text: addText, position: addPos };
      default: return { mode, pattern, start, pad };
    }
  }, [mode, find, replace, useRegex, addText, addPos, pattern, start, pad]);

  // Debounced live preview: the whole point of the dialog.
  useEffect(() => {
    let dead = false;
    const t = setTimeout(async () => {
      try {
        const res: RenamePreviewItem[] = await invoke('rename_preview', { paths, rule });
        if (!dead) setItems(res);
      } catch (e) {
        if (!dead) setItems(paths.map(p => ({ from: p, to: p, error: String(e) })));
      }
    }, 160);
    return () => { dead = true; clearTimeout(t); };
  }, [paths, rule]);

  // Nothing typed yet: show the names as they are, not a wall of errors.
  const idle = (mode === 'replace' && !find) || (mode === 'add' && !addText) || (mode === 'format' && !pattern.trim());
  const rows = idle || !items.length ? paths.map(p => ({ from: p, to: p, error: null })) : items;
  const renameable = idle ? [] : items.filter(i => !i.error && i.to !== i.from);
  const errors = idle ? [] : items.filter(i => i.error);
  const unchanged = rows.length - renameable.length - errors.length;

  const insertToken = (tok: string) => {
    const el = patternRef.current;
    const at = el?.selectionStart ?? pattern.length;
    const end = el?.selectionEnd ?? at;
    setPattern(pattern.slice(0, at) + tok + pattern.slice(end));
    requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(at + tok.length, at + tok.length); });
  };

  const apply = async () => {
    setApplying(true);
    const res = await applyBatchRename(renameable.map(i => [i.from, i.to] as [string, string]));
    setApplying(false);
    if (res && !res.failed.length) onClose();
  };

  const sample = String(start).padStart(pad, '0');
  return (
    <Modal title={paths.length === 1 ? 'Rename' : `Rename ${paths.length} Items`} subtitle={paths.length === 1 ? basename(paths[0]) : undefined} onClose={onClose} size="lg" className="ft-modal"
      note={idle ? 'The preview updates as you type.' : <>
        <b>{plural(renameable.length, 'item')}</b> will be renamed{unchanged ? ` · ${unchanged} stay the same` : ''}
        {errors.length ? <> · <span className="hash-miss">{errors.length} can't be</span></> : ''}. ⌘Z undoes it.
      </>}
      footer={<>
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={!renameable.length || applying} onClick={() => void apply()}>
          {applying ? 'Renaming…' : renameable.length ? `Rename ${plural(renameable.length, 'Item')}` : 'Rename'}
        </button>
      </>}>
      <ModeTabs modes={[['replace', 'Replace text'], ['add', 'Add text'], ['format', 'New name + number']] as const} value={mode} onChange={setMode} />

      {mode === 'replace' && (
        <div className="br-panel">
          <div className="br-fields">
            <Field label="Find" stack>
              <input className="modal-input" value={find} onChange={e => setFind(e.target.value)} autoFocus spellCheck={false} placeholder="Text in the names" />
            </Field>
            <span className="br-arrow" aria-hidden="true">→</span>
            <Field label="Replace with" stack>
              <input className="modal-input" value={replace} onChange={e => setReplace(e.target.value)} spellCheck={false} placeholder="Leave empty to remove it" />
            </Field>
          </div>
          <div className="br-row">
            <div className="chip-row">
              {QUICK_REPLACE.map(q => (
                <button key={q.label} className="chip" onClick={() => { setFind(q.find); setReplace(q.replace); setUseRegex(q.regex); }}>{q.label}</button>
              ))}
            </div>
            <label className="tool-check" title="Regular expression: . * + ? ( ) [ ] have special meaning">
              <input type="checkbox" checked={useRegex} onChange={e => setUseRegex(e.target.checked)} />Pattern (regex)
            </label>
          </div>
        </div>
      )}

      {mode === 'add' && (
        <div className="br-panel">
          <div className="br-fields br-fields-add">
            <Field label="Text to add" stack>
              <input className="modal-input" value={addText} onChange={e => setAddText(e.target.value)} autoFocus spellCheck={false} placeholder="e.g. “ final” or “2024 ”" />
            </Field>
            <Field label="Where" stack>
              <ModeTabs modes={[['before', 'At the start'], ['after', 'At the end']] as const} value={addPos} onChange={setAddPos} />
            </Field>
          </div>
          <div className="chip-row">
            <button className="chip" onClick={() => setAddText(addPos === 'before' ? `${today()} ` : ` ${today()}`)}>Today's date</button>
            <button className="chip" onClick={() => setAddText(addPos === 'before' ? 'Copy of ' : ' copy')}>{addPos === 'before' ? '“Copy of ”' : '“ copy”'}</button>
            <button className="chip" onClick={() => setAddText(addPos === 'before' ? 'FINAL ' : ' FINAL')}>“FINAL”</button>
          </div>
          <div className="tool-hint">Added before the extension, so “report.pdf” stays a PDF.</div>
        </div>
      )}

      {mode === 'format' && (
        <div className="br-panel">
          <Field label="New name" stack>
            <input ref={patternRef} className="modal-input br-pattern" value={pattern} onChange={e => setPattern(e.target.value)} autoFocus spellCheck={false} />
          </Field>
          <div className="br-row">
            <div className="chip-row">
              <span className="tool-hint">Insert:</span>
              {TOKENS.map(([tok, label]) => <button key={tok} className="chip" onClick={() => insertToken(tok)} title={tok}>{label}</button>)}
            </div>
            <div className="chip-row">
              <span className="tool-hint">Try:</span>
              {FORMAT_PRESETS.map(([p, label]) => <button key={p} className={`chip${pattern === p ? ' active' : ''}`} onClick={() => setPattern(p)}>{label}</button>)}
            </div>
          </div>
          <div className="br-row br-numbers">
            <Field label="Start at"><Stepper value={start} onChange={setStart} min={0} max={99999} label="Start number" /></Field>
            <Field label="Digits"><Stepper value={pad} onChange={setPad} min={1} max={6} label="Digits" /></Field>
            <span className="tool-hint">Numbers look like “{sample}”. The extension is kept unless you add a “.” yourself.</span>
          </div>
        </div>
      )}

      <div className="ft-list br-list">
        <div className="br-head"><span>Now</span><span /><span>After</span></div>
        {rows.map(i => {
          const a = basename(i.from);
          const b = basename(i.to);
          const changed = !i.error && a !== b;
          const [pre, mid, post] = nameDiff(a, b);
          return (
            <div key={i.from} className={`br-item${i.error ? ' err' : changed ? ' changed' : ' same'}`}>
              <span className="br-from" title={i.from}><FileIcon type={kindOf(a)} size={14} />{a}</span>
              <span className="br-to-arrow" aria-hidden="true">→</span>
              <span className="br-to rp-diff" title={i.error ?? i.to}>
                {i.error ? `⚠ ${i.error}` : changed ? <>{pre}{mid ? <ins>{mid}</ins> : <span className="br-cut" title="Text removed here" />}{post}</> : <span className="br-unchanged">{b}</span>}
              </span>
            </div>
          );
        })}
      </div>
    </Modal>
  );
}

// ── PDF redact ──────────────────────────────────────────────

export function PdfRedactModal({ path, onClose }: { path: string; onClose: () => void }) {
  const { pdfRedact } = useAppStore();
  const [terms, setTerms] = useState<string[]>([]);
  const [input, setInput] = useState('');
  const [detected, setDetected] = useState<string[] | null>(null);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [scanning, setScanning] = useState(false);
  const [scanErr, setScanErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const scan = async () => {
    setScanning(true);
    setScanErr(null);
    try {
      const found: string[] = await invoke('pdf_detect_sensitive', { path });
      setDetected(found);
      setChecked(new Set(found));
    } catch (e) {
      setScanErr(String(e));
    }
    setScanning(false);
  };
  const addTerm = () => {
    const t = input.trim();
    if (t && !terms.includes(t)) setTerms([...terms, t]);
    setInput('');
  };
  const toggle = (d: string) => setChecked(s => { const n = new Set(s); if (n.has(d)) n.delete(d); else n.add(d); return n; });
  const all = [...terms, ...[...checked].filter(c => !terms.includes(c))];

  const run = async () => {
    setBusy(true);
    if (await pdfRedact(path, all, false)) onClose();
    setBusy(false);
  };

  return (
    <Modal title="Black Out Text" subtitle={basename(path)} onClose={onClose} size="md" className="ft-modal"
      note={<>Saves <OutName dir={dirname(path)} name={outName(path, 'redacted', 'pdf')} /> next to the original, which isn't changed.</>}
      footer={<>
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary danger" disabled={busy || !all.length} onClick={() => void run()}>
          {busy ? 'Redacting…' : all.length ? `Black Out ${plural(all.length, 'Item')}` : 'Black Out'}
        </button>
      </>}>
      <div className="modal-text">
        Every place a word or number appears gets a solid black box, and the text under it is removed from the copy for good. Searching or copying can't bring it back.
      </div>
      <Field label="Words, names or numbers to remove" stack>
        <div className="rd-add">
          <input className="modal-input" placeholder="Type one and press Return" value={input} autoFocus
            onChange={e => setInput(e.target.value)} spellCheck={false} onKeyDown={e => { if (e.key === 'Enter') addTerm(); }} />
          <button className="btn btn-ghost" onClick={addTerm} disabled={!input.trim()}>Add</button>
        </div>
      </Field>
      {terms.length > 0 && (
        <div className="chip-row rd-terms">
          {terms.map(t => (
            <span key={t} className="rd-term">
              {t}
              <button aria-label={`Remove ${t}`} onClick={() => setTerms(terms.filter(x => x !== t))}>×</button>
            </span>
          ))}
        </div>
      )}
      <div className="rd-detect">
        <div className="rd-detect-head">
          <div>
            <b>Find personal details for me</b>
            <span>Emails, phone numbers, card and ID numbers in the text.</span>
          </div>
          <button className="btn btn-ghost btn-sm" disabled={scanning} onClick={() => void scan()}>
            {scanning ? 'Looking…' : detected ? 'Look Again' : 'Look Now'}
          </button>
        </div>
        {scanErr && <div className="tool-hint hash-miss">{scanErr}</div>}
        {detected && (detected.length === 0 ? (
          <div className="tool-hint">Nothing that looks personal was found. Scanned pages without real text can't be checked.</div>
        ) : (
          <div className="rd-found">
            {detected.map(d => (
              <label key={d} className={`rd-found-item${checked.has(d) ? ' on' : ''}`}>
                <input type="checkbox" checked={checked.has(d)} onChange={() => toggle(d)} />
                <code>{d}</code>
              </label>
            ))}
          </div>
        ))}
      </div>
    </Modal>
  );
}

// ── Document compare ────────────────────────────────────────

type DiffChunk = { kind: 'lines'; lines: DocDiff['lines'] } | { kind: 'gap'; count: number; start: number };
const CONTEXT = 2;

/**
 * Changed lines with a little context; long unchanged runs fold into a gap
 * (keyed by its first line) unless that gap was opened.
 */
export function foldDiff(lines: DocDiff['lines'], all: boolean, opened: ReadonlySet<number> = new Set()): DiffChunk[] {
  if (all) return [{ kind: 'lines', lines }];
  const keep = lines.map(() => false);
  lines.forEach((l, i) => {
    if (l.tag === 'same') return;
    for (let k = Math.max(0, i - CONTEXT); k <= Math.min(lines.length - 1, i + CONTEXT); k++) keep[k] = true;
  });
  // Opened gaps show their lines too.
  let runStart = -1;
  for (let i = 0; i <= lines.length; i++) {
    const folded = i < lines.length && !keep[i];
    if (folded && runStart < 0) runStart = i;
    if (!folded && runStart >= 0) {
      if (opened.has(runStart)) for (let k = runStart; k < i; k++) keep[k] = true;
      runStart = -1;
    }
  }
  const out: DiffChunk[] = [];
  let run: DocDiff['lines'] = [];
  let gap = 0;
  let gapStart = 0;
  lines.forEach((l, i) => {
    if (keep[i]) {
      if (gap) { out.push({ kind: 'gap', count: gap, start: gapStart }); gap = 0; }
      run.push(l);
    } else {
      if (run.length) { out.push({ kind: 'lines', lines: run }); run = []; }
      if (!gap) gapStart = i;
      gap++;
    }
  });
  if (run.length) out.push({ kind: 'lines', lines: run });
  if (gap) out.push({ kind: 'gap', count: gap, start: gapStart });
  return out;
}

type Seg = { text: string; changed: boolean };

/**
 * Which words changed between an old and a new version of a line, or null
 * when the lines have too little in common for word marks to help.
 */
export function wordMarks(a: string, b: string): [Seg[], Seg[]] | null {
  const ta = tokens(a), tb = tokens(b);
  const n = ta.length, m = tb.length;
  if (!n || !m || n * m > 60000) return null;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = ta[i] === tb[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ca = ta.map(() => true), cb = tb.map(() => true);
  for (let i = 0, j = 0; i < n && j < m;) {
    if (ta[i] === tb[j]) { ca[i] = false; cb[j] = false; i++; j++; } else if (dp[i + 1][j] >= dp[i][j + 1]) i++; else j++;
  }
  const words = (t: string[]) => t.filter(x => x.trim()).length;
  const common = ta.filter((x, i) => !ca[i] && x.trim()).length;
  if (common / Math.max(words(ta), words(tb), 1) < 0.35) return null;
  const segs = (t: string[], c: boolean[]) => t.reduce<Seg[]>((out, x, i) => {
    const changed = c[i] && !!x.trim();
    const last = out[out.length - 1];
    // A space between two changed words joins them into one mark.
    if (last && (last.changed === changed || (!x.trim() && last.changed && c[i + 1]))) last.text += x;
    else out.push({ text: x, changed });
    return out;
  }, []);
  return [segs(ta, ca), segs(tb, cb)];
}

/** Word marks for each line of a chunk: a run of removed lines followed by added ones pairs up line by line. */
function chunkMarks(lines: DocDiff['lines']): (Seg[] | null)[] {
  const out: (Seg[] | null)[] = lines.map(() => null);
  for (let i = 0; i < lines.length;) {
    if (lines[i].tag !== 'removed') { i++; continue; }
    let r = i;
    while (r < lines.length && lines[r].tag === 'removed') r++;
    let a = r;
    while (a < lines.length && lines[a].tag === 'added') a++;
    for (let k = 0; k < Math.min(r - i, a - r); k++) {
      const m = wordMarks(lines[i + k].text, lines[r + k].text);
      if (m) { out[i + k] = m[0]; out[r + k] = m[1]; }
    }
    i = a;
  }
  return out;
}

export function CompareModal({ paths, onClose }: { paths: [string, string]; onClose: () => void }) {
  const [diff, setDiff] = useState<DocDiff | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const [opened, setOpened] = useState<Set<number>>(new Set());

  useEffect(() => {
    let dead = false;
    invoke<DocDiff>('doc_compare', { a: paths[0], b: paths[1] })
      .then(d => { if (!dead) setDiff(d); })
      .catch(e => { if (!dead) setErr(String(e)); });
    return () => { dead = true; };
  }, [paths]);

  const chunks = useMemo(() => (diff ? foldDiff(diff.lines, all, opened) : []), [diff, all, opened]);

  return (
    <Modal title="Compare Documents" onClose={onClose} size="xl" className="ft-modal cd-modal"
      note={<>Lines marked <span className="cd-key cd-key-del">−</span> are only in the first file, <span className="cd-key cd-key-add">+</span> only in the second.</>}
      footer={<button className="btn btn-primary" onClick={onClose}>Done</button>}>
      <div className="cd-files">
        <span className="cd-file cd-a"><span className="cd-tag">−</span><FileIcon type={kindOf(paths[0])} size={16} /><b>{basename(paths[0])}</b></span>
        <span className="cd-vs">vs</span>
        <span className="cd-file cd-b"><span className="cd-tag">+</span><FileIcon type={kindOf(paths[1])} size={16} /><b>{basename(paths[1])}</b></span>
      </div>
      {err ? (
        <ErrorCard title="Couldn't compare these" text={err} />
      ) : !diff ? (
        <Loading text="Reading both documents…" />
      ) : diff.identical ? (
        <div className="validate-card ok">
          <span className="validate-icon" aria-hidden="true">✓</span>
          <div><b>The text is identical</b><div className="tool-hint">Formatting, images or metadata may still differ.</div></div>
        </div>
      ) : (
        <>
          <div className="cd-bar">
            <span className="cd-stat cd-stat-add">+{diff.added.toLocaleString()} added</span>
            <span className="cd-stat cd-stat-del">−{diff.removed.toLocaleString()} removed</span>
            <span style={{ flex: 1 }} />
            <ModeTabs modes={[['changes', 'Changes only'], ['all', 'Whole document']] as const} value={all ? 'all' : 'changes'} onChange={v => setAll(v === 'all')} />
          </div>
          <div className="ft-list cd-list">
            {chunks.map((c, ci) => c.kind === 'gap' ? (
              <button key={ci} className="cd-gap" onClick={() => setOpened(o => new Set(o).add(c.start))} title="Show these lines">⋯ {plural(c.count, 'unchanged line')}</button>
            ) : (() => {
              const marks = chunkMarks(c.lines);
              return c.lines.map((l, i) => (
                <div key={`${ci}-${i}`} className={`diff-line ${l.tag}`}>
                  <span className="diff-sign">{l.tag === 'added' ? '+' : l.tag === 'removed' ? '−' : ' '}</span>
                  <span className="diff-text">{marks[i] ? marks[i]!.map((sg, k) => (sg.changed ? <mark key={k}>{sg.text}</mark> : sg.text)) : (l.text || ' ')}</span>
                </div>
              ));
            })())}
          </div>
        </>
      )}
    </Modal>
  );
}

// ── Text results: OCR and transcripts ───────────────────────

function TextResult({ text, empty }: { text: string; empty: string }) {
  return text.trim()
    ? <textarea className="modal-input tr-text" readOnly value={text} aria-label="Recognized text" />
    : <div className="ft-empty">{empty}</div>;
}

export function OcrTextModal({ path, text, onClose }: { path: string; text: string; onClose: () => void }) {
  const copy = useCopy();
  const out = `${path.replace(/\.[^.]+$/, '')} ocr.txt`;
  return (
    <Modal title="Text Found in Image" subtitle={basename(path)} onClose={onClose} size="lg" className="ft-modal"
      note={<>{plural(wordCount(text), 'word')} · Save writes <OutName dir={dirname(out)} name={basename(out)} /> next to the original.</>}
      footer={<>
        <button className="btn btn-ghost" onClick={onClose}>Close</button>
        <button className="btn btn-ghost" disabled={!text.trim()} onClick={() => copy(text, 'Copied the text')}>Copy Text</button>
        <button className="btn btn-primary" disabled={!text.trim()} onClick={() => void saveText(out, text).then(ok => { if (ok) onClose(); })}>Save as Text File</button>
      </>}>
      <TextResult text={text} empty="No text was recognized." />
    </Modal>
  );
}

export function TranscribeModal({ path, onClose }: { path: string; onClose: () => void }) {
  const toolRun = useAppStore(st => st.toolRun);
  const copy = useCopy();
  const [text, setText] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [srtBusy, setSrtBusy] = useState(false);
  const out = `${path.replace(/\.[^.]+$/, '')} transcript.txt`;

  useEffect(() => {
    let live = true;
    invoke<string>('transcribe_file', { path, save: false })
      .then(t => { if (live) setText(t); })
      .catch(e => { if (live) setErr(String(e)); });
    return () => { live = false; };
  }, [path]);

  const saveSrt = async () => {
    setSrtBusy(true);
    const o = await toolRun('transcribe_file', { path, save: false, format: 'srt' }, 'Saved subtitles for');
    setSrtBusy(false);
    if (o) onClose();
  };
  const ready = text !== null && !!text.trim();

  return (
    <Modal title="Transcript" subtitle={basename(path)} onClose={onClose} size="lg" className="ft-modal"
      note={ready ? <>{plural(wordCount(text), 'word')} · Saves next to the original as <OutName dir={dirname(out)} name={basename(out)} /> or subtitles (.srt).</> : 'Runs on this Mac; nothing is uploaded.'}
      footer={<>
        <button className="btn btn-ghost" onClick={onClose}>Close</button>
        {ready && <>
          <button className="btn btn-ghost" onClick={() => copy(text, 'Copied the transcript')}>Copy</button>
          <button className="btn btn-ghost" disabled={srtBusy} onClick={() => void saveSrt()}>{srtBusy ? 'Timing…' : 'Save Subtitles'}</button>
          <button className="btn btn-primary" onClick={() => void saveText(out, text).then(ok => { if (ok) onClose(); })}>Save as Text File</button>
        </>}
      </>}>
      {err ? <ErrorCard title="Couldn't transcribe" text={err} />
        : text === null ? <Loading text="Listening… the first time, macOS may ask for Speech Recognition access." />
          : <TextResult text={text} empty="No speech was heard in this file." />}
    </Modal>
  );
}

// ── Metadata ────────────────────────────────────────────────

const PERSONAL = /gps|latitude|longitude|location|altitude|author|creator|artist|copyright|serial|camera|make|model|lens|software|comment|keywords|where ?froms?|datetimeoriginal|owner ?name/i;
/** Every location entry is personal; elsewhere go by the key, minus look-alikes such as "ColorModel". */
const isPersonal = (group: string, key: string) =>
  group === 'Location' || group === 'Captions & credits' || group === 'Maker notes'
  || (PERSONAL.test(key) && !/colou?r ?model|profile|pixel/i.test(key));
/** Raw bytes decoded as text: control characters or replacement marks. */
const looksBinary = (v: string) => /[\u0000-\u0008\u000E-\u001F\uFFFD]/.test(v);

export function MetaModal({ path, onClose }: { path: string; onClose: () => void }) {
  const { sanitizeFile } = useAppStore();
  const copy = useCopy();
  const [groups, setGroups] = useState<MetaGroup[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let dead = false;
    invoke<MetaGroup[]>('file_metadata', { path })
      .then(g => { if (!dead) setGroups(g); })
      .catch(e => { if (!dead) setErr(String(e)); });
    return () => { dead = true; };
  }, [path]);

  const needle = q.trim().toLowerCase();
  const shown = (groups ?? []).map(g => ({
    ...g, items: g.items.filter(([k, v]) => !needle || k.toLowerCase().includes(needle) || v.toLowerCase().includes(needle)),
  })).filter(g => g.items.length || !needle);
  const personal = (groups ?? []).flatMap(g => g.items.filter(([k]) => isPersonal(g.group, k))).length;
  const asText = (groups ?? []).map(g => `${g.group}\n${g.items.map(([k, v]) => `  ${k}: ${v}`).join('\n')}`).join('\n\n');
  const clean = async () => { setBusy(true); if (await sanitizeFile(path)) onClose(); setBusy(false); };

  return (
    <Modal title="Hidden Details" subtitle={basename(path)} onClose={onClose} size="lg" className="ft-modal"
      note={<>Clean Copy saves <OutName dir={dirname(path)} name={outName(path, 'clean')} /> without any of this. The original keeps it.</>}
      footer={<>
        <button className="btn btn-ghost" disabled={!groups} onClick={() => copy(asText, 'Copied all details')}>Copy All</button>
        <button className="btn btn-ghost" onClick={onClose}>Close</button>
        <button className="btn btn-primary" disabled={busy} onClick={() => void clean()}>{busy ? 'Cleaning…' : 'Save Clean Copy'}</button>
      </>}>
      {err ? <ErrorCard text={err} /> : !groups ? <Loading text="Reading the file's details…" /> : (
        <>
          <div className="md-bar">
            <input className="modal-input dp-filter" placeholder="Filter" value={q} onChange={e => setQ(e.target.value)} spellCheck={false} aria-label="Filter details" />
            {personal > 0 && <span className="md-personal">{plural(personal, 'detail')} could identify you, where it was made, or with what</span>}
          </div>
          {shown.map(g => (
            <div key={g.group} className="md-group">
              <div className="md-group-title">{g.group}<span>{g.items.length || ''}</span></div>
              {g.items.length === 0 ? <div className="md-row md-none">Nothing here</div> : g.items.map(([k, v]) => (
                <div key={k} className={`md-row${isPersonal(g.group, k) ? ' personal' : ''}`}>
                  <span className="md-key">{k}</span>
                  <span className="md-val" title={looksBinary(v) ? undefined : v}>{looksBinary(v) ? <i className="md-none">binary data</i> : v}</span>
                  <button className="md-copy" onClick={() => copy(v, `Copied ${k}`)} aria-label={`Copy ${k}`} title="Copy">⧉</button>
                </div>
              ))}
            </div>
          ))}
          {needle && shown.length === 0 && <div className="ft-empty">Nothing matches “{q}”.</div>}
        </>
      )}
    </Modal>
  );
}

// ── Ask AI ──────────────────────────────────────────────────

const QUICK_ASK = ['Summarize this briefly', 'What are the key points?', 'List any action items', 'What is this file for?'];
const CHATGPT = 'chatgpt';

/** Split an `ai_ask` error into what went wrong and the text to show. */
function aiProblem(error: string): { kind: 'limit' | 'signedOut' | 'notEligible' | 'other'; text: string } {
  const m = /^CHATGPT_([A-Z_]+): (.*)$/s.exec(error);
  if (!m) return { kind: 'other', text: error };
  const kind = m[1] === 'USAGE_LIMIT' ? 'limit' : m[1] === 'SIGNED_OUT' ? 'signedOut' : m[1] === 'NOT_ELIGIBLE' ? 'notEligible' : 'other';
  return { kind, text: m[2] };
}

/** Sign-in states for ChatGPT, and the account bar once it's ready. */
function ChatGptAccount() {
  const { chatgpt, chatgptSignIn, chatgptCancelSignIn, chatgptSignOut, openChatgptUsage } = useAppStore();
  const [models, setModels] = useState<ChatGptModel[]>([]);
  const ready = !!chatgpt?.signedIn && chatgpt.planUsage;

  useEffect(() => {
    if (!ready) return;
    let live = true;
    invoke<ChatGptModel[]>('chatgpt_models').then(m => { if (live) setModels(m); }).catch(() => {});
    return () => { live = false; };
  }, [ready, chatgpt?.email]);

  if (!chatgpt) return <Loading text="Checking ChatGPT…" />;
  if (chatgpt.signingIn) {
    return (
      <div className="ai-signin">
        <div className="spinner" aria-hidden="true" />
        <div className="ai-signin-text">
          <b>Finish signing in in your browser</b>
          <div className="tool-hint">A ChatGPT page opened in your browser. Come back here when you're done.</div>
        </div>
        <div className="ai-signin-actions">
          <button className="btn btn-ghost btn-sm" onClick={() => void chatgptSignIn()}>Open it again</button>
          <button className="btn btn-ghost btn-sm" onClick={chatgptCancelSignIn}>Cancel</button>
        </div>
      </div>
    );
  }
  if (!chatgpt.signedIn) {
    return (
      <div className="ai-signin">
        <div className="ai-signin-text">
          <b>Use your ChatGPT plan</b>
          <div className="tool-hint">Sign in with ChatGPT Plus or Pro to run AI on your plan. No API key needed.</div>
        </div>
        <button className="btn btn-primary" onClick={() => void chatgptSignIn()}>Continue with ChatGPT</button>
      </div>
    );
  }
  if (!chatgpt.planUsage) {
    return (
      <div className="ai-signin">
        <div className="ai-signin-text">
          <b>Plan usage is off</b>
          <div className="tool-hint">You signed in{chatgpt.email ? ` as ${chatgpt.email}` : ''}, but didn't let this app use your ChatGPT plan.</div>
        </div>
        <div className="ai-signin-actions">
          <button className="btn btn-ghost btn-sm" onClick={() => void chatgptSignOut()}>Sign out</button>
          <button className="btn btn-primary btn-sm" onClick={() => void chatgptSignIn(true)}>Allow plan usage</button>
        </div>
      </div>
    );
  }
  const model = chatgpt.model && models.some(m => m.slug === chatgpt.model) ? chatgpt.model : models[0]?.slug;
  return (
    <div className="ai-account">
      <span className="ai-plan">Using ChatGPT plan</span>
      {chatgpt.email && <span className="ai-email" title={chatgpt.name ?? undefined}>{chatgpt.email}</span>}
      {models.length > 1 && (
        <select className="modal-input ai-model" aria-label="ChatGPT model" value={model}
          onChange={e => void invoke('chatgpt_set_model', { slug: e.target.value })}>
          {models.map(m => <option key={m.slug} value={m.slug}>{m.name}</option>)}
        </select>
      )}
      <span className="ai-account-links">
        <button className="btn-link" onClick={openChatgptUsage}>Manage usage</button>
        <button className="btn-link" onClick={() => void chatgptSignOut()}>Sign out</button>
      </span>
    </div>
  );
}

/** The one-time notice after the first sign-in with plan usage on. */
function ChatGptWelcome() {
  const { chatgptAckWelcome, openChatgptUsage } = useAppStore();
  return (
    <div className="ai-welcome-scrim">
      <div className="ai-welcome" role="dialog" aria-modal="true" aria-labelledby="ai-welcome-title">
        <h3 id="ai-welcome-title">You're using your ChatGPT plan</h3>
        <p>AI requests from this app now count toward your ChatGPT plan's usage limits. You can see your usage, and cap how much this app uses, in ChatGPT's settings.</p>
        <div className="ai-welcome-actions">
          <button className="btn btn-ghost" onClick={openChatgptUsage}>Manage usage</button>
          <button className="btn btn-primary" autoFocus onClick={() => void chatgptAckWelcome()}>Got it</button>
        </div>
      </div>
    </div>
  );
}

export function AiModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const { aiAgents, ensureAiAgents, askAi, cancelAi, chatgpt, loadChatgpt, chatgptSignIn, openChatgptUsage } = useAppStore();
  const copy = useCopy();
  const [agent, setAgent] = useState<string | null>(null);
  const [prompt, setPrompt] = useState('');
  const [asked, setAsked] = useState('');
  const [answer, setAnswer] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => { void ensureAiAgents(); void loadChatgpt(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const clis = (aiAgents ?? []).filter(a => a.kind !== 'account');
  const gptReady = !!chatgpt?.signedIn && chatgpt.planUsage;
  // ChatGPT when it's ready, else the first installed CLI, else ChatGPT's sign-in.
  const current = agent ?? (gptReady ? CHATGPT : clis.find(a => a.installed)?.id ?? CHATGPT);
  const onGpt = current === CHATGPT;
  const currentName = onGpt ? 'ChatGPT' : clis.find(a => a.id === current)?.name ?? current;
  const canAsk = onGpt ? gptReady : clis.some(a => a.id === current && a.installed);

  const ask = async (p?: string) => {
    const q = (p ?? prompt).trim();
    if (!q || busy || !canAsk) return;
    setBusy(true);
    setAnswer('');
    setError(null);
    setAsked(q);
    let streamed = '';
    const res = await askAi(paths, q, current, piece => { streamed += piece; setAnswer(streamed); });
    setBusy(false);
    if ('text' in res) setAnswer(res.text);
    else {
      if (!streamed) setAnswer(null);
      if (res.error !== 'CANCELLED') setError(res.error);
    }
  };

  const problem = error ? aiProblem(error) : null;
  const note = !canAsk ? undefined : onGpt
    ? 'Sends the selected files to ChatGPT and uses your ChatGPT plan.'
    : `Runs ${currentName} on this Mac. It can read the selected files but not change them.`;

  return (
    <Modal title="Ask AI" subtitle={paths.length === 1 ? basename(paths[0]) : plural(paths.length, 'file')} onClose={onClose} size="lg" className="ft-modal"
      note={note}
      footer={<>
        <button className="btn btn-ghost" onClick={onClose}>Close</button>
        {busy
          ? <button className="btn btn-primary" onClick={cancelAi}>Stop</button>
          : <button className="btn btn-primary" disabled={!prompt.trim() || !canAsk} onClick={() => void ask()}>Ask  ⌘↩</button>}
      </>}>
      <FileChips paths={paths} />
      {aiAgents === null ? <Loading text="Looking for AI on this Mac…" /> : (
        <>
          <div className="ai-agents" role="radiogroup" aria-label="AI provider">
            {[{ id: CHATGPT, name: 'ChatGPT', installed: true }, ...clis].map(a => (
              <button key={a.id} role="radio" aria-checked={current === a.id} disabled={!a.installed || busy}
                className={`chip${current === a.id ? ' active' : ''}`} onClick={() => { setAgent(a.id); setError(null); }}
                title={a.installed ? undefined : 'Not installed'}>{a.name}</button>
            ))}
          </div>
          {onGpt && <ChatGptAccount />}
          {canAsk && (
            <>
              <textarea className="modal-input ai-prompt" placeholder="Ask anything about the file…" value={prompt} autoFocus
                onChange={e => setPrompt(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void ask(); }} />
              <div className="chip-row" style={{ margin: 0 }}>
                {QUICK_ASK.map(q => <button key={q} className="chip" disabled={busy} onClick={() => { setPrompt(q); void ask(q); }}>{q}</button>)}
              </div>
            </>
          )}
          {problem?.kind === 'limit' && (
            <div className="validate-card bad">
              <span className="validate-icon" aria-hidden="true">!</span>
              <div className="ai-problem"><b>Usage limit reached</b><div className="tool-hint">{problem.text}</div></div>
              <button className="btn btn-primary btn-sm" onClick={openChatgptUsage}>Manage usage</button>
            </div>
          )}
          {problem?.kind === 'signedOut' && (
            <div className="validate-card bad">
              <span className="validate-icon" aria-hidden="true">!</span>
              <div className="ai-problem"><b>Signed out of ChatGPT</b><div className="tool-hint">{problem.text}</div></div>
              <button className="btn btn-primary btn-sm" onClick={() => { setError(null); void chatgptSignIn(); }}>Sign in again</button>
            </div>
          )}
          {problem?.kind === 'notEligible' && <ErrorCard title="This plan can't be used here" text={problem.text} />}
          {problem?.kind === 'other' && <ErrorCard text={problem.text} />}
          {(busy || answer) && (
            <div className="ai-answer">
              <div className="ai-answer-head">
                <span className="ai-q">{asked}</span>
                {answer && !busy && <button className="btn btn-ghost btn-sm" onClick={() => copy(answer, 'Copied the answer')}>Copy</button>}
              </div>
              {answer
                ? <div className="ai-text" aria-live="polite">{answer}</div>
                : <Loading text={onGpt ? 'Thinking…' : 'Thinking… this can take up to a minute.'} />}
            </div>
          )}
        </>
      )}
      {onGpt && chatgpt?.showWelcome && <ChatGptWelcome />}
    </Modal>
  );
}

// ── Workflow ────────────────────────────────────────────────

interface WfStep { id: string; label: string; desc: string; forExts: 'pdf' | 'img' | 'any' }
const WF_STEPS: WfStep[] = [
  { id: 'ocr', label: 'Make searchable', desc: 'Recognize text in scanned PDFs', forExts: 'pdf' },
  { id: 'pdfCompress', label: 'Compress PDF', desc: 'Balanced quality, smaller file', forExts: 'pdf' },
  { id: 'toPdf', label: 'Convert to PDF', desc: 'One PDF per file', forExts: 'any' },
  { id: 'toJpg', label: 'Convert to JPG', desc: 'Small, works everywhere', forExts: 'img' },
  { id: 'toPng', label: 'Convert to PNG', desc: 'Lossless', forExts: 'img' },
  { id: 'stripMeta', label: 'Remove photo details', desc: 'Location, camera and dates', forExts: 'img' },
  { id: 'sanitize', label: 'Clean copy', desc: 'Strip all hidden details', forExts: 'any' },
  { id: 'zip', label: 'Add to ZIP', desc: 'Bundle the results', forExts: 'any' },
];
const IMG_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'tiff', 'tif', 'heic', 'heif', 'webp', 'avif']);

/**
 * The name the workflow leaves for the first file (or the ZIP): each step's
 * output name in turn, checked against the disk for "copy" de-duplication.
 */
function useWorkflowResult(paths: string[], order: string[]): string | null {
  const steps = wfOrder(order);
  const key = `${paths.join('\n')}\0${steps.join(',')}`;
  const [res, setRes] = useState<{ key: string; name: string } | null>(null);
  useEffect(() => {
    if (!steps.length || !paths.length) return;
    let live = true;
    const free = async (dir: string, name: string) => `${dir}/${(await invoke<string[]>('free_names', { dir, names: [name] }))[0] || name}`;
    void (async () => {
      let cur = paths[0];
      for (const step of steps) {
        if (step === 'zip') cur = await free(dirname(cur), paths.length === 1 ? wfZipName([cur]) : wfZipName(paths));
        else if (!wfPassThrough(step, cur)) cur = await free(dirname(cur), wfStepName(step, cur));
      }
      if (live) setRes({ key, name: basename(cur) });
    })().catch(() => {});
    return () => { live = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return res?.key === key ? res.name : null;
}

export function WorkflowModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const { runWorkflow } = useAppStore();
  const exts = paths.map(extOf);
  const allPdf = exts.length > 0 && exts.every(e => e === 'pdf');
  const allImg = exts.length > 0 && exts.every(e => IMG_EXTS.has(e));
  const applicable = WF_STEPS.filter(s => (s.forExts === 'any' || (s.forExts === 'pdf' && allPdf) || (s.forExts === 'img' && allImg))
    && !(s.id === 'toPdf' && allPdf));

  // An array, not a set: steps run in the order they were picked.
  const [order, setOrder] = useState<string[]>([]);
  const [status, setStatus] = useState<Record<string, 'run' | 'ok' | 'err'>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState(false);

  // ZIP stays last: it bundles what the other steps made.
  const toggle = (id: string) => setOrder(o => (o.includes(id) ? o.filter(x => x !== id) : wfOrder([...o, id])));
  const result = useWorkflowResult(paths, order);
  const zips = order.includes('zip');
  const run = async () => {
    setRunning(true);
    setDone(false);
    setStatus({});
    setErrors({});
    await runWorkflow(paths, order, (step, st, detail) => {
      setStatus(s => ({ ...s, [step]: st }));
      if (st === 'err' && detail) setErrors(e => ({ ...e, [step]: detail }));
    });
    setRunning(false);
    setDone(true);
  };

  return (
    <Modal title="Workflow" subtitle={paths.length === 1 ? basename(paths[0]) : plural(paths.length, 'file')} onClose={onClose} size="md" className="ft-modal"
      note={!order.length ? 'Tick steps in the order they should run. Each step works on what the one before it made.'
        : <>Leaves {result ? <b>“{result}”</b> : 'a new file'}{paths.length > 1 && !zips ? ` and ${plural(paths.length - 1, 'more file')} like it` : ''} next to the {paths.length > 1 ? 'originals' : 'original'}.{order.length > 1 ? ' Files made in between go to the Trash.' : ''}</>}
      footer={<>
        <button className="btn btn-ghost" onClick={onClose}>{done ? 'Close' : 'Cancel'}</button>
        <button className="btn btn-primary" disabled={running || order.length === 0} onClick={() => void run()}>
          {running ? 'Running…' : done ? 'Run Again' : order.length ? `Run ${plural(order.length, 'Step')}` : 'Run'}
        </button>
      </>}>
      <FileChips paths={paths} />
      <div className="wf-list">
        {applicable.map(s => {
          const at = order.indexOf(s.id);
          const st = status[s.id];
          return (
            <label key={s.id} className={`wf-step${at >= 0 ? ' on' : ''}`}>
              <input type="checkbox" disabled={running} checked={at >= 0} onChange={() => toggle(s.id)} />
              <span className="wf-num">{at >= 0 ? at + 1 : ''}</span>
              <span className="wf-text"><b>{s.label}</b><span>{errors[s.id] ?? s.desc}</span></span>
              <span className={`wf-status ${st ?? ''}`}>
                {st === 'run' ? <span className="spinner" /> : st === 'ok' ? '✓ Done' : st === 'err' ? '✕ Failed' : ''}
              </span>
            </label>
          );
        })}
      </div>
    </Modal>
  );
}

// ── Content search (Spotlight) ──────────────────────────────

export function FindModal({ dir, onClose }: { dir: string; onClose: () => void }) {
  const { navigate } = useAppStore();
  const [q, setQ] = useState('');
  const [results, setResults] = useState<string[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const seq = useRef(0);

  // Search as you type, a beat after the last key.
  useEffect(() => {
    const query = q.trim();
    if (query.length < 2) { setResults(null); setSearching(false); return; }
    const n = ++seq.current;
    setSearching(true);
    const t = setTimeout(() => {
      invoke<string[]>('content_search', { dir, query })
        .then(r => { if (n === seq.current) { setResults(r); setErr(null); } })
        .catch(e => { if (n === seq.current) setErr(String(e)); })
        .finally(() => { if (n === seq.current) setSearching(false); });
    }, 350);
    return () => clearTimeout(t);
  }, [q, dir]);

  const open = (p: string) => {
    void navigate(dirname(p)).then(() => useAppStore.setState({ selected: new Set([p]), cursorPath: p, anchorPath: p }));
    onClose();
  };
  const relDir = (p: string) => { const d = dirname(p); return d === dir ? '' : d.startsWith(`${dir}/`) ? d.slice(dir.length + 1) : d; };

  return (
    <Modal title="Search Inside Files" subtitle={`In “${basename(dir) || dir}” and its subfolders`} onClose={onClose} size="lg" className="ft-modal"
      note="Uses Spotlight, so it finds words inside documents, PDFs and notes. Click a result to show it."
      footer={<button className="btn btn-primary" onClick={onClose}>Done</button>}>
      <div className="fs-search">
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" strokeWidth="1.6" /><path d="M11 11l3.5 3.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
        <input className="modal-input" placeholder="Words or a phrase inside the files" value={q} autoFocus spellCheck={false}
          onChange={e => setQ(e.target.value)} aria-label="Search text" />
        {searching && <span className="spinner" />}
      </div>
      {err ? <ErrorCard title="Search failed" text={err} /> : results === null ? (
        <div className="ft-empty">Type at least two letters.<span>Results appear as you type.</span></div>
      ) : results.length === 0 ? (
        <div className="ft-empty">No files contain “{q.trim()}”.<span>Spotlight may still be indexing new files, or this folder may be excluded.</span></div>
      ) : (
        <>
          <div className="tool-hint">{plural(results.length, 'file')}</div>
          <div className="ft-list fs-list">
            {results.map(p => (
              <button type="button" key={p} className="fs-row" onClick={() => open(p)} title={p}>
                <FileIcon type={kindOf(p)} size={20} />
                <span className="lo-name"><span>{basename(p)}</span>{relDir(p) && <small>{relDir(p)}</small>}</span>
                <span className="fs-go">Show</span>
              </button>
            ))}
          </div>
        </>
      )}
    </Modal>
  );
}

// ── Convert to PDF ──────────────────────────────────────────

const OFFICE = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'rtf', 'pages', 'numbers', 'key']);

export function ToPdfModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const convertToPdf = useAppStore(s => s.convertToPdf);
  const [busy, setBusy] = useState(false);
  const run = async () => { setBusy(true); await convertToPdf(paths); setBusy(false); onClose(); };
  const office = paths.some(p => OFFICE.has(extOf(p)));
  return (
    <Modal title="Convert to PDF" subtitle={plural(paths.length, 'file')} onClose={onClose} size="md" className="ft-modal"
      note={paths.length === 1 ? <>Saves <OutName dir={dirname(paths[0])} name={`${stemOf(paths[0])}.pdf`} /> next to the original.</> : <>Saves a PDF next to each file. The originals stay.</>}
      footer={<>
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy} onClick={() => void run()}>{busy ? 'Converting…' : paths.length === 1 ? 'Convert' : `Convert ${paths.length} Files`}</button>
      </>}>
      <div className="ft-list br-list">
        {paths.slice(0, 50).map(p => (
          <div key={p} className="br-item changed">
            <span className="br-from"><FileIcon type={kindOf(p)} size={14} />{basename(p)}</span>
            <span className="br-to-arrow">→</span>
            <span className="br-to"><FileIcon type="pdf" size={14} /> {stemOf(p)}.pdf</span>
          </div>
        ))}
        {paths.length > 50 && <div className="br-item og-more">and {paths.length - 50} more</div>}
      </div>
      {office && <div className="tool-hint">Word, Excel and PowerPoint files keep their layout when LibreOffice is installed. Without it, only the text is kept.</div>}
    </Modal>
  );
}

// ── Checksums ───────────────────────────────────────────────

export function ChecksumsModal({ path, onClose }: { path: string; onClose: () => void }) {
  const copy = useCopy();
  const [hashes, setHashes] = useState<HashEntry[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [expected, setExpected] = useState('');

  useEffect(() => {
    let dead = false;
    invoke<HashEntry[]>('hash_file', { path })
      .then(h => { if (!dead) setHashes(h); })
      .catch(e => { if (!dead) setErr(String(e)); });
    return () => { dead = true; };
  }, [path]);

  // Checked right here as you paste: no button, no round trip.
  const want = expected.trim().toLowerCase().replace(/\s+/g, '');
  const match = want && hashes ? hashes.find(h => h.hex.toLowerCase() === want) : undefined;

  return (
    <Modal title="Checksums" subtitle={basename(path)} onClose={onClose} size="md" className="ft-modal"
      note="Compare with the checksum on the download page to be sure the file arrived intact."
      footer={<button className="btn btn-primary" onClick={onClose}>Done</button>}>
      <Field label="Checksum to check against" stack>
        <input className="modal-input ck-input" placeholder="Paste it here" value={expected} autoFocus spellCheck={false}
          onChange={e => setExpected(e.target.value)} />
      </Field>
      {want && hashes && (match ? (
        <div className="validate-card ok">
          <span className="validate-icon" aria-hidden="true">✓</span>
          <div><b>It matches ({match.algo})</b><div className="tool-hint">This is exactly the file that checksum describes.</div></div>
        </div>
      ) : (
        <div className="validate-card bad">
          <span className="validate-icon" aria-hidden="true">!</span>
          <div><b>It doesn't match</b><div className="tool-hint">The file differs from the one that checksum came from — or it was copied incompletely. Check you pasted the whole value.</div></div>
        </div>
      ))}
      {err ? <ErrorCard text={err} /> : !hashes ? <Loading text="Reading the whole file…" /> : (
        <div className="ck-list">
          {hashes.map(h => (
            <div key={h.algo} className={`ck-row${match?.algo === h.algo ? ' on' : ''}`}>
              <span className="ck-algo">{h.algo}</span>
              <code className="ck-hex" title={h.hex}>{h.hex}</code>
              <button className="btn btn-ghost btn-sm" onClick={() => copy(h.hex, `Copied ${h.algo}`)}>Copy</button>
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

// ── Secure delete ───────────────────────────────────────────

const PASSES: [number, string, string][] = [
  [1, 'Once', 'Zeros over the data. Enough for almost everyone.'],
  [3, '3 times', 'Slower, for extra peace of mind.'],
  [7, '7 times', 'Slowest. Old government standard.'],
];

export function SecureDeleteModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const secureDelete = useAppStore(s => s.secureDelete);
  const [passes, setPasses] = useState(1);
  const [confirmText, setConfirmText] = useState('');
  const [busy, setBusy] = useState(false);
  const ok = confirmText.trim().toLowerCase() === 'delete';

  const run = async () => {
    if (!ok) return;
    setBusy(true);
    if (await secureDelete(paths, passes)) onClose();
    setBusy(false);
  };

  return (
    <Modal title="Erase Permanently" subtitle={paths.length === 1 ? basename(paths[0]) : plural(paths.length, 'file')} onClose={onClose} size="md" className="ft-modal"
      note={<b className="hash-miss">This can't be undone and skips the Trash.</b>}
      footer={<>
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary danger" disabled={busy || !ok} onClick={() => void run()}>{busy ? 'Erasing…' : `Erase ${plural(paths.length, 'File')}`}</button>
      </>}>
      <FileChips paths={paths} />
      <div className="sd-warn">
        The contents are written over before the file is removed, so recovery tools can't bring it back. On SSDs the drive may keep old copies internally; FileVault encryption is what fully protects those.
      </div>
      <div className="opt-cards sd-passes" role="radiogroup" aria-label="Overwrite">
        {PASSES.map(([n, title, desc]) => (
          <button key={n} role="radio" aria-checked={passes === n} className={`opt-card${passes === n ? ' on' : ''}`} onClick={() => setPasses(n)}>
            <b>{title}</b><span>{desc}</span>
          </button>
        ))}
      </div>
      <Field label={'Type “delete” to confirm'} stack>
        <input className="modal-input" value={confirmText} onChange={e => setConfirmText(e.target.value)} spellCheck={false} autoComplete="off"
          onKeyDown={e => { if (e.key === 'Enter') void run(); }} />
      </Field>
    </Modal>
  );
}

// ── Compress ────────────────────────────────────────────────

type ArchiveFmt = 'zip' | '7z' | 'tar.gz';
const FORMATS: [ArchiveFmt, string, string][] = [
  ['zip', 'ZIP', 'Opens on any computer with a double-click.'],
  ['7z', '7z', 'Usually the smallest. Needs an app like Keka to open.'],
  ['tar.gz', 'tar.gz', 'For Linux and developer tools. No password.'],
];

interface PackGroup { id: string; count: number; bytes: number; examples: string[]; skipped: boolean }
interface PackPlan { files: [string, number][]; file_count: number; total: number; groups: PackGroup[]; biggest: [string, number][]; bad_names: string[] }

/** Leave-out groups found by pack_plan: title, what's usually in them, and a name for mid-sentence. */
export const PACK_GROUPS: Record<string, [string, string, string]> = {
  clutter: ['Mac clutter', '.DS_Store, ._ files, Office lock files', 'Mac clutter'],
  git: ['Git history', '.git folders', 'Git history'],
  deps: ['Downloaded packages', 'node_modules, virtual environments — anyone can reinstall these', 'downloaded packages'],
  build: ['Build output and caches', '__pycache__, .class files, build folders', 'build output'],
  editor: ['Editor settings', '.vscode, .idea, swap files', 'editor settings'],
  secrets: ['Passwords and keys', '.env files, private keys', 'passwords and keys'],
  ignored: ['Listed in .gitignore', 'Files the project says to keep out of Git', 'files listed in .gitignore'],
};
const groupWords = (gs: PackGroup[]) => gs.map(g => PACK_GROUPS[g.id]?.[2] ?? g.id).join(', ');
const SUBMIT_SKIP = Object.keys(PACK_GROUPS);
/** Uploads bigger than this get a "check the limit" warning. */
const BIG_UPLOAD = 25 * 1024 * 1024;

/** "hw3/node_modules" → "node_modules" when everything sits under one folder. */
const insideName = (rel: string, oneRoot: boolean) => (oneRoot ? rel.split('/').slice(1).join('/') || rel : rel);

export function CompressModal({ paths, submit, onClose }: { paths: string[]; submit?: boolean; onClose: () => void }) {
  const compressItems = useAppStore(s => s.compressItems);
  const [format, setFormat] = useState<ArchiveFmt>('zip');
  const [level, setLevel] = useState<'fast' | 'balanced' | 'max'>('balanced');
  const [lock, setLock] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState(paths.length === 1 ? stemOf(paths[0]) : 'Archive');
  const [skip, setSkip] = useState<Set<string>>(() => new Set(submit ? SUBMIT_SKIP : ['clutter']));
  const [plan, setPlan] = useState<PackPlan | null>(null);
  const [planErr, setPlanErr] = useState<string | null>(null);
  const [checking, setChecking] = useState(true);
  const [showFiles, setShowFiles] = useState(!!submit);
  const [choosing, setChoosing] = useState(!!submit);
  const dest = dirname(paths[0]);
  const oneRoot = paths.length === 1;

  useEffect(() => {
    let live = true;
    setChecking(true);
    invoke<PackPlan>('pack_plan', { paths, skip: [...skip] })
      .then(p => { if (live) { setPlan(p); setPlanErr(null); } }, e => { if (live) setPlanErr(String(e)); })
      .finally(() => { if (live) setChecking(false); });
    return () => { live = false; };
  }, [paths, skip]);

  const typed = name.trim().replace(/[/:]/g, '-').replace(/\.(zip|7z|tar\.gz|tgz)$/i, '').trim();
  const fileName = `${typed && !typed.startsWith('.') ? typed : (paths.length === 1 ? stemOf(paths[0]) : 'Archive')}.${format}`;
  const canLock = format !== 'tar.gz';
  const pw = canLock && lock ? password : '';
  const leftOut = plan?.groups.filter(g => g.skipped).reduce((a, g) => [a[0] + g.count, a[1] + g.bytes], [0, 0]) ?? [0, 0];
  const keptSecrets = plan?.groups.find(g => g.id === 'secrets' && !g.skipped);
  const empty = plan !== null && plan.file_count === 0;

  const toggle = (id: string) => setSkip(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const run = async () => {
    setBusy(true);
    const lvl = level === 'fast' ? 1 : level === 'max' ? 9 : undefined;
    await compressItems(paths, dest, lvl, pw || undefined, format, { skip: [...skip], name: typed || undefined });
    setBusy(false);
    onClose();
  };

  return (
    <Modal title={submit ? 'Zip for Submission' : 'Compress'} subtitle={paths.length === 1 ? basename(paths[0]) : plural(paths.length, 'item')} onClose={onClose} size="md" className="ft-modal"
      note={<>Saves <OutName dir={dest} name={fileName} /> {dest === useAppStore.getState().currentPath ? 'in this folder' : `in “${basename(dest)}”`}{plan ? ` · ${size(plan.total)} of files before compressing` : ''}.</>}
      footer={<>
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || empty || (lock && canLock && !password)} onClick={() => void run()}>{busy ? 'Compressing…' : `Create ${format.toUpperCase()}`}</button>
      </>}>
      <FileChips paths={paths} />
      <Field label="Name" stack>
        <span className="pk-name">
          <input className="modal-input" value={name} onChange={e => setName(e.target.value)} spellCheck={false} aria-label="Archive name"
            onKeyDown={e => { if (e.key === 'Enter' && !busy && !empty) void run(); }} />
          <span className="pk-ext">.{format}</span>
        </span>
      </Field>
      {planErr ? <ErrorCard title="Couldn't look inside" text={planErr} /> : !plan ? <Loading text="Checking what's inside…" /> : (
        <div className={`pk-plan${checking ? ' pk-busy' : ''}`}>
          {plan.groups.length > 0 && !choosing && (
            <div className="pk-collapsed">
              <span>
                {plan.groups.some(g => g.skipped)
                  ? <>Leaving out {groupWords(plan.groups.filter(g => g.skipped))}.</>
                  : <>Everything goes in.</>}
                {plan.groups.some(g => !g.skipped) && <> Also found: {groupWords(plan.groups.filter(g => !g.skipped))}.</>}
              </span>
              <button className="link-btn" onClick={() => setChoosing(true)}>Choose…</button>
            </div>
          )}
          {plan.groups.length > 0 && choosing && (
            <div className="pk-groups" role="group" aria-label="Leave out">
              <div className="pk-head">Leave out</div>
              {plan.groups.map(g => {
                const [title, desc] = PACK_GROUPS[g.id] ?? [g.id, ''];
                const ex = g.examples.map(e => insideName(e, oneRoot));
                return (
                  <label key={g.id} className={`pk-group${g.id === 'secrets' ? ' pk-warn' : ''}`}>
                    <input type="checkbox" checked={skip.has(g.id)} onChange={() => toggle(g.id)} />
                    <span className="pk-group-text">
                      <b>{title}</b>
                      <small title={ex.join('\n') || desc}>{ex.length ? ex.join(', ') : desc}</small>
                    </span>
                    <span className="pk-group-size">{g.skipped ? `${plural(g.count, 'file')} · ${size(g.bytes)}` : 'keeping'}</span>
                  </label>
                );
              })}
            </div>
          )}
          <div className="pk-summary">
            <span><b>{plural(plan.file_count, 'file')}</b> going in · {size(plan.total)}{leftOut[0] > 0 && <> · leaving out {plural(leftOut[0], 'file')} ({size(leftOut[1])})</>}</span>
            {plan.file_count > 0 && (
              <button className="link-btn" aria-expanded={showFiles} onClick={() => setShowFiles(!showFiles)}>{showFiles ? 'Hide files' : 'Show files'}</button>
            )}
          </div>
          {showFiles && plan.file_count > 0 && (
            <>
              <ul className="ar-files" aria-label="Files going in">
                {plan.files.map(([f, sz]) => {
                  const shown = insideName(f, oneRoot);
                  const cut = shown.lastIndexOf('/');
                  return (
                    <li key={f} title={f}>
                      <FileIcon type={kindOf(f)} size={14} />
                      <span className="ar-file-name">{cut >= 0 && <span className="ar-file-dir">{shown.slice(0, cut + 1)}</span>}{shown.slice(cut + 1)}</span>
                      <small>{size(sz)}</small>
                    </li>
                  );
                })}
              </ul>
              {plan.file_count > plan.files.length && <div className="tool-hint">Showing the first {plan.files.length.toLocaleString()} of {plan.file_count.toLocaleString()} files.</div>}
            </>
          )}
          {empty && <ErrorCard title="Nothing left to pack" text="Every file is in a group you're leaving out. Untick one above." />}
          {(keptSecrets || plan.bad_names.length > 0 || plan.total > BIG_UPLOAD) && (
            <div className="ar-flags">
              <div className="ar-flags-head">⚠ Worth a look before you {submit ? 'hand this in' : 'share this'}</div>
              {keptSecrets && (
                <div className="ar-flag"><span>{keptSecrets.examples.map(e => insideName(e, oneRoot)).join(', ')}</span><small>may hold passwords or keys</small></div>
              )}
              {plan.bad_names.map(n => (
                <div key={n} className="ar-flag"><span>{insideName(n, oneRoot)}</span><small>name won't open on Windows</small></div>
              ))}
              {plan.total > BIG_UPLOAD && plan.biggest.slice(0, 3).map(([f, sz]) => (
                <div key={f} className="ar-flag"><span>{insideName(f, oneRoot)}</span><small>{size(sz)} · course sites often cap uploads</small></div>
              ))}
            </div>
          )}
        </div>
      )}
      <div className="opt-cards" role="radiogroup" aria-label="Format">
        {FORMATS.map(([k, title, desc]) => (
          <button key={k} role="radio" aria-checked={format === k} className={`opt-card${format === k ? ' on' : ''}`} onClick={() => setFormat(k)}>
            <b>{title}</b><span>{desc}</span>
          </button>
        ))}
      </div>
      <Field label="Compression" stack>
        <ModeTabs modes={[['fast', 'Faster'], ['balanced', 'Balanced'], ['max', 'Smallest']] as const} value={level} onChange={setLevel} />
      </Field>
      {canLock && (
        <div className="cz-lock">
          <label className="tool-check"><input type="checkbox" checked={lock} onChange={e => setLock(e.target.checked)} />Protect with a password</label>
          {lock && (
            <>
              <PasswordInput value={password} onChange={setPassword} autoFocus label="Archive password" placeholder="Password" />
              <div className="tool-hint">Encrypted with AES-256.{format === 'zip' ? ' To open a protected ZIP on a Mac you may need an app like Keka or The Unarchiver.' : ''}</div>
            </>
          )}
        </div>
      )}
    </Modal>
  );
}

// ── Archive contents ────────────────────────────────────────

export function ArchiveInfoModal({ path, onClose }: { path: string; onClose: () => void }) {
  const extractArchive = useAppStore(s => s.extractArchive);
  const [info, setInfo] = useState<ArchiveAnalysis | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [only, setOnly] = useState<string | null>(null);

  useEffect(() => {
    let dead = false;
    invoke<ArchiveAnalysis>('analyze_archive', { path })
      .then(a => { if (!dead) setInfo(a); })
      .catch(e => { if (!dead) setErr(String(e)); });
    return () => { dead = true; };
  }, [path]);

  const saved = info && info.uncompressed_size > 0 ? Math.round((1 - info.archive_size / info.uncompressed_size) * 100) : 0;
  const extract = async () => { setBusy(true); await extractArchive(path); setBusy(false); onClose(); };

  const typeOf = (f: string) => { const b = f.split('/').pop() ?? f; const i = b.lastIndexOf('.'); return i > 0 ? b.slice(i + 1).toLowerCase() : '(none)'; };
  const shown = info ? (only === null ? info.files : info.files.filter(([f]) => typeOf(f) === only)) : [];

  return (
    <Modal title="What's in This Archive" subtitle={basename(path)} onClose={onClose} size="md" className="ft-modal"
      note={<>Extract unpacks it into a new folder, <OutName dir={dirname(path)} name={archiveStem(path)} />, next to the archive.</>}
      footer={<>
        <button className="btn btn-ghost" onClick={onClose}>Close</button>
        <button className="btn btn-primary" disabled={busy || !info} onClick={() => void extract()}>{busy ? 'Extracting…' : 'Extract'}</button>
      </>}>
      {err ? <ErrorCard title="Couldn't read the archive" text={err} /> : !info ? <Loading text="Reading the archive…" /> : (
        <>
          <div className="ar-stats">
            <div><b>{info.file_count.toLocaleString()}</b><span>{info.file_count === 1 ? 'file' : 'files'}</span></div>
            <div><b>{info.dir_count.toLocaleString()}</b><span>{info.dir_count === 1 ? 'folder' : 'folders'}</span></div>
            <div><b>{size(info.uncompressed_size)}</b><span>unpacked</span></div>
            <div><b>{size(info.archive_size)}</b><span>{saved > 0 ? `packed · ${saved}% smaller` : 'packed'}</span></div>
          </div>
          {info.files.length > 0 && (
            <div className="ar-files-wrap">
              {info.top_types.length > 1 && (
                <div className="chip-row ar-types" role="group" aria-label="Show only one kind">
                  <button className={`chip${only === null ? ' active' : ''}`} aria-pressed={only === null} onClick={() => setOnly(null)}>All · {info.file_count.toLocaleString()}</button>
                  {info.top_types.map(([t, n]) => (
                    <button key={t} className={`chip${only === t ? ' active' : ''}`} aria-pressed={only === t} onClick={() => setOnly(only === t ? null : t)}>
                      <FileIcon type={kindOf(`x.${t}`)} size={13} />{t === '(none)' ? 'no extension' : t} · {n}
                    </button>
                  ))}
                </div>
              )}
              <ul className="ar-files" aria-label="Files inside">
                {shown.map(([f, sz]) => {
                  const cut = f.lastIndexOf('/');
                  return (
                    <li key={f} title={f}>
                      <FileIcon type={kindOf(f)} size={14} />
                      <span className="ar-file-name">{cut >= 0 && <span className="ar-file-dir">{f.slice(0, cut + 1)}</span>}{f.slice(cut + 1)}</span>
                      <small>{size(sz)}</small>
                    </li>
                  );
                })}
              </ul>
              {info.file_count > info.files.length && <div className="tool-hint">Showing the first {info.files.length.toLocaleString()} of {info.file_count.toLocaleString()} files.</div>}
            </div>
          )}
          {info.flags.length === 0 ? (
            <div className="validate-card ok">
              <span className="validate-icon" aria-hidden="true">✓</span>
              <div><b>Nothing suspicious</b><div className="tool-hint">No apps, scripts, hidden paths or oversized files that would be a worry.</div></div>
            </div>
          ) : (
            <div className="ar-flags">
              <div className="ar-flags-head">⚠ {plural(info.flags.length, 'item')} worth a look before you open or share this</div>
              {info.flags.map(f => (
                <div key={f.path + f.reason} className="ar-flag">
                  <span title={f.path}>{f.path}</span>
                  <small>{f.reason}</small>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </Modal>
  );
}

// ── Duplicates ──────────────────────────────────────────────

export function DuplicatesModal() {
  const { dupesOpen, dupesScanning, dupesTrashing, dupeGroups, dupeChecked, setDupeChecked, trashDupes, closeDupes, revealPath } = useAppStore();
  if (!dupesOpen) return null;

  const waste = dupeGroups.reduce((acc, g) => acc + g.size * g.paths.filter(p => dupeChecked.has(p)).length, 0);
  const possible = dupeGroups.reduce((acc, g) => acc + g.size * (g.paths.length - 1), 0);
  const toggle = (p: string) => {
    const next = new Set(dupeChecked);
    if (next.has(p)) next.delete(p); else next.add(p);
    setDupeChecked(next);
  };
  const keepOne = () => setDupeChecked(new Set(dupeGroups.flatMap(g => g.paths.slice(1))));
  const keepAll = () => setDupeChecked(new Set());

  return (
    <Modal title="Duplicate Files" subtitle={dupesScanning ? 'Looking…' : dupeGroups.length ? `${plural(dupeGroups.length, 'set')} of identical files · up to ${size(possible)} to free` : undefined}
      onClose={closeDupes} size="lg" className="ft-modal"
      note={dupeChecked.size ? <><b>{plural(dupeChecked.size, 'copy', 'copies')} · {size(waste)}</b> will go to the Trash. Unticked files are kept.</> : 'Tick the copies you don’t need. Unticked files are kept.'}
      footer={<>
        <button className="btn btn-ghost" onClick={closeDupes}>Done</button>
        {dupeGroups.length > 0 && (
          <button className="btn btn-primary danger" disabled={!dupeChecked.size || dupesTrashing} onClick={() => void trashDupes()}>
            {dupesTrashing ? 'Moving…' : dupeChecked.size ? `Move ${dupeChecked.size} to Trash` : 'Move to Trash'}
          </button>
        )}
      </>}>
      {dupesScanning ? <Loading text="Comparing file contents… big folders take a moment." /> : dupeGroups.length === 0 ? (
        <div className="validate-card ok">
          <span className="validate-icon" aria-hidden="true">✓</span>
          <div><b>No duplicates</b><div className="tool-hint">Every file here has different contents.</div></div>
        </div>
      ) : (
        <>
          <div className="chip-row" style={{ margin: 0 }}>
            <button className="chip" onClick={keepOne}>Keep one of each</button>
            <button className="chip" onClick={keepAll}>Keep everything</button>
          </div>
          <div className="du-groups">
            {dupeGroups.map((g, gi) => (
              <div key={gi} className="du-group">
                <div className="du-group-head">
                  <FileIcon type={kindOf(g.paths[0])} size={18} />
                  <b>{basename(g.paths[0])}</b>
                  <span>{size(g.size)} × {g.paths.length}</span>
                </div>
                {g.paths.map(p => {
                  const trash = dupeChecked.has(p);
                  return (
                    <label key={p} className={`du-row${trash ? ' trash' : ''}`} title={p}>
                      <input type="checkbox" checked={trash} onChange={() => toggle(p)} />
                      <span className="lo-name"><span>{basename(p)}</span><small className="du-path">{shortDir(dirname(p))}</small></span>
                      <span className={`du-tag${trash ? ' trash' : ''}`}>{trash ? 'Trash' : 'Keep'}</span>
                      <span className="ft-actions" onClick={e => e.preventDefault()}>
                        <button className="btn btn-ghost btn-sm" onClick={() => { closeDupes(); void revealPath(p); }}>Show</button>
                      </span>
                    </label>
                  );
                })}
              </div>
            ))}
          </div>
        </>
      )}
    </Modal>
  );
}
