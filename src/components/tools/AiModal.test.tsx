import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke, convertFileSrc: (p: string) => p }));
vi.mock('@tauri-apps/api/event', () => ({ listen: () => Promise.resolve(() => {}), emitTo: () => Promise.resolve() }));

import { useAppStore } from '../../store';
import { AiModal } from './GeneralTools';
import type { AiAgent, ChatGptStatus } from '../../types';

const signedOut: ChatGptStatus = {
  signedIn: false, planUsage: false, name: null, email: null, model: null, showWelcome: false, signingIn: false,
};
const ready: ChatGptStatus = { ...signedOut, signedIn: true, planUsage: true, email: 'me@example.com' };
const chatgpt: AiAgent = { id: 'chatgpt', name: 'ChatGPT', installed: false, kind: 'account' };
const claude: AiAgent = { id: 'claude', name: 'Claude Code', installed: true, kind: 'cli' };

/** Answer the dialog's backend calls; `ask` handles ai_ask. */
function backend(status: ChatGptStatus, agents: AiAgent[], ask: () => Promise<unknown> = () => Promise.resolve('An answer')) {
  invoke.mockImplementation((cmd: string) => {
    switch (cmd) {
      case 'chatgpt_status': return Promise.resolve(status);
      case 'ai_agents': return Promise.resolve(agents);
      case 'chatgpt_models': return Promise.resolve([]);
      case 'ai_ask': return ask();
      default: return Promise.resolve(null);
    }
  });
}

const calls = (cmd: string) => invoke.mock.calls.filter(c => c[0] === cmd);

beforeEach(() => {
  invoke.mockReset();
  useAppStore.setState({ aiAgents: null, chatgpt: null });
});

describe('Ask AI with Sign in with ChatGPT', () => {
  it('offers ChatGPT sign-in when no AI tool is installed', async () => {
    backend(signedOut, [chatgpt, { ...claude, installed: false }]);
    render(<AiModal paths={['/d/a.txt']} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue with ChatGPT' }));
    expect(calls('chatgpt_sign_in')).toEqual([['chatgpt_sign_in', { consent: false }]]);
    expect(screen.queryByPlaceholderText('Ask anything about the file…')).toBeNull();
  });

  it('starts on an installed CLI while ChatGPT is signed out', async () => {
    backend(signedOut, [chatgpt, claude]);
    render(<AiModal paths={['/d/a.txt']} onClose={() => {}} />);
    expect(await screen.findByRole('radio', { name: 'Claude Code' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText(/It can read the selected files but not change them/)).toBeInTheDocument();
  });

  it('asks ChatGPT once signed in with plan usage', async () => {
    backend(ready, [{ ...chatgpt, installed: true }, claude]);
    render(<AiModal paths={['/d/a.txt']} onClose={() => {}} />);
    expect(await screen.findByText('Using ChatGPT plan')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'ChatGPT' })).toHaveAttribute('aria-checked', 'true');
    fireEvent.change(screen.getByPlaceholderText('Ask anything about the file…'), { target: { value: 'What is it?' } });
    fireEvent.click(screen.getByRole('button', { name: /^Ask/ }));
    expect(await screen.findByText('An answer')).toBeInTheDocument();
    const [, args] = calls('ai_ask')[0];
    expect(args).toMatchObject({ paths: ['/d/a.txt'], prompt: 'What is it?', agent: 'chatgpt' });
    expect(String((args as { id: string }).id)).toMatch(/^ai-/);
  });

  it('turns a usage-limit error into a Manage usage action', async () => {
    backend(ready, [{ ...chatgpt, installed: true }], () => Promise.reject("CHATGPT_USAGE_LIMIT: You've used up your ChatGPT plan's limit for now."));
    render(<AiModal paths={['/d/a.txt']} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Summarize this briefly' }));
    expect(await screen.findByText('Usage limit reached')).toBeInTheDocument();
    const manage = screen.getAllByRole('button', { name: 'Manage usage' });
    fireEvent.click(manage[manage.length - 1]);
    await waitFor(() => expect(calls('chatgpt_open_usage')).toHaveLength(1));
  });

  it('asks again for plan usage after it was turned down', async () => {
    backend({ ...ready, planUsage: false }, [chatgpt]);
    render(<AiModal paths={['/d/a.txt']} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Allow plan usage' }));
    expect(calls('chatgpt_sign_in')).toEqual([['chatgpt_sign_in', { consent: true }]]);
  });

  it('shows the one-time plan notice until it is dismissed', async () => {
    backend({ ...ready, showWelcome: true }, [{ ...chatgpt, installed: true }]);
    render(<AiModal paths={['/d/a.txt']} onClose={() => {}} />);
    expect(await screen.findByRole('dialog', { name: "You're using your ChatGPT plan" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    await waitFor(() => expect(calls('chatgpt_ack_welcome')).toHaveLength(1));
  });
});
