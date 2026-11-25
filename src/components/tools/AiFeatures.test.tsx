import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke, convertFileSrc: (p: string) => p }));
vi.mock('@tauri-apps/api/event', () => ({ listen: () => Promise.resolve(() => {}), emitTo: () => Promise.resolve() }));

import { useAppStore } from '../../store';
import { BatchRenameModal, FindModal } from './GeneralTools';
import { AiModal, AutoTagModal } from './AiTools';
import type { AiAgent, ChatGptStatus, RenameRule } from '../../types';

const ready: ChatGptStatus = {
  signedIn: true, planUsage: true, name: null, email: 'me@example.com', model: null, showWelcome: false, signingIn: false,
};
const agents: AiAgent[] = [
  { id: 'chatgpt', name: 'ChatGPT', installed: true, kind: 'account' },
  { id: 'claude', name: 'Claude Code', installed: true, kind: 'cli' },
];
const calls = (cmd: string) => invoke.mock.calls.filter(c => c[0] === cmd);

/** Answer the backend; `extra` handles the feature's own commands. */
function backend(extra: Record<string, (args: Record<string, unknown>) => unknown> = {}) {
  invoke.mockImplementation((cmd: string, args: Record<string, unknown> = {}) => {
    if (extra[cmd]) return Promise.resolve(extra[cmd](args));
    switch (cmd) {
      case 'chatgpt_status': return Promise.resolve(ready);
      case 'ai_agents': return Promise.resolve(agents);
      case 'chatgpt_models': return Promise.resolve([]);
      default: return Promise.resolve(null);
    }
  });
}

beforeEach(() => {
  invoke.mockReset();
  localStorage.clear();
  useAppStore.setState({ aiAgents: null, chatgpt: null });
});

describe('Smart Rename', () => {
  const paths = ['/d/IMG_1.jpg', '/d/scan.pdf'];
  const preview = ({ paths: ps, rule }: Record<string, unknown>) => {
    const r = rule as RenameRule;
    return (ps as string[]).map((p, i) => ({
      from: p,
      to: r.mode === 'set' && r.names[i] ? `/d/${r.names[i]}` : p,
      error: null,
    }));
  };

  it('suggests names, lets you edit one, and renames with them', async () => {
    backend({
      rename_preview: preview,
      ai_suggest_names: () => [{ path: paths[0], name: 'Beach Sunset.jpg' }, { path: paths[1], name: 'Electricity Bill March.pdf' }],
      apply_renames: ({ pairs }) => ({ renamed: pairs, failed: [] }),
    });
    render(<BatchRenameModal paths={paths} initial="ai" onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Date First' }));
    fireEvent.click(screen.getByRole('button', { name: 'Suggest Names' }));
    const first = await screen.findByLabelText('New name for IMG_1.jpg');
    expect(first).toHaveValue('Beach Sunset.jpg');
    const [, args] = calls('ai_suggest_names')[0];
    expect(args).toMatchObject({ paths, style: 'dated', agent: 'chatgpt' });

    fireEvent.change(first, { target: { value: 'Sunset at Bondi.jpg' } });
    const rename = await screen.findByRole('button', { name: 'Rename 2 Items' });
    await waitFor(() => expect(calls('rename_preview').at(-1)?.[1]).toMatchObject({ rule: { mode: 'set', names: ['Sunset at Bondi.jpg', 'Electricity Bill March.pdf'] } }));
    fireEvent.click(rename);
    await waitFor(() => expect(calls('apply_renames')).toHaveLength(1));
    expect(calls('apply_renames')[0][1]).toEqual({ pairs: [[paths[0], '/d/Sunset at Bondi.jpg'], [paths[1], '/d/Electricity Bill March.pdf']] });
  });

  it('shows why naming failed', async () => {
    invoke.mockImplementation((cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === 'ai_suggest_names') return Promise.reject("CHATGPT_USAGE_LIMIT: You've used up your plan's limit for now.");
      if (cmd === 'rename_preview') return Promise.resolve(preview(args));
      if (cmd === 'chatgpt_status') return Promise.resolve(ready);
      if (cmd === 'ai_agents') return Promise.resolve(agents);
      return Promise.resolve([]);
    });
    render(<BatchRenameModal paths={paths} initial="ai" onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Suggest Names' }));
    expect(await screen.findByText('Usage limit reached')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Rename' })).toBeDisabled();
  });
});

describe('Auto-Tag', () => {
  const paths = ['/d/receipt.pdf', '/d/notes.md'];

  it('suggests tags, lets you leave one out, and adds the rest with undo', async () => {
    useAppStore.setState({
      entries: [
        { name: 'receipt.pdf', path: paths[0], is_dir: false, size: 1, modified: 0, ext: 'pdf', is_hidden: false, is_symlink: false, tags: ['Red'] },
        { name: 'notes.md', path: paths[1], is_dir: false, size: 1, modified: 0, ext: 'md', is_hidden: false, is_symlink: false, tags: ['Work'] },
      ],
    });
    backend({
      ai_suggest_tags: () => [{ path: paths[0], tags: ['Receipt', 'Tax 2024'] }, { path: paths[1], tags: ['Work', 'Lecture Notes'] }],
      add_tags: ({ items }) => (items as [string, string[]][]).map(([p, t]) => [p, [], t]),
    });
    render(<AutoTagModal paths={paths} onClose={() => {}} />);
    const suggest = await screen.findByRole('button', { name: 'Suggest Tags' });
    await waitFor(() => expect(suggest).toBeEnabled());
    fireEvent.click(suggest);
    await waitFor(() => expect(calls('ai_suggest_tags')).toHaveLength(1));
    expect((calls('ai_suggest_tags')[0][1] as { known: string[] }).known).toEqual(expect.arrayContaining(['Red', 'Work']));
    // "Work" is already on notes.md, so it isn't offered again.
    fireEvent.click(await screen.findByRole('button', { name: '+ Tax 2024' }));
    expect(screen.getByRole('button', { name: 'Tax 2024' })).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Add 2 Tags' }));
    await waitFor(() => expect(calls('add_tags')).toHaveLength(1));
    expect(calls('add_tags')[0][1]).toEqual({ items: [[paths[0], ['Receipt']], [paths[1], ['Lecture Notes']]] });
    await waitFor(() => expect(calls('journal_record')[0][1]).toMatchObject({ op: { kind: 'tags' } }));
  });
});

describe('Search by meaning', () => {
  it('reads the folder once, then finds files by what they are about', async () => {
    backend({
      semantic_search: ({ query }) => (query
        ? { hits: [{ path: '/d/Lease/flat.pdf', score: 0.7, snippet: 'The tenant agrees to pay rent…', by_name: false }], files: 3, partial: false }
        : { hits: [], files: 3, partial: false }),
    });
    render(<FindModal dir="/d" initial="meaning" onClose={() => {}} />);
    expect(await screen.findByText('3 files ready to search.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Search text'), { target: { value: 'rental contract' } });
    expect(await screen.findByText('The tenant agrees to pay rent…')).toBeInTheDocument();
    expect(screen.getByText('Lease')).toBeInTheDocument();
    const searches = calls('semantic_search').map(c => (c[1] as { query: string }).query);
    expect(searches).toEqual(['', 'rental contract']);
  });
});

describe('Ask a folder', () => {
  it('answers from the folder, and a citation shows the file', async () => {
    const navigate = vi.fn(() => Promise.resolve(true));
    useAppStore.setState({ navigate });
    backend({ ai_ask_folder: () => 'It is a small CLI, see [[src/main.rs]]. Build it with `cargo build`.' });
    render(<AiModal paths={['/d/proj']} folder onClose={() => {}} />);
    expect(screen.getByText('Ask About This Folder')).toBeInTheDocument();
    const chip = await screen.findByRole('button', { name: "What's in this folder?" });
    await waitFor(() => expect(chip).toBeEnabled());
    fireEvent.click(chip);
    const cite = await screen.findByRole('button', { name: 'main.rs' });
    expect(calls('ai_ask_folder')[0][1]).toMatchObject({ dir: '/d/proj', question: "What's in this folder?", agent: 'chatgpt', project: false });
    expect(screen.getByText('cargo build').tagName).toBe('CODE');
    fireEvent.click(cite);
    expect(navigate).toHaveBeenCalledWith('/d/proj/src');
    await waitFor(() => expect(useAppStore.getState().selected).toEqual(new Set(['/d/proj/src/main.rs'])));
  });

  it('Explain This Project asks straight away, with commands in code blocks', async () => {
    backend({ ai_ask_folder: () => 'How to run it:\n```\nnpm install\nnpm start\n```' });
    render(<AiModal paths={['/d/app']} folder project onClose={() => {}} />);
    expect(await screen.findByText(/npm install/)).toBeInTheDocument();
    expect(calls('ai_ask_folder')).toHaveLength(1);
    expect(calls('ai_ask_folder')[0][1]).toMatchObject({ dir: '/d/app', question: '', project: true });
    expect(screen.getByRole('button', { name: 'Copy code' })).toBeInTheDocument();
  });
});
