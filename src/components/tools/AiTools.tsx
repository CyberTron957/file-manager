import { useState } from 'react';
import { useAppStore } from '../../store';
import { Loading, Modal, basename, dirname } from './Modal';
import { FileChips, useCopy } from './GeneralTools';
import { AiProblemCard, AiProviderBar, AiText, ChatGptWelcome, aiNote, useAiProvider } from './AiShared';

const plural = (n: number, word: string, many = `${word}s`) => `${n.toLocaleString()} ${n === 1 ? word : many}`;

// ── Ask AI ──────────────────────────────────────────────────

const QUICK_ASK = ['Summarize this briefly', 'What are the key points?', 'List any action items', 'What is this file for?'];

export function AiModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const { askAi, cancelAi } = useAppStore();
  const ai = useAiProvider();
  const copy = useCopy();
  const [prompt, setPrompt] = useState('');
  const [asked, setAsked] = useState('');
  const [answer, setAnswer] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const ask = async (p?: string) => {
    const q = (p ?? prompt).trim();
    if (!q || busy || !ai.ready) return;
    setBusy(true);
    setAnswer('');
    setError(null);
    setAsked(q);
    let streamed = '';
    const res = await askAi(paths, q, ai.current, piece => { streamed += piece; setAnswer(streamed); });
    setBusy(false);
    if ('text' in res) setAnswer(res.text);
    else {
      if (!streamed) setAnswer(null);
      setError(res.error);
    }
  };

  return (
    <Modal title="Ask AI" subtitle={paths.length === 1 ? basename(paths[0]) : plural(paths.length, 'file')} onClose={onClose} size="lg" className="ft-modal"
      note={aiNote(ai)}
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
          <textarea className="modal-input ai-prompt" placeholder="Ask anything about the file…" value={prompt} autoFocus
            onChange={e => setPrompt(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void ask(); }} />
          <div className="chip-row" style={{ margin: 0 }}>
            {QUICK_ASK.map(q => <button key={q} className="chip" disabled={busy} onClick={() => { setPrompt(q); void ask(q); }}>{q}</button>)}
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
            ? <AiText text={answer} root={dirname(paths[0])} />
            : <Loading text={ai.onGpt ? 'Thinking…' : 'Thinking… this can take up to a minute.'} />}
        </div>
      )}
      {ai.onGpt && <ChatGptWelcome />}
    </Modal>
  );
}
