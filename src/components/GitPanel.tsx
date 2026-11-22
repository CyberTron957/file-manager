import { useAppStore } from '../store';
import { formatDate, gitBadge } from '../utils';
import type { GitPanelTab } from '../store';
import type { GitBranch, GitCommit, GitCommitDetail, GitCommitFile } from '../types';

/**
 * Right-hand git panel: working-tree changes, commit history, branches.
 * Sits beside the preview panel in .main-layout — both can be open at once.
 */

/** Renders a unified diff with +/- colouring by line prefix. */
function PatchView({ patch, truncated }: { patch: string; truncated: boolean }) {
  if (!patch) return <div className="git-empty">No textual changes in this commit.</div>;
  return (
    <pre className="git-patch">
      {patch.split('\n').map((line, i) => {
        let cls = 'git-patch-line';
        if (line.startsWith('+') && !line.startsWith('+++')) cls += ' diff-add';
        else if (line.startsWith('-') && !line.startsWith('---')) cls += ' diff-del';
        else if (line.startsWith('@@')) cls += ' diff-hunk';
        return <div key={i} className={cls}>{line || ' '}</div>;
      })}
      {truncated && <div className="git-patch-line diff-hunk">… patch truncated …</div>}
    </pre>
  );
}

function relPath(root: string, path: string): string {
  return path.startsWith(root + '/') ? path.slice(root.length + 1) : path;
}

function CommitFileRow({ root, file }: { root: string; file: GitCommitFile }) {
  const revealGitPath = useAppStore(s => s.revealGitPath);
  const letter = file.status[0];
  return (
    <button type="button" className="git-file-row" onClick={() => revealGitPath(file.path)} title={file.path}>
      <span className={`git-badge git-c-${letter.toLowerCase()}`}>{letter}</span>
      <span className="git-file-path">
        {file.old_path
          ? `${relPath(root, file.old_path)} → ${relPath(root, file.path)}`
          : relPath(root, file.path)}
      </span>
    </button>
  );
}

function CommitDetail({ root, detail }: { root: string; detail: GitCommitDetail }) {
  return (
    <div className="git-detail">
      <div className="git-detail-meta">
        <span className="git-hash">{detail.short}</span>
        <span>{detail.author}</span>
        <span>{formatDate(detail.time)}</span>
      </div>
      {detail.body.trim() && <div className="git-detail-body">{detail.body.trim()}</div>}
      <div className="git-detail-label">{detail.files.length} file{detail.files.length !== 1 ? 's' : ''} changed</div>
      {detail.files.map((f, i) => <CommitFileRow key={i} root={root} file={f} />)}
      <div className="git-detail-label">Diff</div>
      <PatchView patch={detail.patch} truncated={detail.patch_truncated} />
    </div>
  );
}

function CommitRow({ commit, expanded, root }: { commit: GitCommit; expanded: boolean; root: string }) {
  const loadGitDetail = useAppStore(s => s.loadGitDetail);
  const detail = useAppStore(s => s.gitDetail);
  return (
    <>
      <button
        type="button"
        className={`git-commit-row${expanded ? ' expanded' : ''}`}
        onClick={() => void loadGitDetail(commit.hash)}
        title={commit.subject}
        aria-expanded={expanded}
      >
        <span className="git-hash">{commit.short}</span>
        <span className="git-commit-subject">{commit.subject}</span>
        <span className="git-commit-meta">{commit.author}</span>
        {commit.refs && <span className="git-commit-refs">{commit.refs}</span>}
      </button>
      {expanded && detail && <CommitDetail root={root} detail={detail} />}
    </>
  );
}

function BranchRow({ branch }: { branch: GitBranch }) {
  const checkoutBranch = useAppStore(s => s.checkoutBranch);
  return (
    <div className={`git-branch-row${branch.is_head ? ' head' : ''}`}>
      <span className="git-branch-name">
        {branch.is_head && <span className="git-head-dot" title="current branch">●</span>}
        {branch.name}
        {branch.is_remote && <span className="git-remote-tag">remote</span>}
      </span>
      <span className="git-hash">{branch.short_hash}</span>
      {!branch.is_head && !branch.is_remote && (
        <button
          className="git-switch-btn"
          onClick={() => void checkoutBranch(branch.name)}
          title={`git switch ${branch.name}`}
        >
          Switch
        </button>
      )}
    </div>
  );
}

export function GitPanel() {
  const open = useAppStore(s => s.gitPanelOpen);
  const root = useAppStore(s => s.gitRoot);
  const branch = useAppStore(s => s.gitBranch);
  const detached = useAppStore(s => s.gitDetached);
  const ahead = useAppStore(s => s.gitAhead);
  const behind = useAppStore(s => s.gitBehind);
  const files = useAppStore(s => s.gitFiles);
  const tab = useAppStore(s => s.gitPanelTab);
  const commits = useAppStore(s => s.gitCommits);
  const logDone = useAppStore(s => s.gitLogDone);
  const logLoading = useAppStore(s => s.gitLogLoading);
  const detail = useAppStore(s => s.gitDetail);
  const branches = useAppStore(s => s.gitBranches);
  const toggleGitPanel = useAppStore(s => s.toggleGitPanel);
  const setGitPanelTab = useAppStore(s => s.setGitPanelTab);
  const loadGitLog = useAppStore(s => s.loadGitLog);
  const refreshGit = useAppStore(s => s.refreshGit);
  const loadGitBranches = useAppStore(s => s.loadGitBranches);
  const revealGitPath = useAppStore(s => s.revealGitPath);

  if (!open) return null;

  const repoName = root?.split('/').filter(Boolean).pop() ?? '';
  const sortedFiles = [...files].sort((a, b) => a.path.localeCompare(b.path));

  const TABS: { id: GitPanelTab; label: string }[] = [
    { id: 'changes', label: `Changes${files.length ? ` ${files.length}` : ''}` },
    { id: 'history', label: 'History' },
    { id: 'branches', label: 'Branches' },
  ];

  return (
    <aside className="git-panel">
      <div className="git-panel-header">
        <span className="git-repo-name" title={root ?? ''}>{repoName || 'Git'}</span>
        {root && (
          <span className="git-branch-chip" title={detached ? 'detached HEAD' : branch}>
            ⎇ {detached ? 'detached' : branch || '—'}
            {ahead > 0 && <span className="git-ahead"> ↑{ahead}</span>}
            {behind > 0 && <span className="git-behind"> ↓{behind}</span>}
          </span>
        )}
        <span className="git-panel-spacer" />
        <button
          className="nav-btn"
          title="Refresh status"
          onClick={() => {
            void refreshGit();
            if (tab === 'history') void loadGitLog(true);
            if (tab === 'branches') void loadGitBranches();
          }}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M17.65 6.35A7.96 7.96 0 0012 4C7.58 4 4 7.58 4 12s3.58 8 8 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0112 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>
        </button>
        <button className="nav-btn" title="Close git panel" onClick={() => toggleGitPanel()}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>
        </button>
      </div>

      <div className="git-tabs">
        {TABS.map(t => (
          <button
            key={t.id}
            className={`git-tab${tab === t.id ? ' active' : ''}`}
            onClick={() => setGitPanelTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="git-panel-body">
        {!root && (
          <div className="git-empty">
            Not a git repository.
          </div>
        )}

        {root && tab === 'changes' && (
          sortedFiles.length === 0 ? (
            <div className="git-empty">Working tree clean.</div>
          ) : (
            sortedFiles.map(f => {
              const badge = gitBadge(f.xy);
              return (
                <div
                  key={f.path}
                  className="git-file-row"
                  onClick={() => revealGitPath(f.path)}
                  title={f.old_path ? `${f.old_path} → ${f.path}` : f.path}
                >
                  <span className={`git-badge ${badge?.cls ?? ''}`}>{badge?.ch ?? f.xy.trim()}</span>
                  <span className="git-file-path">
                    {f.old_path
                      ? `${relPath(root, f.old_path)} → ${relPath(root, f.path)}`
                      : relPath(root, f.path)}
                  </span>
                </div>
              );
            })
          )
        )}

        {root && tab === 'history' && (
          <>
            {commits.length === 0 && !logLoading && (
              <div className="git-empty">No commits yet.</div>
            )}
            {commits.map(c => (
              <CommitRow
                key={c.hash}
                commit={c}
                expanded={detail?.hash === c.hash}
                root={root}
              />
            ))}
            {logLoading && <div className="git-empty">Loading…</div>}
            {!logDone && !logLoading && (
              <button className="git-load-more" onClick={() => void loadGitLog()}>
                Load more
              </button>
            )}
          </>
        )}

        {root && tab === 'branches' && (
          branches.length === 0 ? (
            <div className="git-empty">No branches.</div>
          ) : (
            branches.map(b => <BranchRow key={`${b.is_remote}:${b.name}`} branch={b} />)
          )
        )}
      </div>
    </aside>
  );
}
