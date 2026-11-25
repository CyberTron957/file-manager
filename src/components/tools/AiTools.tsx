import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../../store';
import { getFileType } from '../../utils';
import type { FileEntry } from '../../types';
import { FileIcon } from '../FileIcon';
import { Field, Loading, Modal, basename, dirname, extOf } from './Modal';
import { FileChips, useCopy } from './GeneralTools';
import { tagColor } from './FileTools';
import { AiProblemCard, AiProgress, AiProviderBar, AiText, ChatGptWelcome, aiNote, useAiProvider } from './AiShared';

const plural = (n: number, word: string, many = `${word}s`) => `${n.toLocaleString()} ${n === 1 ? word : many}`;
const kindOf = (name: string) => getFileType({ is_dir: false, ext: extOf(name) } as FileEntry);

// ── Ask AI ──────────────────────────────────────────────────

const QUICK_ASK = ['Summarize this briefly', 'What are the key points?', 'List any action items', 'What is this file for?'];
const QUICK_ASK_FOLDER = ["What's in this folder?", 'Summarize the main topics', 'List any deadlines or due dates'];
const EXPLAIN = 'Explain this project and how to run it';

/**
 * Ask AI about files, or about a whole folder. With one folder, the answer
 * comes from the folder's files (the most relevant passages when it's big)
 * and cites them; `project` opens on "explain this project" and asks it
 * straight away.
 */
export function AiModal({ paths, folder, project, onClose }: { paths: string[]; folder?: boolean; project?: boolean; onClose: () => void }) {
  const { askAi, aiRun, cancelAi, entries } = useAppStore();
  const ai = useAiProvider();
  const copy = useCopy();
  const [prompt, setPrompt] = useState('');
  const [asked, setAsked] = useState('');
  const [answer, setAnswer] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState<{ done: number; total: number } | null>(null);
  // One folder picked from Ask AI… gets the folder treatment too.
  const [isDir, setIsDir] = useState<boolean>(!!folder || entries.some(e => e.path === paths[0] && e.is_dir));
  useEffect(() => {
    if (folder || paths.length !== 1 || isDir) return;
    let live = true;
    invoke<{ is_dir: boolean }>('get_item_info', { path: paths[0] }).then(i => { if (live && i.is_dir) setIsDir(true); }).catch(() => {});
    return () => { live = false; };
  }, [paths, folder]); // eslint-disable-line react-hooks/exhaustive-deps
  const onFolder = paths.length === 1 && isDir;
  const dir = onFolder ? paths[0] : dirname(paths[0]);

  const ask = async (p?: string, explain = false) => {
    const q = (p ?? prompt).trim();
    if (!q || busy || !ai.ready) return;
    setBusy(true);
    setAnswer('');
    setError(null);
    setAsked(q);
    setReading(null);
    let streamed = '';
    const onDelta = (piece: string) => { setReading(null); streamed += piece; setAnswer(streamed); };
    const res = onFolder
      ? await aiRun<string>('ai_ask_folder', { dir, question: explain ? '' : q, agent: ai.current, project: explain }, {
        onDelta, onProgress: (done, total) => setReading({ done, total }),
      }).then(r => ('value' in r ? { text: r.value } : r))
      : await askAi(paths, q, ai.current, onDelta);
    setBusy(false);
    setReading(null);
    if ('text' in res) setAnswer(res.text);
    else {
      if (!streamed) setAnswer(null);
      setError(res.error);
    }
  };

  // Explain This Project asks as soon as the AI is ready.
  const started = useRef(false);
  useEffect(() => {
    if (!project || started.current || !ai.ready || !onFolder) return;
    started.current = true;
    void ask(EXPLAIN, true);
  }, [project, ai.ready, onFolder]); // eslint-disable-line react-hooks/exhaustive-deps

  const title = project ? 'Explain This Project' : onFolder ? 'Ask About This Folder' : 'Ask AI';
  const subtitle = paths.length === 1 ? basename(paths[0]) : plural(paths.length, 'file');
  const note = !ai.ready ? undefined : onFolder
    ? ai.onGpt
      ? 'Sends the most relevant parts of this folder’s files to ChatGPT and uses your ChatGPT plan.'
      : `Runs ${ai.name} in this folder. It can read the files but not change them.`
    : aiNote(ai);
  const quick = onFolder ? QUICK_ASK_FOLDER : QUICK_ASK;

  return (
    <Modal title={title} subtitle={subtitle} onClose={onClose} size="lg" className="ft-modal"
      note={note}
      footer={<>
        <button className="btn btn-ghost" onClick={onClose}>Close</button>
        {busy
          ? <button className="btn btn-primary" onClick={cancelAi}>Stop</button>
          : <button className="btn btn-primary" disabled={!prompt.trim() || !ai.ready} onClick={() => void ask()}>Ask  ⌘↩</button>}
      </>}>
      <FileChips paths={paths} />
      <AiProviderBar ai={ai} busy={busy} onChange={() => setError(null)} />
      {ai.ready && (
        <>
          <textarea className="modal-input ai-prompt" value={prompt} autoFocus={!project}
            placeholder={onFolder ? 'Ask anything about the files in this folder…' : 'Ask anything about the file…'}
            onChange={e => setPrompt(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void ask(); }} />
          <div className="chip-row" style={{ margin: 0 }}>
            {onFolder && <button className="chip" disabled={busy} onClick={() => void ask(EXPLAIN, true)}>{EXPLAIN}</button>}
            {quick.map(q => <button key={q} className="chip" disabled={busy} onClick={() => { setPrompt(q); void ask(q); }}>{q}</button>)}
          </div>
        </>
      )}
      <AiProblemCard error={error} onClear={() => setError(null)} />
      {(busy || answer) && (
        <div className="ai-answer">
          <div className="ai-answer-head">
            <span className="ai-q">{asked}</span>
            {answer && !busy && <button className="btn btn-ghost btn-sm" onClick={() => copy(answer, 'Copied the answer')}>Copy</button>}
          </div>
          {answer
            ? <AiText text={answer} root={dir} />
            : reading && reading.total > 0
              ? <AiProgress label="Reading file" done={reading.done} total={reading.total} />
              : <Loading text={ai.onGpt ? 'Thinking…' : 'Thinking… this can take up to a minute.'} />}
        </div>
      )}
      {ai.onGpt && <ChatGptWelcome />}
    </Modal>
  );
}

// ── Auto-Tag ────────────────────────────────────────────────

const TAG_MEMORY = 'fm.ai.tags';
/** Tags Auto-Tag added before, newest first, so later runs reuse them. */
function rememberedTags(): string[] {
  try { return JSON.parse(localStorage.getItem(TAG_MEMORY) ?? '[]') as string[]; } catch { return []; }
}
function rememberTags(tags: string[]) {
  const all = [...new Set([...tags, ...rememberedTags()])].slice(0, 60);
  try { localStorage.setItem(TAG_MEMORY, JSON.stringify(all)); } catch { /* private window */ }
}

interface TagRowState { path: string; tags: string[]; on: Set<string> }

export function AutoTagModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const { aiRun, cancelAi, entries, addToast, refresh, refreshJournal } = useAppStore();
  const ai = useAiProvider();
  const [hint, setHint] = useState('');
  const [rows, setRows] = useState<TagRowState[] | null>(null);
  const [busy, setBusy] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);

  const has = (p: string) => entries.find(e => e.path === p)?.tags ?? [];
  // Tags already in this folder, then ones Auto-Tag used before.
  const known = useMemo(() => [...new Set([...entries.flatMap(e => e.tags ?? []), ...rememberedTags()])].slice(0, 80), [entries]);

  const suggest = async () => {
    setBusy({ done: 0, total: paths.length });
    setError(null);
    const res = await aiRun<{ path: string; tags: string[] }[]>('ai_suggest_tags', { paths, known, hint, agent: ai.current }, {
      onProgress: (done, total) => setBusy({ done, total }),
    });
    setBusy(null);
    if ('error' in res) { setError(res.error); return; }
    setRows(paths.map(p => {
      const tags = (res.value.find(r => r.path === p)?.tags ?? []).filter(t => !has(p).includes(t));
      return { path: p, tags, on: new Set(tags) };
    }));
  };

  const toggle = (path: string, tag: string) => setRows(rs => rs && rs.map(r => {
    if (r.path !== path) return r;
    const on = new Set(r.on);
    if (on.has(tag)) on.delete(tag); else on.add(tag);
    return { ...r, on };
  }));

  const chosen = (rows ?? []).filter(r => r.on.size);
  const count = chosen.reduce((n, r) => n + r.on.size, 0);

  const apply = async () => {
    setApplying(true);
    try {
      const items = chosen.map(r => [r.path, [...r.on]] as [string, string[]]);
      const changed = await invoke<[string, string[], string[]][]>('add_tags', { items });
      if (changed.length) {
        void invoke('journal_record', { op: { kind: 'tags', items: changed } }).catch(() => {});
        void refreshJournal();
      }
      rememberTags(chosen.flatMap(r => [...r.on]));
      await refresh({ force: true });
      addToast(`Tagged ${plural(changed.length, 'file')}. ⌘Z undoes it.`, 'success');
      onClose();
    } catch (e) {
      addToast(`Couldn't tag: ${String(e)}`, 'error');
    } finally {
      setApplying(false);
    }
  };

  return (
    <Modal title="Auto-Tag" subtitle={paths.length === 1 ? basename(paths[0]) : plural(paths.length, 'file')} onClose={onClose} size="lg" className="ft-modal"
      note={rows ? <><b>{plural(count, 'tag')}</b> will be added to {plural(chosen.length, 'file')}. Click a tag to leave it out.</> : aiNote(ai)}
      footer={<>
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={!count || applying || !!busy} onClick={() => void apply()}>
          {applying ? 'Tagging…' : count ? `Add ${plural(count, 'Tag')}` : 'Add Tags'}
        </button>
      </>}>
      <div className="br-panel">
        <Field label="What should the tags say? (optional)" stack>
          <input className="modal-input" value={hint} onChange={e => setHint(e.target.value)} spellCheck={false}
            placeholder="e.g. which course, which client, or what it's for"
            onKeyDown={e => { if (e.key === 'Enter' && ai.ready && !busy) void suggest(); }} />
        </Field>
        <AiProviderBar ai={ai} busy={!!busy} onChange={() => setError(null)} />
        <div className="br-row">
          {busy ? (
            <>
              <AiProgress label="Reading file" done={busy.done} total={busy.total} />
              <button className="btn btn-ghost btn-sm" onClick={cancelAi}>Stop</button>
            </>
          ) : (
            <>
              <button className="btn btn-primary btn-sm" disabled={!ai.ready} onClick={() => void suggest()}>{rows ? 'Suggest Again' : 'Suggest Tags'}</button>
              <span className="tool-hint">Reads each file and suggests Finder tags. Tags you already use come first.</span>
            </>
          )}
        </div>
        <AiProblemCard error={error} onClear={() => setError(null)} />
      </div>
      <div className="ft-list at-list">
        {(rows ?? paths.map(p => ({ path: p, tags: [], on: new Set<string>() }))).map(r => {
          const name = basename(r.path);
          const now = has(r.path);
          return (
            <div key={r.path} className="at-row">
              <span className="at-name" title={r.path}><FileIcon type={kindOf(name)} size={14} />{name}</span>
              <span className="at-tags">
                {now.map(t => <span key={t} className="at-tag at-has" title="Already tagged">{tagColor(t) && <i style={{ background: tagColor(t) }} />}{t}</span>)}
                {r.tags.map(t => (
                  <button key={t} type="button" className={`at-tag${r.on.has(t) ? ' on' : ''}`} aria-pressed={r.on.has(t)}
                    title={r.on.has(t) ? 'Click to leave this tag out' : 'Click to add this tag'} onClick={() => toggle(r.path, t)}>
                    {r.on.has(t) ? '+ ' : ''}{t}
                  </button>
                ))}
                {rows && !r.tags.length && <span className="tool-hint">No new tags</span>}
              </span>
            </div>
          );
        })}
      </div>
      {ai.onGpt && <ChatGptWelcome />}
    </Modal>
  );
}
