import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../../store';
import type { AiAgent, ChatGptModel } from '../../types';
import { ErrorCard, Loading, basename, dirname } from './Modal';

/**
 * Pieces every AI dialog shares: which provider runs the request (ChatGPT
 * or an agent CLI), the ChatGPT account bar OpenAI asks for, the cards for
 * plan-usage problems, a progress bar, and the answer text with clickable
 * file citations.
 */

export const CHATGPT = 'chatgpt';
const PREF = 'fm.ai.agent';

/** Split an AI error into what went wrong and the text to show. */
export function aiProblem(error: string): { kind: 'limit' | 'signedOut' | 'notEligible' | 'other'; text: string } {
  const m = /^CHATGPT_([A-Z_]+): (.*)$/s.exec(error);
  if (!m) return { kind: 'other', text: error };
  const kind = m[1] === 'USAGE_LIMIT' ? 'limit' : m[1] === 'SIGNED_OUT' ? 'signedOut' : m[1] === 'NOT_ELIGIBLE' ? 'notEligible' : 'other';
  return { kind, text: m[2] };
}

export interface AiProvider {
  /** Still finding out what's installed. */
  loading: boolean;
  /** The agent CLIs, installed or not. */
  clis: AiAgent[];
  /** The provider requests go to. */
  current: string;
  choose: (id: string) => void;
  onGpt: boolean;
  name: string;
  /** The current provider can take a request now. */
  ready: boolean;
}

function readPref(): string | null {
  try { return localStorage.getItem(PREF); } catch { return null; }
}

/**
 * The provider for AI requests: the one the user last picked in any AI
 * dialog, else ChatGPT when signed in, else the first installed CLI, else
 * ChatGPT (whose sign-in then shows).
 */
export function useAiProvider(): AiProvider {
  const { aiAgents, ensureAiAgents, chatgpt, loadChatgpt } = useAppStore();
  const [picked, setPicked] = useState<string | null>(readPref);
  useEffect(() => { void ensureAiAgents(); void loadChatgpt(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const clis = (aiAgents ?? []).filter(a => a.kind !== 'account');
  const gptReady = !!chatgpt?.signedIn && chatgpt.planUsage;
  const pickedOk = picked === CHATGPT || clis.some(a => a.id === picked && a.installed);
  const current = pickedOk && picked ? picked : gptReady ? CHATGPT : clis.find(a => a.installed)?.id ?? CHATGPT;
  const onGpt = current === CHATGPT;
  return {
    loading: aiAgents === null,
    clis,
    current,
    choose: id => {
      setPicked(id);
      try { localStorage.setItem(PREF, id); } catch { /* private window */ }
    },
    onGpt,
    name: onGpt ? 'ChatGPT' : clis.find(a => a.id === current)?.name ?? current,
    ready: onGpt ? gptReady : clis.some(a => a.id === current && a.installed),
  };
}

/** What a request does with the user's files, for a dialog's footnote. */
export function aiNote(ai: AiProvider, what = 'the selected files'): string | undefined {
  if (!ai.ready) return undefined;
  return ai.onGpt
    ? `Sends ${what} to ChatGPT and uses your ChatGPT plan.`
    : `Runs ${ai.name} on this Mac. It can read ${what} but not change them.`;
}

/** The provider chips, and ChatGPT's account bar when it's picked. */
export function AiProviderBar({ ai, busy, onChange }: { ai: AiProvider; busy?: boolean; onChange?: () => void }) {
  if (ai.loading) return <Loading text="Looking for AI on this Mac…" />;
  return (
    <>
      <div className="ai-agents" role="radiogroup" aria-label="AI provider">
        {[{ id: CHATGPT, name: 'ChatGPT', installed: true }, ...ai.clis].map(a => (
          <button key={a.id} role="radio" aria-checked={ai.current === a.id} disabled={!a.installed || busy}
            className={`chip${ai.current === a.id ? ' active' : ''}`} onClick={() => { ai.choose(a.id); onChange?.(); }}
            title={a.installed ? undefined : 'Not installed'}>{a.name}</button>
        ))}
      </div>
      {ai.onGpt && <ChatGptAccount />}
    </>
  );
}

/** Sign-in states for ChatGPT, and the account bar once it's ready. */
export function ChatGptAccount() {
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
export function ChatGptWelcome() {
  const { chatgpt, chatgptAckWelcome, openChatgptUsage } = useAppStore();
  if (!chatgpt?.showWelcome) return null;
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

/** Why a request failed, with the fix as a button where there is one. Nothing for a cancel. */
export function AiProblemCard({ error, onClear }: { error: string | null; onClear?: () => void }) {
  const { chatgptSignIn, openChatgptUsage } = useAppStore();
  if (!error || error === 'CANCELLED') return null;
  const problem = aiProblem(error);
  if (problem.kind === 'limit') {
    return (
      <div className="validate-card bad">
        <span className="validate-icon" aria-hidden="true">!</span>
        <div className="ai-problem"><b>Usage limit reached</b><div className="tool-hint">{problem.text}</div></div>
        <button className="btn btn-primary btn-sm" onClick={openChatgptUsage}>Manage usage</button>
      </div>
    );
  }
  if (problem.kind === 'signedOut') {
    return (
      <div className="validate-card bad">
        <span className="validate-icon" aria-hidden="true">!</span>
        <div className="ai-problem"><b>Signed out of ChatGPT</b><div className="tool-hint">{problem.text}</div></div>
        <button className="btn btn-primary btn-sm" onClick={() => { onClear?.(); void chatgptSignIn(); }}>Sign in again</button>
      </div>
    );
  }
  if (problem.kind === 'notEligible') return <ErrorCard title="This plan can't be used here" text={problem.text} />;
  return <ErrorCard text={problem.text} />;
}

/** "Naming 8 of 24…" with a bar. */
export function AiProgress({ label, done, total }: { label: string; done: number; total: number }) {
  const pct = total ? Math.round((done / total) * 100) : 0;
  return (
    <div className="ai-progress" role="status">
      <div className="spinner" aria-hidden="true" />
      <span>{total > 1 ? `${label} ${Math.min(done + 1, total)} of ${total}…` : `${label}…`}</span>
      {total > 1 && <span className="ai-progress-bar" aria-hidden="true"><i style={{ width: `${pct}%` }} /></span>}
    </div>
  );
}

/** Show a file in its folder in the file window, selected. */
export function showFile(path: string) {
  const { navigate } = useAppStore.getState();
  void navigate(dirname(path)).then(() => useAppStore.setState({ selected: new Set([path]), cursorPath: path, anchorPath: path }));
}

const CITE = /\[\[([^\]\n]+)\]\]/;

/**
 * An AI answer: plain text, ``` code blocks with a Copy button, `inline
 * code`, and [[relative/path]] citations as buttons that show the file.
 * `root` is the folder citations are relative to.
 */
export function AiText({ text, root, onCite }: { text: string; root?: string; onCite?: (path: string) => void }) {
  const addToast = useAppStore(s => s.addToast);
  const blocks: { code: boolean; text: string }[] = [];
  // A fence still open while the answer streams in counts as code so far.
  const re = /```[^\n]*\n?([\s\S]*?)(?:```|$)/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) blocks.push({ code: false, text: text.slice(last, m.index) });
    blocks.push({ code: true, text: m[1].replace(/\n$/, '') });
    last = re.lastIndex;
    if (m[0].length === 0) break;
  }
  if (last < text.length) blocks.push({ code: false, text: text.slice(last) });
  // The line breaks around a fence belong to the fence, not blank lines of their own.
  blocks.forEach((b, i) => {
    if (b.code) return;
    if (blocks[i - 1]?.code) b.text = b.text.replace(/^\n/, '');
    if (blocks[i + 1]?.code) b.text = b.text.replace(/\n$/, '');
  });

  const resolve = (rel: string) => {
    const r = rel.trim().replace(/^\.\//, '');
    return r.startsWith('/') || !root ? r : `${root.replace(/\/$/, '')}/${r}`;
  };
  const inline = (t: string, key: number) => t.split(/(\[\[[^\]\n]+\]\]|`[^`\n]+`)/).map((piece, i) => {
    const cite = CITE.exec(piece);
    if (cite && piece.startsWith('[[')) {
      const path = resolve(cite[1]);
      return (
        <button key={`${key}-${i}`} type="button" className="ai-cite" title={`Show ${path}`} onClick={() => (onCite ?? showFile)(path)}>
          {basename(path)}
        </button>
      );
    }
    if (piece.length > 2 && piece.startsWith('`') && piece.endsWith('`')) return <code key={`${key}-${i}`}>{piece.slice(1, -1)}</code>;
    return piece;
  });

  return (
    <div className="ai-text" aria-live="polite">
      {blocks.map((b, i) => b.code ? (
        <div key={i} className="ai-code">
          <pre><code>{b.text}</code></pre>
          <button type="button" className="btn btn-ghost btn-sm" aria-label="Copy code" title="Copy code" onClick={() => {
            void navigator.clipboard.writeText(b.text).then(() => addToast('Copied', 'success'), () => {});
          }}>Copy</button>
        </div>
      ) : <span key={i}>{inline(b.text, i)}</span>)}
    </div>
  );
}
