import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useAppStore } from '../../store';
import { getFileType } from '../../utils';
import type { FileEntry, FolderRule, FolderRules, RuleAction, RuleActivity, RuleProposal } from '../../types';
import { FileIcon } from '../FileIcon';
import { Field, Loading, Modal, ModeTabs, basename, dirname, extOf } from './Modal';
import { FileChips, useCopy } from './GeneralTools';
import { tagColor } from './FileTools';
import { AiProblemCard, AiProgress, AiProviderBar, AiText, ChatGptWelcome, aiNote, showFile, useAiProvider } from './AiShared';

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

export const TAG_MEMORY = 'fm.ai.tags';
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

// ── Folder Rules ────────────────────────────────────────────

const RULE_EXAMPLES: { label: string; when: string; action: RuleAction }[] = [
  { label: 'Receipts & invoices → Documents/Receipts', when: 'a receipt, invoice or bill', action: { kind: 'move', dest: '~/Documents/Receipts' } },
  { label: 'Screenshots → tag', when: 'a screenshot', action: { kind: 'tag', tag: 'Screenshot' } },
  { label: 'Installers → Installers folder', when: 'an app installer or disk image (.dmg, .pkg, .zip of an app)', action: { kind: 'move', dest: 'Installers' } },
  { label: 'Lecture slides → clear name', when: 'lecture slides or class notes', action: { kind: 'rename' } },
];

/** "~/Documents" rather than "/Users/me/Documents". */
function tildePath(p: string, home: string | null): string {
  return home && (p === home || p.startsWith(`${home}/`)) ? `~${p.slice(home.length)}` : p;
}

/** What a rule does, in a few words: "move to Receipts". */
export function actionText(a: RuleAction | null): string {
  if (!a) return '';
  if (a.kind === 'move') return `move to ${basename(a.dest.replace(/\/$/, '')) || a.dest || '…'}`;
  if (a.kind === 'tag') return `tag “${a.tag || '…'}”`;
  return 'give it a clear name';
}

/** One activity entry as a sentence. */
export function activityText(a: RuleActivity): string {
  const name = `“${basename(a.path)}”`;
  switch (a.status) {
    case 'done':
      if (a.action?.kind === 'move') return `Moved ${name} to ${basename(dirname(a.to ?? '')) || 'its folder'}`;
      if (a.action?.kind === 'tag') return `Tagged ${name} “${a.action.tag}”`;
      return `Renamed ${name} to “${basename(a.to ?? '')}”`;
    case 'suggested': return `${name} looks like ${a.when ?? 'a match'}: ${actionText(a.action)}?`;
    case 'none': return `No rule fit ${name}`;
    case 'failed': return `Couldn't ${actionText(a.action)} for ${name}`;
    case 'skipped': return `Didn't sort ${name}`;
    case 'undone': return `Undid: ${actionText(a.action)} for ${name}`;
    default: return name;
  }
}

function ago(secs: number): string {
  const d = Math.max(0, Date.now() / 1000 - secs);
  if (d < 60) return 'just now';
  if (d < 3600) return `${Math.floor(d / 60)} min ago`;
  if (d < 86400) return `${Math.floor(d / 3600)} h ago`;
  return new Date(secs * 1000).toLocaleDateString();
}

const newRule = (when = '', action: RuleAction = { kind: 'move', dest: '' }): FolderRule =>
  ({ id: `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, when, action });

export function FolderRulesModal({ dir, onClose }: { dir: string; onClose: () => void }) {
  const { aiRun, cancelAi, addToast, refresh, refreshJournal } = useAppStore();
  const ai = useAiProvider();
  const [rules, setRules] = useState<FolderRules | null>(null);
  const [saved, setSaved] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [activity, setActivity] = useState<RuleActivity[]>([]);
  const [proposals, setProposals] = useState<(RuleProposal & { on: boolean })[] | null>(null);
  const [busy, setBusy] = useState<{ done: number; total: number } | null>(null);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [home, setHome] = useState<string | null>(null);
  // The rules as last saved (or loaded), so unchanged rules aren't saved again.
  const lastSaved = useRef<string | null>(null);

  const loadActivity = () => invoke<RuleActivity[]>('rules_activity', { dir }).then(a => setActivity(a ?? [])).catch(() => {});
  useEffect(() => {
    invoke<FolderRules>('rules_get', { dir }).then(r => {
      // A folder with saved rules runs on the AI it was set up with.
      if (r.rules.length) ai.choose(r.agent);
      const shown = r.rules.length ? r : { ...r, agent: ai.current, rules: [newRule()] };
      lastSaved.current = JSON.stringify(shown);
      setRules(shown);
    }).catch(e => setError(String(e)));
    void loadActivity();
    invoke<string>('get_home_dir').then(setHome).catch(() => {});
    const un = listen<RuleActivity[]>('rules:activity', e => { if (e.payload.some(a => a.dir === dir)) void loadActivity(); });
    return () => { void un.then(f => f()); };
  }, [dir]); // eslint-disable-line react-hooks/exhaustive-deps

  // The AI picked here is the one that sorts this folder.
  useEffect(() => {
    if (rules && !ai.loading && rules.agent !== ai.current) setRules({ ...rules, agent: ai.current });
  }, [ai.current, ai.loading]); // eslint-disable-line react-hooks/exhaustive-deps

  // Save as you go.
  useEffect(() => {
    const json = rules && JSON.stringify(rules);
    if (!rules || json === lastSaved.current) return;
    setSaved('saving');
    const t = setTimeout(() => {
      invoke('rules_set', { rules }).then(() => { lastSaved.current = json; setSaved('saved'); })
        .catch(e => { setSaved('idle'); setError(String(e)); });
    }, 500);
    return () => clearTimeout(t);
  }, [rules]);

  if (!rules) {
    return (
      <Modal title="Folder Rules" subtitle={basename(dir)} onClose={onClose} size="lg" className="ft-modal">
        {error ? <AiProblemCard error={error} /> : <Loading text="Loading rules…" />}
      </Modal>
    );
  }

  const set = (patch: Partial<FolderRules>) => setRules({ ...rules, ...patch });
  const setRule = (id: string, patch: Partial<FolderRule>) => set({ rules: rules.rules.map(r => (r.id === id ? { ...r, ...patch } : r)) });
  const ready = rules.rules.filter(r => r.when.trim());
  const ruleById = (id: string | null) => rules.rules.find(r => r.id === id);

  const chooseDest = async (rule: FolderRule) => {
    const start = rule.action.kind === 'move' && rule.action.dest ? rule.action.dest.replace(/^~/, home ?? '~') : dir;
    const picked = await invoke<string | null>('choose_folder', { prompt: 'Move matching files to…', start }).catch(() => null);
    if (picked) setRule(rule.id, { action: { kind: 'move', dest: tildePath(picked.replace(/\/$/, ''), home) } });
  };

  const preview = async () => {
    setBusy({ done: 0, total: 0 });
    setError(null);
    setProposals(null);
    const res = await aiRun<RuleProposal[]>('rules_preview', { rules: { ...rules, rules: ready } }, { onProgress: (done, total) => setBusy({ done, total }) });
    setBusy(null);
    if ('value' in res) setProposals(res.value.map(p => ({ ...p, on: !!p.ruleId })));
    else setError(res.error);
  };

  const apply = async () => {
    if (!proposals) return;
    setApplying(true);
    const items = proposals.filter(p => p.on && p.ruleId).map(p => [p.path, p.ruleId] as [string, string]);
    const res = await aiRun<RuleActivity[]>('rules_apply', { rules, items });
    setApplying(false);
    if ('error' in res) { setError(res.error); return; }
    const done = res.value.filter(a => a.status === 'done').length;
    const failed = res.value.length - done;
    addToast(`Sorted ${plural(done, 'file')}${failed ? `, ${failed} couldn't be` : ''}. Undo is under Recent activity.`, failed ? 'info' : 'success');
    setProposals(null);
    void refresh({ force: true });
    void refreshJournal();
    void loadActivity();
  };

  const act = async (cmd: 'rules_accept' | 'rules_dismiss' | 'rules_undo', a: RuleActivity) => {
    try {
      const r = await invoke<RuleActivity | null>(cmd, { id: a.id });
      if (r && r.status === 'failed') addToast(`${activityText(r)}: ${r.note ?? ''}`, 'error');
      void refresh({ force: true });
      void loadActivity();
    } catch (e) {
      addToast(String(e), 'error');
    }
  };

  const shown = activity.filter(a => a.status !== 'dismissed').slice(0, 30);
  const chosen = proposals?.filter(p => p.on && p.ruleId).length ?? 0;

  return (
    <Modal title="Folder Rules" subtitle={basename(dir)} onClose={onClose} size="lg" className="ft-modal fr-modal"
      note={<>New files in this folder are read by AI and sorted by your rules.{saved === 'saving' ? ' Saving…' : saved === 'saved' ? ' Saved.' : ''}</>}
      footer={<button className="btn btn-primary" onClick={onClose}>Done</button>}>
      <label className="tool-check fr-on">
        <input type="checkbox" checked={rules.enabled} onChange={e => set({ enabled: e.target.checked })} />
        Sort new files that arrive in “{basename(dir)}”
      </label>

      <div className="fr-rules" role="list" aria-label="Rules">
        {rules.rules.map((r, i) => (
          <div key={r.id} className="fr-rule" role="listitem">
            <span className="fr-label">When a file is</span>
            <input className="modal-input fr-when" value={r.when} spellCheck={false} aria-label={`Rule ${i + 1}: which files`}
              placeholder="a receipt, invoice or bill" onChange={e => setRule(r.id, { when: e.target.value })} />
            <button className="fr-del" aria-label={`Delete rule ${i + 1}`} title="Delete rule"
              onClick={() => set({ rules: rules.rules.filter(x => x.id !== r.id) })}>×</button>
            <span className="fr-label">then</span>
            <span className="fr-then">
              <select className="modal-input fr-act" aria-label={`Rule ${i + 1}: what to do`} value={r.action.kind}
                onChange={e => {
                  const kind = e.target.value as RuleAction['kind'];
                  setRule(r.id, { action: kind === 'move' ? { kind, dest: '' } : kind === 'tag' ? { kind, tag: '' } : { kind } });
                }}>
                <option value="move">Move it to</option>
                <option value="tag">Tag it</option>
                <option value="rename">Give it a clear name</option>
              </select>
              {r.action.kind === 'move' && (
                <>
                  <input className="modal-input fr-dest" value={r.action.dest} spellCheck={false} placeholder="~/Documents/Receipts"
                    aria-label={`Rule ${i + 1}: folder`} onChange={e => setRule(r.id, { action: { kind: 'move', dest: e.target.value } })} />
                  <button className="btn btn-ghost btn-sm" onClick={() => void chooseDest(r)}>Choose…</button>
                </>
              )}
              {r.action.kind === 'tag' && (
                <input className="modal-input fr-dest" value={r.action.tag} spellCheck={false} placeholder="Receipt"
                  aria-label={`Rule ${i + 1}: tag`} onChange={e => setRule(r.id, { action: { kind: 'tag', tag: e.target.value } })} />
              )}
              {r.action.kind === 'rename' && <span className="tool-hint">Names it after what's inside, like Smart Rename.</span>}
            </span>
          </div>
        ))}
      </div>
      <div className="chip-row">
        <button className="chip" onClick={() => set({ rules: [...rules.rules, newRule()] })}>+ Add Rule</button>
        <span className="tool-hint">Try:</span>
        {RULE_EXAMPLES.filter(x => !rules.rules.some(r => r.when === x.when)).map(x => (
          <button key={x.label} className="chip" onClick={() => {
            const blank = rules.rules.find(r => !r.when.trim());
            const add = newRule(x.when, x.action);
            set({ rules: blank ? rules.rules.map(r => (r === blank ? add : r)) : [...rules.rules, add] });
          }}>{x.label}</button>
        ))}
      </div>

      <Field label="When a new file fits a rule" stack>
        <ModeTabs modes={[['ask', 'Ask me first'], ['auto', 'Do it right away']] as const} value={rules.auto ? 'auto' : 'ask'}
          onChange={m => set({ auto: m === 'auto' })} />
      </Field>
      <AiProviderBar ai={ai} busy={!!busy || applying} onChange={() => setError(null)} />
      <AiProblemCard error={error} onClear={() => setError(null)} />

      <div className="fr-section">
        <div className="fr-section-head">
          <b>Files already here</b>
          {busy ? (
            <>
              <AiProgress label="Reading file" done={busy.done} total={busy.total} />
              <button className="btn btn-ghost btn-sm" onClick={cancelAi}>Stop</button>
            </>
          ) : proposals ? (
            <>
              <button className="btn btn-ghost btn-sm" onClick={() => setProposals(null)}>Clear</button>
              <button className="btn btn-primary btn-sm" disabled={!chosen || applying} onClick={() => void apply()}>
                {applying ? 'Sorting…' : `Sort ${plural(chosen, 'File')}`}
              </button>
            </>
          ) : (
            <button className="btn btn-ghost btn-sm" disabled={!ready.length || !ai.ready} onClick={() => void preview()}>Try on Files Already Here</button>
          )}
        </div>
        {proposals && (
          proposals.length === 0 ? <div className="tool-hint">There are no files directly in this folder.</div> : (
            <div className="ft-list fr-list">
              {proposals.map(p => {
                const rule = ruleById(p.ruleId);
                return (
                  <label key={p.path} className={`fr-row${rule ? '' : ' muted'}`} title={p.reason}>
                    <input type="checkbox" checked={p.on} disabled={!rule}
                      onChange={e => setProposals(ps => ps && ps.map(x => (x.path === p.path ? { ...x, on: e.target.checked } : x)))} />
                    <span className="at-name"><FileIcon type={kindOf(basename(p.path))} size={14} />{basename(p.path)}</span>
                    <span className="fr-what">{rule ? actionText(rule.action) : 'No rule fits'}{p.reason && <small>{p.reason}</small>}</span>
                  </label>
                );
              })}
            </div>
          )
        )}
      </div>

      <div className="fr-section">
        <div className="fr-section-head"><b>Recent activity</b></div>
        {shown.length === 0 ? <div className="tool-hint">Nothing yet. New files show up here as they're sorted.</div> : (
          <div className="ft-list fr-list">
            {shown.map(a => (
              <div key={a.id} className={`fr-row fr-${a.status}`}>
                <span className="fr-what">
                  {activityText(a)}
                  <small>{[ago(a.time), a.note].filter(Boolean).join(' · ')}</small>
                </span>
                <span className="fr-buttons">
                  {a.status === 'suggested' && <>
                    <button className="btn btn-ghost btn-sm" onClick={() => void act('rules_dismiss', a)}>Dismiss</button>
                    <button className="btn btn-primary btn-sm" onClick={() => void act('rules_accept', a)}>Do It</button>
                  </>}
                  {a.status === 'done' && <>
                    <button className="btn btn-ghost btn-sm" onClick={() => showFile(a.to ?? a.path)}>Show</button>
                    <button className="btn btn-ghost btn-sm" onClick={() => void act('rules_undo', a)}>Undo</button>
                  </>}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
      {ai.onGpt && <ChatGptWelcome />}
    </Modal>
  );
}
