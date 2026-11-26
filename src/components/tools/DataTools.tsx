import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../../store';
import { markdownHtml } from '../../markdown';
import { type DiffOp, tokenDiff } from './textDiff';
import { Buttons, Field, Modal, ModeTabs, OutName, basename, dirname, extOf } from './Modal';

/**
 * Data and text dialogs: table preview + convert, validate, word count,
 * encoding/line endings, find & replace across files. Markdown export is a
 * plain function the menu calls directly.
 */

export const DATA_EXTS = new Set(['csv', 'tsv', 'json', 'jsonl', 'ndjson', 'yaml', 'yml', 'xlsx', 'xlsm', 'xls', 'xlsb', 'ods']);
export const STRUCTURED_EXTS = new Set(['json', 'jsonl', 'ndjson', 'yaml', 'yml', 'xml', 'plist', 'svg']);
export const VALIDATE_EXTS = new Set([...STRUCTURED_EXTS, 'csv', 'tsv']);
export const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml', 'xml', 'html', 'htm', 'css', 'js', 'ts', 'tsx', 'jsx',
  'py', 'rb', 'rs', 'go', 'java', 'c', 'h', 'cpp', 'hpp', 'swift', 'kt', 'sh', 'zsh', 'ini', 'toml', 'conf', 'cfg', 'log',
  'srt', 'vtt', 'sql', 'svg', 'plist', 'tex', 'env',
]);
/** Documents word count understands (text plus what textutil/PDFKit read). */
export const WORDCOUNT_EXTS = new Set([...TEXT_EXTS, 'rtf', 'rtfd', 'doc', 'docx', 'odt', 'pdf', 'pages', 'webarchive']);
export const MD_EXTS = new Set(['md', 'markdown', 'mdown', 'mkd']);

/** The data formats a file can become (minus its own). */
export function convertTargets(ext: string): [string, string][] {
  const all: [string, string][] = [['json', 'JSON'], ['csv', 'CSV'], ['xlsx', 'Excel (.xlsx)'], ['yaml', 'YAML']];
  const own = ext === 'yml' ? 'yaml' : ['xlsm', 'xls', 'xlsb', 'ods'].includes(ext) ? '' : ext;
  return all.filter(([k]) => k !== own);
}

const fmtNum = (n: number) => n.toLocaleString();

// ── Table preview ───────────────────────────────────────────

interface TablePreview { sheets: string[]; header: string[]; rows: string[][]; totalRows: number }

export function DataPreviewModal({ path, onClose }: { path: string; onClose: () => void }) {
  const toolRun = useAppStore(s => s.toolRun);
  const addToast = useAppStore(s => s.addToast);
  const [sheet, setSheet] = useState(0);
  const [data, setData] = useState<TablePreview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const ext = extOf(path);

  useEffect(() => {
    let dead = false;
    invoke<TablePreview>('data_preview', { path, sheet, limit: 500 })
      .then(d => { if (!dead) setData(d); })
      .catch(e => { if (!dead) setErr(String(e)); });
    return () => { dead = true; };
  }, [path, sheet]);

  const convert = async (to: string) => {
    setBusy(to);
    const out = await toolRun('data_convert', { paths: [path], to }, `Converted to ${to.toUpperCase()}`);
    setBusy(null);
    if (out) onClose();
  };

  const q = filter.trim().toLowerCase();
  const rows = data ? data.rows.map((r, i) => [i, r] as const).filter(([, r]) => !q || r.some(c => c.toLowerCase().includes(q))) : [];
  const copy = () => {
    if (!data) return;
    // Tab-separated pastes as cells into Numbers, Excel and Google Sheets.
    const clean = (c: string) => c.replace(/[\t\n\r]+/g, ' ');
    const text = [data.header, ...rows.map(([, r]) => data.header.map((_, c) => r[c] ?? ''))].map(r => r.map(clean).join('\t')).join('\n');
    void navigator.clipboard.writeText(text);
    addToast(`Copied ${fmtNum(rows.length)} row${rows.length === 1 ? '' : 's'} — paste into a spreadsheet`, 'success');
  };

  return (
    <Modal
      title="Preview Table"
      subtitle={data ? `${basename(path)} · ${fmtNum(data.totalRows)} row${data.totalRows !== 1 ? 's' : ''} × ${data.header.length} column${data.header.length !== 1 ? 's' : ''}${data.totalRows > data.rows.length ? ` · showing the first ${fmtNum(data.rows.length)}` : ''}` : `${basename(path)} · reading…`}
      onClose={onClose}
      size="xl"
      className="data-preview-modal"
      note={<>Convert saves a copy next to the original{data && data.sheets.length > 1 ? ' (each sheet becomes its own CSV)' : ''}{q ? ', with every row, not just the ones the filter shows' : ''}.</>}
      footer={
        <>
          <span className="tool-hint">Convert to</span>
          {convertTargets(ext).map(([k, label]) => (
            <button key={k} className="btn btn-ghost" disabled={!!busy || !!err} onClick={() => void convert(k)}>{busy === k ? 'Converting…' : label}</button>
          ))}
          <button className="btn btn-primary" onClick={onClose}>Done</button>
        </>
      }
    >
      {err ? (
        <div className="modal-text hash-miss">Couldn't read this file: {err}</div>
      ) : !data ? (
        <div className="modal-text">Reading…</div>
      ) : (
        <>
          <div className="st-row">
            {data.sheets.length > 1 && (
              <ModeTabs modes={data.sheets.map((sh, i) => [String(i), sh] as const)} value={String(sheet)} onChange={v => setSheet(Number(v))} />
            )}
            <input className="modal-input dp-filter" placeholder="Filter rows…" value={filter} onChange={e => setFilter(e.target.value)} spellCheck={false} aria-label="Filter rows" />
            {q && <span className="tool-hint">{fmtNum(rows.length)} match{rows.length === 1 ? '' : 'es'}</span>}
            <button className="btn btn-ghost btn-sm" onClick={copy} disabled={!rows.length} title="Copy as tab-separated text for pasting into a spreadsheet">Copy Table</button>
          </div>
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th className="data-rownum" />
                  {data.header.map((h, i) => <th key={i}>{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {rows.map(([i, r]) => (
                  <tr key={i}>
                    <td className="data-rownum">{i + 1}</td>
                    {data.header.map((_, c) => <td key={c}>{r[c] ?? ''}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
            {!rows.length && <div className="pe-empty">{q ? 'No rows match.' : 'This sheet is empty.'}</div>}
          </div>
        </>
      )}
    </Modal>
  );
}

// ── Validate ────────────────────────────────────────────────

interface Validation { ok: boolean; kind: string; message: string; line: number | null; column: number | null; excerpt: string | null }

export function ValidateModal({ path, onClose }: { path: string; onClose: () => void }) {
  const toolRun = useAppStore(s => s.toolRun);
  const [res, setRes] = useState<Validation | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const ext = extOf(path);

  useEffect(() => {
    invoke<Validation>('data_validate', { path }).then(setRes).catch(e => setErr(String(e)));
  }, [path]);

  const format = async (mode: string) => {
    const verb = mode === 'minify' ? 'Minified' : mode === 'sort' ? 'Sorted keys of' : 'Formatted';
    if (await toolRun('data_format', { path, mode }, verb)) onClose();
  };

  const canFormat = !!res?.ok && STRUCTURED_EXTS.has(ext);
  const sortable = ext !== 'xml' && ext !== 'plist' && ext !== 'svg';
  return (
    <Modal title="Check Syntax" subtitle={basename(path)} onClose={onClose} size="md"
      note={canFormat ? 'Format, Minify and Sort Keys save a copy next to the original.' : undefined}
      footer={
        <>
          {canFormat && (
            <>
              <button className="btn btn-ghost" onClick={() => void format('pretty')} title="Indent neatly, one item per line">Format</button>
              <button className="btn btn-ghost" onClick={() => void format('minify')} title="Remove all spacing to make it as small as possible">Minify</button>
              {sortable && <button className="btn btn-ghost" onClick={() => void format('sort')} title="Put object keys in A–Z order">Sort Keys</button>}
            </>
          )}
          <button className="btn btn-primary" onClick={onClose}>Done</button>
        </>
      }>
      {err ? (
        <div className="modal-text hash-miss">{err}</div>
      ) : !res ? (
        <div className="modal-text">Checking…</div>
      ) : res.ok ? (
        <div className="validate-card ok">
          <span className="validate-icon" aria-hidden="true">✓</span>
          <div><b>Valid {res.kind}</b><div className="tool-hint">{res.message}</div></div>
        </div>
      ) : (
        <>
          <div className="validate-card bad">
            <span className="validate-icon" aria-hidden="true">!</span>
            <div>
              <b>There's a mistake in this {res.kind}{res.line != null && <> on line {res.line}{res.column != null ? `, column ${res.column}` : ''}</>}</b>
              <div className="tool-hint">{res.message}</div>
            </div>
          </div>
          {res.excerpt != null && (
            <pre className="validate-excerpt">
              {res.excerpt}
              {res.column != null && res.column > 0 && `\n${' '.repeat(Math.max(0, res.column - 1))}^`}
            </pre>
          )}
        </>
      )}
    </Modal>
  );
}

// ── Word count ──────────────────────────────────────────────

interface TextStats {
  path: string; words: number; characters: number; charactersNoSpaces: number;
  lines: number; paragraphs: number; sentences: number; readingMinutes: number; error: string | null;
}

const readingTime = (m: number) => (m < 1 ? '< 1 min' : m < 60 ? `${Math.round(m)} min` : `${Math.floor(m / 60)} h ${Math.round(m % 60)} min`);

/** Where Word Count remembers its word limit (Settings → Tools shows it). */
export const WORD_LIMIT_KEY = 'wc_limit';

export function TextStatsModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const addToast = useAppStore(s => s.addToast);
  const [stats, setStats] = useState<TextStats[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [limit, setLimit] = useState(() => { try { return Number(localStorage.getItem(WORD_LIMIT_KEY)) || 0; } catch { return 0; } });
  useEffect(() => { try { localStorage.setItem(WORD_LIMIT_KEY, String(limit)); } catch { /* storage off */ } }, [limit]);

  useEffect(() => {
    invoke<TextStats[]>('text_stats', { paths }).then(setStats).catch(e => setErr(String(e)));
  }, [paths]);

  const ok = (stats ?? []).filter(s => !s.error);
  const total = ok.reduce(
    (a, s) => ({
      words: a.words + s.words, characters: a.characters + s.characters, charactersNoSpaces: a.charactersNoSpaces + s.charactersNoSpaces,
      sentences: a.sentences + s.sentences, paragraphs: a.paragraphs + s.paragraphs, lines: a.lines + s.lines, readingMinutes: a.readingMinutes + s.readingMinutes,
    }),
    { words: 0, characters: 0, charactersNoSpaces: 0, sentences: 0, paragraphs: 0, lines: 0, readingMinutes: 0 },
  );

  const copy = () => {
    const t = ok.length === 1 ? ok[0] : total;
    void navigator.clipboard.writeText(
      `Words: ${t.words}\nCharacters: ${t.characters}\nCharacters (no spaces): ${t.charactersNoSpaces}\nSentences: ${t.sentences}\nParagraphs: ${t.paragraphs}\nLines: ${t.lines}\nReading time: ${readingTime(t.readingMinutes)}`,
    );
    addToast('Copied counts', 'success');
  };

  const Row = ({ label, s }: { label: string; s: Omit<TextStats, 'path' | 'error'> }) => (
    <tr>
      <td className="stats-name" title={label}>{label}</td>
      <td>{fmtNum(s.words)}</td>
      <td>{fmtNum(s.characters)}</td>
      <td>{fmtNum(s.charactersNoSpaces)}</td>
      <td>{fmtNum(s.sentences)}</td>
      <td>{fmtNum(s.paragraphs)}</td>
      <td>{readingTime(s.readingMinutes)}</td>
    </tr>
  );

  const one = ok.length === 1 && stats?.length === 1 ? ok[0] : null;
  const t = one ?? total;
  const over = limit > 0 ? t.words - limit : 0;
  return (
    <Modal title="Word Count" subtitle={paths.length === 1 ? basename(paths[0]) : `${paths.length} files`} onClose={onClose} size="lg"
      footer={
        <>
          <button className="btn btn-ghost" disabled={!ok.length} onClick={copy}>Copy Counts</button>
          <button className="btn btn-primary" onClick={onClose}>Done</button>
        </>
      }>
      {err ? (
        <div className="modal-text hash-miss">{err}</div>
      ) : !stats ? (
        <div className="modal-text">Counting…</div>
      ) : (
        <>
          <div className="stats-big">
            {([
              ['Words', fmtNum(t.words)], ['Characters', fmtNum(t.characters)], ['Without spaces', fmtNum(t.charactersNoSpaces)],
              ['Sentences', fmtNum(t.sentences)], ['Paragraphs', fmtNum(t.paragraphs)], ['Reading time', readingTime(t.readingMinutes)],
              ['Speaking time', readingTime(t.words / 130)], ['Pages', `≈ ${pagesOf(t.words / 500)} single · ${pagesOf(t.words / 250)} double`],
            ] as const).map(([k, v]) => (
              <div key={k} className="stats-cell"><div className={`stats-num${String(v).length > 12 ? ' small' : ''}`}>{v}</div><div className="tool-hint">{k}</div></div>
            ))}
          </div>
          <div className="st-row wc-limit">
            <label className="tool-field">Word limit <input className="modal-input tool-num" type="number" min={0} placeholder="e.g. 1500" value={limit || ''} onChange={e => setLimit(Math.max(0, Number(e.target.value) || 0))} /></label>
            {limit > 0 && (
              <>
                <div className="wc-bar" aria-hidden="true"><i style={{ width: `${Math.min(100, (t.words / limit) * 100)}%`, background: over > 0 ? 'var(--danger)' : over > -limit * 0.1 ? '#ff9f0a' : 'var(--accent)' }} /></div>
                <span className={over > 0 ? 'hash-miss' : 'tool-hint'}>{over > 0 ? `${fmtNum(over)} over` : `${fmtNum(-over)} to go`}</span>
              </>
            )}
          </div>
          {!one && (
            <div className="data-table-wrap">
              <table className="data-table stats-table">
                <thead>
                  <tr><th>File</th><th>Words</th><th>Characters</th><th>No spaces</th><th>Sentences</th><th>Paragraphs</th><th>Reading</th></tr>
                </thead>
                <tbody>
                  {stats.map(s => (s.error
                    ? <tr key={s.path}><td className="stats-name">{basename(s.path)}</td><td colSpan={6} className="hash-miss">{s.error}</td></tr>
                    : <Row key={s.path} label={basename(s.path)} s={s} />))}
                  {ok.length > 1 && <Row label="Total" s={total} />}
                </tbody>
              </table>
            </div>
          )}
          {stats.length === 1 && stats[0].error && <div className="modal-text hash-miss">{stats[0].error}</div>}
          <div className="tool-hint">Pages assume 12 pt text: about 500 words single-spaced, 250 double-spaced. Speaking time assumes 130 words a minute.</div>
        </>
      )}
    </Modal>
  );
}

// ── Encoding & line endings ─────────────────────────────────

interface TextInfo { encoding: string; bom: boolean; lineEndings: string; lines: number; binary: boolean }

const ENCODINGS: [string, string][] = [
  ['utf-8', 'UTF-8'], ['utf-8-bom', 'UTF-8 with BOM'], ['utf-16le', 'UTF-16 LE'], ['utf-16be', 'UTF-16 BE'],
  ['windows-1252', 'Western (Windows-1252)'], ['iso-8859-1', 'Western (ISO Latin 1)'], ['macintosh', 'Western (Mac Roman)'],
  ['windows-1251', 'Cyrillic (Windows-1251)'], ['shift_jis', 'Japanese (Shift JIS)'], ['euc-jp', 'Japanese (EUC-JP)'],
  ['gbk', 'Chinese Simplified (GBK)'], ['gb18030', 'Chinese (GB18030)'], ['big5', 'Chinese Traditional (Big5)'], ['euc-kr', 'Korean (EUC-KR)'],
];
/** A page estimate to the nearest half page, both columns rounded the same way. */
export const pagesOf = (n: number) => (n < 0.75 ? 'under 1' : String(Math.round(n * 2) / 2).replace(/\.5$/, '½'));

const ENDING_NAMES: Record<string, string> = { lf: 'LF (macOS/Linux)', crlf: 'CRLF (Windows)', cr: 'CR (classic Mac)', mixed: 'mixed', none: 'single line' };

export function TextEncodingModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const toolRun = useAppStore(s => s.toolRun);
  const [info, setInfo] = useState<TextInfo | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [target, setTarget] = useState('utf-8');
  const [endings, setEndings] = useState('');
  const [from, setFrom] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    invoke<TextInfo>('text_info', { path: paths[0] }).then(setInfo).catch(e => setErr(String(e)));
  }, [paths]);

  const run = async () => {
    setBusy(true);
    const bom = target === 'utf-8-bom' || target.startsWith('utf-16');
    const out = await toolRun(
      'text_convert',
      { paths, encoding: target === 'utf-8-bom' ? 'utf-8' : target, lineEndings: endings || null, from: from || null, bom },
      'Converted',
      { done: o => `Saved ${o.length} converted file${o.length !== 1 ? 's' : ''}` },
    );
    setBusy(false);
    if (out) onClose();
  };

  return (
    <Modal title="Text Encoding & Line Endings" subtitle={paths.length > 1 ? `${paths.length} files` : basename(paths[0])} onClose={onClose} size="md"
      note={<>Saves {paths.length > 1 ? 'copies' : 'a copy'} like <OutName dir={dirname(paths[0])} name={basename(paths[0]).replace(/(\.[^.]+)?$/, ` (${(target === 'utf-8-bom' ? 'utf-8' : target).toUpperCase()})$1`)} /> next to the original</>}
      footer={<Buttons onClose={onClose} busy={busy} busyLabel="Converting…" disabled={!!err || !!info?.binary} label={paths.length > 1 ? `Convert ${paths.length} Files` : 'Save Copy'} onRun={() => void run()} />}>
      {err ? (
        <div className="modal-text hash-miss">{err}</div>
      ) : info?.binary ? (
        <div className="modal-text hash-miss">This isn’t a text file.</div>
      ) : info ? (
        <div className="it-result">
          {paths.length > 1 ? 'First file is ' : 'Now: '}<b>{info.encoding}</b>{info.bom ? ' with BOM' : ''} · {ENDING_NAMES[info.lineEndings] ?? info.lineEndings} line endings · {fmtNum(info.lines)} lines
        </div>
      ) : (
        <div className="modal-text">Reading…</div>
      )}
      <Field label="Save as" stack>
        <div className="chip-row" style={{ margin: 0 }}>
          {ENCODINGS.slice(0, 4).map(([k, l]) => <button key={k} className={`chip${target === k ? ' active' : ''}`} onClick={() => setTarget(k)}>{l}</button>)}
          <select className="profile-terminal" value={ENCODINGS.slice(0, 4).some(([k]) => k === target) ? '' : target} onChange={e => e.target.value && setTarget(e.target.value)} aria-label="Other encodings">
            <option value="">Other…</option>
            {ENCODINGS.slice(4).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </div>
      </Field>
      <Field label="Line endings" stack>
        <ModeTabs modes={[['', 'Keep'], ['lf', 'macOS / Linux (LF)'], ['crlf', 'Windows (CRLF)']] as const} value={endings as '' | 'lf' | 'crlf'} onChange={setEndings} />
      </Field>
      <details className="tool-details">
        <summary>Text looks garbled?</summary>
        <Field label="Read the file as" hint="Pick the encoding it was really written in if the detection guessed wrong." stack>
          <select className="profile-terminal" value={from} onChange={e => setFrom(e.target.value)}>
            <option value="">Detected{info && !info.binary ? ` (${info.encoding})` : ''}</option>
            {ENCODINGS.filter(([k]) => k !== 'utf-8-bom').map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </Field>
      </details>
    </Modal>
  );
}

// ── Find & replace across files ─────────────────────────────

interface ReplaceHit { line: number; before: string; after: string }
interface ReplaceFile { path: string; count: number; hits: ReplaceHit[] }
interface ReplaceResult { files: ReplaceFile[]; total: number; scanned: number; skipped: number; swap: [string, string][]; truncated: boolean }

/** Whether any of `paths` is a folder: from the listing when it's there, else asked. Folder until known. */
function useAnyFolder(paths: string[]): boolean {
  const entries = useAppStore(s => s.entries);
  const known = paths.map(p => entries.find(e => e.path === p));
  const allKnown = known.every(Boolean);
  const [asked, setAsked] = useState<boolean | null>(null);
  useEffect(() => {
    if (allKnown) return;
    let live = true;
    Promise.all(paths.map(p => invoke<{ is_dir: boolean }>('get_item_info', { path: p }).then(i => i.is_dir, () => true)))
      .then(r => { if (live) setAsked(r.some(Boolean)); });
    return () => { live = false; };
  }, [paths, allKnown]);
  return allKnown ? known.some(e => e!.is_dir) : asked ?? true;
}

export function ReplaceModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const { addToast, refresh, refreshJournal } = useAppStore();
  const folders = useAnyFolder(paths);
  const [find, setFind] = useState('');
  const [replace, setReplace] = useState('');
  const [caseSensitive, setCase] = useState(false);
  const [wholeWord, setWhole] = useState(false);
  const [regex, setRegex] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [exts, setExts] = useState('');
  const [preview, setPreview] = useState<ReplaceResult | null>(null);
  const [unchecked, setUnchecked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // The folder-only filters mean nothing when the dialog was opened on files.
  const spec = { find, replace, regex, caseSensitive, wholeWord, extensions: folders ? exts : '', includeHidden: folders && hidden };
  const [searching, setSearching] = useState(false);
  const seq = useRef(0);

  // Results follow the search as you type (debounced); stale answers are dropped.
  useEffect(() => {
    setErr(null);
    if (!find) { setPreview(null); return; }
    const my = ++seq.current;
    const t = setTimeout(async () => {
      setSearching(true);
      try {
        const r = await invoke<ReplaceResult>('replace_in_files', { paths, spec, apply: false, only: null });
        if (my === seq.current) { setPreview(r); setUnchecked(new Set()); }
      } catch (e) {
        if (my === seq.current) { setPreview(null); setErr(String(e)); }
      }
      if (my === seq.current) setSearching(false);
    }, 350);
    return () => clearTimeout(t);
  }, [find, replace, regex, caseSensitive, wholeWord, exts, hidden, folders]); // eslint-disable-line react-hooks/exhaustive-deps

  const chosen = preview ? preview.files.filter(f => !unchecked.has(f.path)) : [];

  const apply = async () => {
    if (!preview) return;
    setBusy(true);
    try {
      const r = await invoke<ReplaceResult>('replace_in_files', { paths, spec, apply: true, only: chosen.map(f => f.path) });
      if (r.swap.length) {
        await invoke('journal_record', { op: { kind: 'swap', pairs: r.swap } });
        void refreshJournal();
      }
      await refresh();
      addToast(`Replaced ${fmtNum(r.total)} match${r.total !== 1 ? 'es' : ''} in ${r.files.length} file${r.files.length !== 1 ? 's' : ''} — ⌘Z to undo`, 'success');
      onClose();
    } catch (e) {
      setErr(String(e));
      setBusy(false);
    }
  };

  const toggle = (p: string) => setUnchecked(s => {
    const n = new Set(s);
    if (n.has(p)) n.delete(p); else n.add(p);
    return n;
  });

  const where = paths.length === 1 ? basename(paths[0]) : `${paths.length} items`;
  const nChosen = chosen.reduce((a, f) => a + f.count, 0);
  return (
    <Modal title={folders ? 'Find & Replace in Files' : 'Find & Replace'} subtitle={folders ? `in ${where}` : where} onClose={onClose} size="lg" className="replace-modal"
      note={preview && preview.total > 0 ? `Changes ${!folders && paths.length === 1 ? 'the file' : 'the files'} in place. ⌘Z (Undo) puts ${!folders && paths.length === 1 ? 'it' : 'them'} back.`
        : folders ? 'Searches every text file inside, including subfolders.' : paths.length === 1 ? 'Shows every match in this file before anything changes.' : 'Shows every match in these files before anything changes.'}
      footer={<Buttons onClose={onClose} busy={busy} busyLabel="Replacing…" disabled={!preview || !chosen.length || searching}
        label={!chosen.length ? 'Replace' : !folders && paths.length === 1 ? `Replace ${fmtNum(nChosen)}` : `Replace ${fmtNum(nChosen)} in ${chosen.length} File${chosen.length !== 1 ? 's' : ''}`} onRun={() => void apply()} />}>
      <div className="rp-fields">
        <input className="modal-input" placeholder="Find" value={find} onChange={e => setFind(e.target.value)} autoFocus spellCheck={false} aria-label="Find" />
        <input className="modal-input" placeholder="Replace with (leave empty to delete)" value={replace} onChange={e => setReplace(e.target.value)} spellCheck={false} aria-label="Replace with" />
      </div>
      <div className="st-row">
        <label className="tool-check"><input type="checkbox" checked={caseSensitive} onChange={e => setCase(e.target.checked)} />Match case</label>
        <label className="tool-check"><input type="checkbox" checked={wholeWord} onChange={e => setWhole(e.target.checked)} />Whole words</label>
        <label className="tool-check"><input type="checkbox" checked={regex} onChange={e => setRegex(e.target.checked)} />Pattern (regex)</label>
        {folders && <>
          <label className="tool-check"><input type="checkbox" checked={hidden} onChange={e => setHidden(e.target.checked)} />Hidden files</label>
          <input className="modal-input rp-exts" placeholder="Only: md, txt…" value={exts} onChange={e => setExts(e.target.value)} spellCheck={false} aria-label="Only files ending in" title="Only files with these extensions (comma separated). Empty = every text file." />
        </>}
      </div>
      {regex && <div className="tool-hint">Use $1, $2… in the replacement for the parts in (brackets).</div>}
      {err && <div className="modal-text hash-miss">{err}</div>}
      <div className="rp-status" aria-live="polite">
        {!find ? 'Type what to look for.' : searching && !preview ? 'Searching…' : preview ? (
          <>
            {!folders && paths.length === 1
              ? (preview.total === 0 ? 'No matches in this file.' : `${fmtNum(preview.total)} match${preview.total !== 1 ? 'es' : ''}.`)
              : preview.total === 0
                ? `No matches in ${fmtNum(preview.scanned)} file${preview.scanned !== 1 ? 's' : ''}.`
                : `${fmtNum(preview.total)} match${preview.total !== 1 ? 'es' : ''} in ${preview.files.length} of ${fmtNum(preview.scanned)} files.`}
            {preview.skipped > 0 && ` ${preview.skipped} binary or very large file${preview.skipped !== 1 ? 's' : ''} skipped.`}
            {preview.truncated && ' Stopped after 20,000 files.'}
            {searching && ' Updating…'}
          </>
        ) : null}
      </div>
      {preview && preview.files.length > 0 && (
        <div className="replace-results">
          {preview.files.map(f => (
            <div key={f.path} className={`replace-file${unchecked.has(f.path) ? ' off' : ''}`}>
              <label className="replace-file-head">
                <input type="checkbox" checked={!unchecked.has(f.path)} onChange={() => toggle(f.path)} />
                <span className="replace-file-name" title={f.path}>{relTo(paths, f.path)}</span>
                <span className="rp-count">{f.count}</span>
              </label>
              {f.hits.map((h, i) => {
                return (
                  <div key={i} className="replace-hit">
                    <span className="replace-line">{h.line}</span>
                    <span className="rp-diff">{replaceOps(h.before, h.after).map((o, k) => (
                      o.kind === 'del' ? <del key={k}>{o.text}</del> : o.kind === 'ins' ? <ins key={k}>{o.text}</ins> : o.text))}</span>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

/**
 * A replace preview line as word-level pieces, so two matches on one line
 * show as two small changes rather than one long struck-out stretch. The
 * unchanged start and end are cut short for display.
 */
export function replaceOps(a: string, b: string): DiffOp[] {
  const ops = tokenDiff(a, b);
  if (!ops) {
    const [pre, del, ins, post] = lineDiff(a, b);
    return [{ text: pre, kind: 'same' }, { text: del, kind: 'del' }, { text: ins, kind: 'ins' }, { text: post, kind: 'same' }].filter(o => o.text) as DiffOp[];
  }
  const out = ops.map(o => ({ ...o }));
  if (out[0]?.kind === 'same') { const t = out[0].text.trimStart(); out[0].text = t.length > 50 ? `…${t.slice(-50)}` : t; }
  const last = out[out.length - 1];
  if (out.length > 1 && last.kind === 'same') { const t = last.text.trimEnd(); last.text = t.length > 60 ? `${t.slice(0, 60)}…` : t; }
  return out.filter(o => o.text);
}

/** before/after → [common start, removed, added, common end] (trimmed for display). */
export function lineDiff(a: string, b: string): [string, string, string, string] {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let j = 0;
  while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  let pre = a.slice(0, i);
  let post = a.slice(a.length - j);
  if (pre.length > 50) pre = `…${pre.slice(-50)}`;
  if (post.length > 60) post = `${post.slice(0, 60)}…`;
  return [pre.trimStart(), a.slice(i, a.length - j), b.slice(i, b.length - j), post.trimEnd()];
}

/** A result path shown relative to the folder that was searched. */
function relTo(roots: string[], p: string): string {
  for (const r of roots) {
    if (p.startsWith(`${r}/`)) return p.slice(r.length + 1);
  }
  return basename(p);
}

// ── Markdown export ─────────────────────────────────────────

/** Render a Markdown file and save it as pdf | docx | html next to it. */
export async function exportMarkdown(path: string, to: 'pdf' | 'docx' | 'html') {
  const { addToast, recordOutputs } = useAppStore.getState();
  try {
    const html = await markdownHtml(path);
    const out = await invoke<string>('markdown_export', { path, html, to });
    await recordOutputs([out], `Saved "${basename(out)}"`);
  } catch (e) {
    addToast(`Export failed: ${String(e)}`, 'error');
  }
}
