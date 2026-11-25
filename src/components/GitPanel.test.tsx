import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const invoke = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({ invoke: (cmd: string, args: unknown) => invoke(cmd, args) }));

import { useAppStore } from '../store';
import { GitPanel } from './GitPanel';
import type { GitBranch, GitCommit, GitCommitDetail } from '../types';

const now = Math.floor(Date.now() / 1000);

const branches: GitBranch[] = [
  { name: 'feature', short_hash: 'bbb', is_head: false, upstream: '', is_remote: false },
  { name: 'main', short_hash: 'aaa', is_head: true, upstream: 'origin/main', is_remote: false },
  { name: 'origin/main', short_hash: 'ccc', is_head: false, upstream: '', is_remote: true },
];

const commit: GitCommit = {
  hash: 'a'.repeat(40), short: 'aaaaaaa', author: 'me', email: 'me@x', time: now,
  subject: 'Make the panel readable', refs: 'HEAD -> main, origin/main',
};

const detail: GitCommitDetail = {
  hash: commit.hash, short: commit.short, author: 'me', email: 'me@x', time: now,
  body: 'Make the panel readable\n\nThe body is hard-wrapped by git\nat seventy-two columns.\n\n- first point\n- second point',
  files: [{ status: 'M', path: '/repo/src/a.ts', old_path: null }],
  patch: 'diff --git a/src/a.ts b/src/a.ts\nindex 1..2 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new',
  patch_truncated: false,
};

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
    switch (cmd) {
      case 'path_exists': return args.path === '/repo/newdir/.';
      case 'git_branches': return branches;
      case 'git_log': return [commit];
      case 'git_commit_detail': return detail;
      default: return null;
    }
  });
  useAppStore.setState({
    gitPanelOpen: true,
    gitPanelTab: 'changes',
    gitRoot: '/repo',
    gitBranch: 'main',
    gitDetached: false,
    gitAhead: 2,
    gitBehind: 0,
    gitFiles: [
      { path: '/repo/src/a.ts', xy: ' M', old_path: null },
      { path: '/repo/newdir', xy: '??', old_path: null },
      { path: '/repo/gone.txt', xy: ' D', old_path: null },
    ],
    gitBranches: branches,
    gitCommits: [],
    gitLogDone: false,
    gitDetail: null,
  });
});

describe('GitPanel', () => {
  it('groups changes under plain words, names first, folders dimmed', async () => {
    render(<GitPanel />);
    expect(screen.getByRole('region', { name: 'Modified, 1' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Deleted, 1' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'a.ts, Changed since the last commit, in src' })).toBeInTheDocument();
    // An untracked folder is told apart from a file.
    expect(await screen.findByRole('button', { name: 'newdir, New folder, not tracked by Git yet' })).toBeInTheDocument();
    expect(screen.getByText('2 commits to push')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Changes/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('tab', { name: 'Branches' })).toBeNull();
  });

  it('switches branch from the header menu, current branch first', async () => {
    render(<GitPanel />);
    fireEvent.click(screen.getByRole('button', { name: /Branch: main/ }));
    const menu = await screen.findByRole('menu', { name: 'Switch branch' });
    const rows = within(menu).getAllByRole('menuitem');
    expect(rows.map(r => r.textContent)).toEqual(['main', 'feature']); // remotes left out
    fireEvent.click(rows[1]);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('git_checkout', { path: '/repo', branch: 'feature' }));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('says when a branch has never been pushed', () => {
    useAppStore.setState({
      gitAhead: 0,
      gitBranches: [{ name: 'main', short_hash: 'a', is_head: true, upstream: '', is_remote: false }],
    });
    render(<GitPanel />);
    expect(screen.getByText('Not pushed anywhere yet')).toBeInTheDocument();
  });

  it('shows history by day; an opened commit reads as prose and hides the diff until asked', async () => {
    render(<GitPanel />);
    fireEvent.click(screen.getByRole('tab', { name: 'History' }));
    expect(await screen.findByRole('heading', { name: 'Today' })).toBeInTheDocument();
    expect(screen.getByTitle('Your current branch: main')).toBeInTheDocument();
    expect(screen.getByTitle('The remote copy is at this commit: origin/main')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Make the panel readable/ }));
    const body = await screen.findByText(/The body is hard-wrapped/);
    // Subject not repeated; wrapped lines joined; list items keep their lines.
    expect(body.textContent).toBe(
      'The body is hard-wrapped by git at seventy-two columns.\n\n- first point\n- second point',
    );
    expect(screen.queryByText('+new')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show line-by-line changes' }));
    expect(screen.getByText('+new')).toBeInTheDocument();
    expect(screen.queryByText(/^index /)).toBeNull(); // git plumbing lines dropped
  });
});
