import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { useAppStore } from '../../store';
import { Field, Modal, ModeTabs, basename, extOf } from './Modal';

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
  const [sheet, setSheet] = useState(0);
  const [data, setData] = useState<TablePreview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ext = extOf(path);

  useEffect(() => {
    let dead = false;
    invoke<TablePreview>('data_preview', { path, sheet, limit: 500 })
      .then(d => { if (!dead) setData(d); })
      .catch(e => { if (!dead) setErr(String(e)); });
    return () => { dead = true; };
  }, [path, sheet]);

  const convert = async (to: string) => {
    setBusy(true);
    const out = await toolRun('data_convert', { paths: [path], to }, `Converted to ${to.toUpperCase()}`);
    setBusy(false);
    if (out) onClose();
  };

  return (
    <Modal title={basename(path)} onClose={onClose} className="data-preview-modal">
      {err ? (
        <div className="modal-text hash-miss">{err}</div>
      ) : !data ? (
        <div className="modal-text">Reading…</div>
      ) : (
        <>
          {data.sheets.length > 1 && (
            <ModeTabs
              modes={data.sheets.map((s, i) => [String(i), s] as const)}
              value={String(sheet)}
              onChange={v => setSheet(Number(v))}
            />
          )}
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th className="data-rownum" />
                  {data.header.map((h, i) => <th key={i}>{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {data.rows.map((r, i) => (
                  <tr key={i}>
                    <td className="data-rownum">{i + 1}</td>
                    {data.header.map((_, c) => <td key={c}>{r[c] ?? ''}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="tool-hint">
            {fmtNum(data.totalRows)} row{data.totalRows !== 1 ? 's' : ''} × {data.header.length} column{data.header.length !== 1 ? 's' : ''}
            {data.totalRows > data.rows.length ? ` · showing the first ${fmtNum(data.rows.length)}` : ''}
          </div>
        </>
      )}
      <div className="modal-actions">
        <span className="tool-hint data-convert-label">Convert to</span>
        {convertTargets(ext).map(([k, label]) => (
          <button key={k} className="btn btn-ghost" disabled={busy || !!err} onClick={() => void convert(k)}>{label}</button>
        ))}
        <button className="btn btn-primary" onClick={onClose}>Done</button>
      </div>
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

  return (
    <Modal title={`Validate ${basename(path)}`} onClose={onClose}>
      {err ? (
        <div className="modal-text hash-miss">{err}</div>
      ) : !res ? (
        <div className="modal-text">Checking…</div>
      ) : res.ok ? (
        <div className="validate-ok">✓ {res.kind}: {res.message}</div>
      ) : (
        <>
          <div className="validate-bad">
            ✗ Invalid {res.kind}
            {res.line != null && <> — line {res.line}{res.column != null ? `, column ${res.column}` : ''}</>}
          </div>
          <div className="modal-text">{res.message}</div>
          {res.excerpt != null && (
            <pre className="validate-excerpt">
              {res.excerpt}
              {res.column != null && res.column > 0 && `\n${' '.repeat(Math.max(0, res.column - 1))}^`}
            </pre>
          )}
        </>
      )}
      <div className="modal-actions">
        {res?.ok && STRUCTURED_EXTS.has(ext) && (
          <>
            <button className="btn btn-ghost" onClick={() => void format('pretty')}>Format</button>
            <button className="btn btn-ghost" onClick={() => void format('minify')}>Minify</button>
            {ext !== 'xml' && ext !== 'plist' && ext !== 'svg' && (
              <button className="btn btn-ghost" onClick={() => void format('sort')}>Sort Keys</button>
            )}
          </>
        )}
        <button className="btn btn-primary" onClick={onClose}>Done</button>
      </div>
    </Modal>
  );
}

// ── Word count ──────────────────────────────────────────────

interface TextStats {
  path: string; words: number; characters: number; charactersNoSpaces: number;
  lines: number; paragraphs: number; sentences: number; readingMinutes: number; error: string | null;
}

const readingTime = (m: number) => (m < 1 ? '< 1 min' : m < 60 ? `${Math.round(m)} min` : `${Math.floor(m / 60)} h ${Math.round(m % 60)} min`);

export function TextStatsModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const addToast = useAppStore(s => s.addToast);
  const [stats, setStats] = useState<TextStats[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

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

  return (
    <Modal title="Word Count" onClose={onClose} wide>
      {err ? (
        <div className="modal-text hash-miss">{err}</div>
      ) : !stats ? (
        <div className="modal-text">Counting…</div>
      ) : ok.length === 1 && stats.length === 1 ? (
        <div className="stats-big">
          {([
            ['Words', ok[0].words], ['Characters', ok[0].characters], ['Without spaces', ok[0].charactersNoSpaces],
            ['Sentences', ok[0].sentences], ['Paragraphs', ok[0].paragraphs], ['Lines', ok[0].lines],
          ] as const).map(([k, v]) => (
            <div key={k} className="stats-cell"><div className="stats-num">{fmtNum(v)}</div><div className="tool-hint">{k}</div></div>
          ))}
          <div className="stats-cell"><div className="stats-num">{readingTime(ok[0].readingMinutes)}</div><div className="tool-hint">Reading time</div></div>
        </div>
      ) : (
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
      <div className="modal-actions">
        <button className="btn btn-ghost" disabled={!ok.length} onClick={copy}>Copy</button>
        <button className="btn btn-primary" onClick={onClose}>Done</button>
      </div>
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
const ENDINGS: [string, string][] = [['', 'Keep'], ['lf', 'LF — macOS / Linux'], ['crlf', 'CRLF — Windows'], ['cr', 'CR — classic Mac']];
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
    <Modal title={paths.length > 1 ? `Text Encoding — ${paths.length} files` : `Text Encoding — ${basename(paths[0])}`} onClose={onClose}>
      {err ? (
        <div className="modal-text hash-miss">{err}</div>
      ) : info?.binary ? (
        <div className="modal-text hash-miss">This isn’t a text file.</div>
      ) : info ? (
        <div className="modal-text">
          {paths.length > 1 ? 'First file: ' : ''}
          <b>{info.encoding}</b>{info.bom ? ' with BOM' : ''} · {ENDING_NAMES[info.lineEndings] ?? info.lineEndings} line endings · {fmtNum(info.lines)} lines
        </div>
      ) : (
        <div className="modal-text">Reading…</div>
      )}
      <div className="tool-col">
        <Field label="Save as">
          <select className="profile-terminal" value={target} onChange={e => setTarget(e.target.value)}>
            {ENCODINGS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </Field>
        <Field label="Line endings">
          <select className="profile-terminal" value={endings} onChange={e => setEndings(e.target.value)}>
            {ENDINGS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </Field>
        <Field label="Read as" hint="Change this if the text shows up garbled (wrong detection).">
          <select className="profile-terminal" value={from} onChange={e => setFrom(e.target.value)}>
            <option value="">Detected{info && !info.binary ? ` (${info.encoding})` : ''}</option>
            {ENCODINGS.filter(([k]) => k !== 'utf-8-bom').map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </Field>
      </div>
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !!err || !!info?.binary} onClick={() => void run()}>
          {busy ? 'Converting…' : 'Save Copy'}
        </button>
      </div>
    </Modal>
  );
}

// ── Find & replace across files ─────────────────────────────

interface ReplaceHit { line: number; before: string; after: string }
interface ReplaceFile { path: string; count: number; hits: ReplaceHit[] }
interface ReplaceResult { files: ReplaceFile[]; total: number; scanned: number; skipped: number; swap: [string, string][]; truncated: boolean }

export function ReplaceModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const { addToast, refresh, refreshJournal } = useAppStore();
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

  const spec = { find, replace, regex, caseSensitive, wholeWord, extensions: exts, includeHidden: hidden };
  // Any change to the search invalidates the preview.
  useEffect(() => { setPreview(null); setErr(null); }, [find, replace, regex, caseSensitive, wholeWord, exts, hidden]);

  const runPreview = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await invoke<ReplaceResult>('replace_in_files', { paths, spec, apply: false, only: null });
      setPreview(r);
      setUnchecked(new Set());
    } catch (e) {
      setErr(String(e));
    }
    setBusy(false);
  };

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

  const where = paths.length === 1 ? `“${basename(paths[0])}”` : `${paths.length} items`;
  return (
    <Modal title={`Find & Replace in ${where}`} onClose={onClose} className="replace-modal">
      <div className="tool-col">
        <input className="modal-input" placeholder="Find" value={find} onChange={e => setFind(e.target.value)} autoFocus spellCheck={false}
          onKeyDown={e => { if (e.key === 'Enter' && find) void runPreview(); }} />
        <input className="modal-input" placeholder="Replace with" value={replace} onChange={e => setReplace(e.target.value)} spellCheck={false}
          onKeyDown={e => { if (e.key === 'Enter' && find) void runPreview(); }} />
        <div className="tool-fields">
          <label className="tool-check"><input type="checkbox" checked={caseSensitive} onChange={e => setCase(e.target.checked)} />Match case</label>
          <label className="tool-check"><input type="checkbox" checked={wholeWord} onChange={e => setWhole(e.target.checked)} />Whole words</label>
          <label className="tool-check"><input type="checkbox" checked={regex} onChange={e => setRegex(e.target.checked)} />Regular expression</label>
          <label className="tool-check"><input type="checkbox" checked={hidden} onChange={e => setHidden(e.target.checked)} />Hidden files</label>
        </div>
        <Field label="Only files ending in" hint={regex ? 'Use $1, $2… in the replacement for captured groups.' : undefined}>
          <input className="modal-input" placeholder="any text file — or e.g. md, txt, html" value={exts} onChange={e => setExts(e.target.value)} spellCheck={false} />
        </Field>
      </div>
      {err && <div className="modal-text hash-miss">{err}</div>}
      {preview && (
        <>
          <div className="tool-hint">
            {preview.total === 0
              ? `No matches in ${fmtNum(preview.scanned)} file${preview.scanned !== 1 ? 's' : ''}.`
              : `${fmtNum(preview.total)} match${preview.total !== 1 ? 'es' : ''} in ${preview.files.length} of ${fmtNum(preview.scanned)} files.`}
            {preview.skipped > 0 && ` ${preview.skipped} binary, non-UTF-8 or very large file${preview.skipped !== 1 ? 's' : ''} skipped.`}
            {preview.truncated && ' Stopped after 20,000 files.'}
          </div>
          {preview.files.length > 0 && (
            <div className="replace-results">
              {preview.files.map(f => (
                <div key={f.path} className="replace-file">
                  <label className="replace-file-head">
                    <input type="checkbox" checked={!unchecked.has(f.path)} onChange={() => toggle(f.path)} />
                    <span className="replace-file-name" title={f.path}>{relTo(paths, f.path)}</span>
                    <span className="tool-hint">{f.count}</span>
                  </label>
                  {f.hits.map((h, i) => (
                    <div key={i} className="replace-hit">
                      <span className="replace-line">{h.line}</span>
                      <span className="replace-before">{h.before}</span>
                      <span className="replace-after">{h.after}</span>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
        </>
      )}
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        {!preview ? (
          <button className="btn btn-primary" disabled={busy || !find} onClick={() => void runPreview()}>{busy ? 'Searching…' : 'Find'}</button>
        ) : (
          <button className="btn btn-primary" disabled={busy || chosen.length === 0} onClick={() => void apply()}>
            {busy ? 'Replacing…' : `Replace in ${chosen.length} File${chosen.length !== 1 ? 's' : ''}`}
          </button>
        )}
      </div>
    </Modal>
  );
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
    const source = await invoke<string>('document_text', { path });
    const raw = await marked.parse(source, { gfm: true });
    // Scripts and handlers have no place in an exported document.
    const html = DOMPurify.sanitize(raw, { FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'style', 'link', 'meta', 'base'] });
    const out = await invoke<string>('markdown_export', { path, html, to });
    await recordOutputs([out], `Saved "${basename(out)}"`);
  } catch (e) {
    addToast(`Export failed: ${String(e)}`, 'error');
  }
}
