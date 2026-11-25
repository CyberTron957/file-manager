import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../store';
import { fileTypeForName, formatDate, gitBadge } from '../utils';
import { FileIcon } from './FileIcon';
import { useMenuKeyboard } from '../hooks/useMenuKeyboard';
import type { GitPanelTab } from '../store';
import type { GitBranch, GitCommit, GitCommitDetail, GitStatusFile } from '../types';
import '../styles/git.css';

/**
 * Right-hand git panel: what changed since the last commit, and the commit
 * history. The branch, and switching it, lives in the header.
 *
 * Written to be read at a glance: changes are grouped under plain words
 * (Modified, New, Deleted) instead of porcelain letters, file names come
 * before their folders, and commit hashes stay out of the way until a
 * commit is opened. Sits beside the preview panel in .main-layout.
 */

// ── Change lists ───────────────────────────────────────────

type ChangeKind = 'conflict' | 'modified' | 'new' | 'renamed' | 'deleted';

/** Display order, label and colour for each kind of change. */
const KINDS: { kind: ChangeKind; label: string; tone: string }[] = [
  { kind: 'conflict', label: 'Conflicts', tone: 'conf' },
  { kind: 'modified', label: 'Modified',  tone: 'mod' },
  { kind: 'new',      label: 'New',       tone: 'add' },
  { kind: 'renamed',  label: 'Renamed',   tone: 'ren' },
  { kind: 'deleted',  label: 'Deleted',   tone: 'del' },
];

interface ChangeItem {
  path: string;
  oldPath?: string | null;
  kind: ChangeKind;
  /** One plain sentence for the tooltip and VoiceOver. */
  hint: string;
  /** An untracked folder (git lists one entry for the whole folder). */
  isDir?: boolean;
}

/** A working-tree status code (porcelain XY) as a kind of change. */
function workingChange(xy: string): Pick<ChangeItem, 'kind' | 'hint'> | null {
  switch (gitBadge(xy)?.ch) {
    case 'U': return { kind: 'conflict', hint: 'Has merge conflicts to resolve' };
    case 'M': return { kind: 'modified', hint: 'Changed since the last commit' };
    case 'A': return { kind: 'new', hint: 'New file, staged for the next commit' };
    case '?': return { kind: 'new', hint: 'New file, not tracked by Git yet' };
    case 'R': return { kind: 'renamed', hint: 'Renamed' };
    case 'D': return { kind: 'deleted', hint: 'Deleted since the last commit' };
    default: return null;
  }
}

/** A commit's per-file status letter (A/M/D/R/C/T) as a kind of change. */
function commitChange(status: string): Pick<ChangeItem, 'kind' | 'hint'> {
  switch (status[0]) {
    case 'A': return { kind: 'new', hint: 'Added in this commit' };
    case 'D': return { kind: 'deleted', hint: 'Deleted in this commit' };
    case 'R': return { kind: 'renamed', hint: 'Renamed in this commit' };
    case 'C': return { kind: 'new', hint: 'Copied in this commit' };
    default: return { kind: 'modified', hint: 'Changed in this commit' };
  }
}

function relPath(root: string, path: string): string {
  return path.startsWith(root + '/') ? path.slice(root.length + 1) : path;
}

function ChangeRow({ root, item }: { root: string; item: ChangeItem }) {
  const revealGitPath = useAppStore(s => s.revealGitPath);
  const rel = relPath(root, item.path);
  const slash = rel.lastIndexOf('/');
  const name = rel.slice(slash + 1);
  const folder = slash > 0 ? rel.slice(0, slash) : '';
  const oldName = item.oldPath ? relPath(root, item.oldPath).split('/').pop() : null;
  const was = oldName && oldName !== name ? oldName : null;
  const hint = was ? `${item.hint}, was ${was}` : item.hint;
  return (
    <button
      type="button"
      className={`git-row${item.kind === 'deleted' ? ' gone' : ''}`}
      onClick={() => revealGitPath(item.path)}
      title={`${rel}\n${hint}`}
      aria-label={`${name}, ${hint}${folder ? `, in ${folder}` : ''}`}
    >
      <FileIcon type={item.isDir ? 'folder' : fileTypeForName(name)} size={14} />
      <span className="git-row-name">{name}</span>
      {was && <span className="git-row-was">was {was}</span>}
      {folder && <span className="git-row-folder">{folder}</span>}
    </button>
  );
}

/** Changes grouped under a heading per kind, conflicts first. */
function ChangeList({ root, items }: { root: string; items: ChangeItem[] }) {
  return (
    <>
      {KINDS.map(({ kind, label, tone }) => {
        const group = items
          .filter(i => i.kind === kind)
          .sort((a, b) => a.path.localeCompare(b.path));
        if (!group.length) return null;
        return (
          <section key={kind} className="git-group" aria-label={`${label}, ${group.length}`}>
            <h3 className="git-group-head">
              <span className={`git-dot tone-${tone}`} aria-hidden="true" />
              {label}
              <span className="git-group-count">{group.length}</span>
            </h3>
            {group.map(item => <ChangeRow key={item.path} root={root} item={item} />)}
          </section>
        );
      })}
    </>
  );
}

function EmptyState({ icon, title, text }: { icon: React.ReactNode; title: string; text: string }) {
  return (
    <div className="git-empty">
      <span className="git-empty-icon" aria-hidden="true">{icon}</span>
      <span className="git-empty-title">{title}</span>
      <span className="git-empty-text">{text}</span>
    </div>
  );
}

const CheckCircle = (
  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="9" /><path d="M8 12.5l2.6 2.6L16 9.6" />
  </svg>
);

const BranchIcon = ({ size = 13 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
    <circle cx="4.5" cy="3.5" r="1.6" /><circle cx="4.5" cy="12.5" r="1.6" /><circle cx="11.5" cy="5" r="1.6" />
    <path d="M4.5 5.1v5.8M11.5 6.6c0 2.6-7 2.2-7 4.3" />
  </svg>
);

/** Which untracked entries are folders. Git reports a new folder as one
 *  entry, and status drops its trailing slash; `<path>/.` exists only when
 *  the path is a folder, so one cheap check per entry tells them apart. */
function useUntrackedDirs(files: GitStatusFile[]): Set<string> {
  const [dirs, setDirs] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    let live = true;
    const untracked = files.filter(f => f.xy === '??').slice(0, 300);
    Promise.all(untracked.map(f =>
      invoke<boolean>('path_exists', { path: `${f.path}/.` })
        .then(isDir => (isDir ? f.path : null))
        .catch(() => null),
    )).then(found => {
      if (live) setDirs(new Set(found.filter((p): p is string => p !== null)));
    });
    return () => { live = false; };
  }, [files]);
  return dirs;
}

function ChangesView({ root }: { root: string }) {
  const files = useAppStore(s => s.gitFiles);
  const untrackedDirs = useUntrackedDirs(files);
  const items = useMemo(() => {
    const out: ChangeItem[] = [];
    for (const f of files) {
      const c = workingChange(f.xy);
      if (!c) continue;
      const isDir = untrackedDirs.has(f.path);
      out.push({
        path: f.path,
        oldPath: f.old_path,
        ...c,
        ...(isDir && { isDir, hint: 'New folder, not tracked by Git yet' }),
      });
    }
    return out;
  }, [files, untrackedDirs]);

  if (!items.length) {
    return <EmptyState icon={CheckCircle} title="No changes" text="Everything in this repository is committed." />;
  }
  return <ChangeList root={root} items={items} />;
}

// ── Header: branch picker and sync state ───────────────────

function BranchPicker() {
  const branch = useAppStore(s => s.gitBranch);
  const detached = useAppStore(s => s.gitDetached);
  const branches = useAppStore(s => s.gitBranches);
  const loading = useAppStore(s => s.gitBranchesLoading);
  const loadGitBranches = useAppStore(s => s.loadGitBranches);
  const checkoutBranch = useAppStore(s => s.checkoutBranch);
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useMenuKeyboard(menuRef, open, { focusFirst: true, label: 'Switch branch' });

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      // The button is inside the anchor too: let its own click toggle.
      if ((e.target as HTMLElement).closest('.git-branch-anchor')) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  // Current branch first, so the menu opens with it highlighted.
  const local = branches
    .filter(b => !b.is_remote)
    .sort((a, b) => Number(b.is_head) - Number(a.is_head) || a.name.localeCompare(b.name));
  const label = detached ? 'No branch' : branch || '—';

  return (
    <div className="git-branch-anchor">
      <button
        type="button"
        className={`git-branch-btn${open ? ' open' : ''}`}
        onClick={() => {
          if (!open) void loadGitBranches();
          setOpen(o => !o);
        }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Branch: ${label}. Switch branch`}
        title={detached ? 'Not on a branch: you have a single commit checked out' : 'Switch branch'}
      >
        <BranchIcon />
        <span className="git-branch-text">{label}</span>
        <svg className="git-chevron" width="9" height="9" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M2 3.5l3 3 3-3" stroke="currentColor" strokeWidth="1.4" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div ref={menuRef} className="agent-menu git-branch-menu" onContextMenu={e => e.preventDefault()}>
          <div className="ctx-label">Switch branch</div>
          {local.length === 0 && (
            <div className="ctx-item disabled">{loading ? 'Loading…' : 'No branches yet'}</div>
          )}
          {local.map(b => (
            <div
              key={b.name}
              className={`ctx-item${b.is_head ? ' current' : ''}`}
              aria-current={b.is_head || undefined}
              title={b.is_head ? 'Current branch' : `Switch to ${b.name}`}
              onClick={() => {
                setOpen(false);
                if (!b.is_head) void checkoutBranch(b.name);
              }}
            >
              <span className="ctx-item-icon">
                {b.is_head && (
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 8.5l3.2 3.2L13 5" />
                  </svg>
                )}
              </span>
              <span className="git-menu-branch">{b.name}</span>
            </div>
          ))}
          {local.length === 1 && <div className="git-menu-note">This is the only branch.</div>}
        </div>
      )}
    </div>
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** How this branch stands against its remote copy, in words. */
function syncState(
  detached: boolean, ahead: number, behind: number, head: GitBranch | undefined,
): { text: string; title: string; tone: 'pending' | 'ok' | 'quiet' } | null {
  if (detached) return null;
  const remote = head?.upstream || 'the remote';
  if (ahead && behind) {
    return {
      text: `${ahead} to push · ${behind} to pull`,
      title: `${plural(ahead, 'commit')} here aren't on ${remote} yet, and ${remote} has ${plural(behind, 'commit')} you don't have`,
      tone: 'pending',
    };
  }
  if (ahead) {
    return { text: `${plural(ahead, 'commit')} to push`, title: `Not on ${remote} yet`, tone: 'pending' };
  }
  if (behind) {
    return { text: `${plural(behind, 'commit')} to pull`, title: `${remote} has commits you don't have`, tone: 'pending' };
  }
  if (!head) return null; // branch list not loaded yet
  if (!head.upstream) {
    return { text: 'Not pushed anywhere yet', title: 'This branch only exists on this Mac', tone: 'quiet' };
  }
  return { text: 'Up to date', title: `Matches ${head.upstream}`, tone: 'ok' };
}

// ── History ────────────────────────────────────────────────

const DAY_MS = 86_400_000;
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

function dayLabel(unix: number): string {
  const d = new Date(unix * 1000);
  const now = new Date();
  const days = Math.round((startOfDay(now) - startOfDay(d)) / DAY_MS);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days > 1 && days < 7) return d.toLocaleDateString('en-US', { weekday: 'long' });
  return d.toLocaleDateString('en-US', {
    weekday: 'short', month: 'short', day: 'numeric',
    year: d.getFullYear() !== now.getFullYear() ? 'numeric' : undefined,
  });
}

const timeLabel = (unix: number) =>
  new Date(unix * 1000).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

interface RefTag { label: string; kind: 'head' | 'branch' | 'remote' | 'tag' }

/** `git log %D` ("HEAD -> main, origin/main, tag: v1") as labelled tags. */
function parseRefs(refs: string, remotes: Set<string>): RefTag[] {
  const out: RefTag[] = [];
  for (const raw of refs.split(',').map(r => r.trim()).filter(Boolean)) {
    if (raw === 'HEAD' || raw.endsWith('/HEAD')) continue;
    if (raw.startsWith('HEAD -> ')) out.push({ label: raw.slice(8), kind: 'head' });
    else if (raw.startsWith('tag: ')) out.push({ label: raw.slice(5), kind: 'tag' });
    else if (remotes.has(raw) || (!remotes.size && raw.startsWith('origin/'))) out.push({ label: raw, kind: 'remote' });
    else out.push({ label: raw, kind: 'branch' });
  }
  return out;
}

const REF_TITLE: Record<RefTag['kind'], string> = {
  head: 'Your current branch',
  branch: 'Branch',
  remote: 'The remote copy is at this commit',
  tag: 'Tag',
};

/** The commit message minus its subject line, re-flowed: git wraps bodies
 *  at ~72 columns, which reads as ragged lines in a narrow panel. List
 *  items and indented (code) lines keep their own line. */
function messageBody(full: string, subject: string): string {
  let text = full.replace(/\r/g, '').trim();
  // %s is the first paragraph joined into one line, so compare it that way.
  const firstBreak = text.search(/\n\s*\n/);
  const first = firstBreak < 0 ? text : text.slice(0, firstBreak);
  if (first.replace(/\s*\n\s*/g, ' ').trim() === subject.trim()) {
    text = firstBreak < 0 ? '' : text.slice(firstBreak).trim();
  }
  const isItem = (l: string) => /^\s*([-*•]|\d+[.)])\s/.test(l);
  return text
    .split(/\n\s*\n/)
    .map(para => {
      const out: string[] = [];
      for (const line of para.split('\n')) {
        const prev = out[out.length - 1];
        const indented = /^\s{2,}\S/.test(line);
        if (prev === undefined || isItem(line) || (indented && !isItem(prev))) out.push(line.trimEnd());
        else out[out.length - 1] = `${prev} ${line.trim()}`;
      }
      return out.join('\n');
    })
    .join('\n\n');
}

/** The commit's unified diff, with git's plumbing lines dropped and each
 *  file introduced by its path. */
function PatchView({ patch, truncated }: { patch: string; truncated: boolean }) {
  if (!patch) return <div className="git-patch-empty">No line changes (binary files or only renames).</div>;
  const rows: React.ReactNode[] = [];
  patch.split('\n').forEach((line, i) => {
    const file = /^diff --git a\/.* b\/(.*)$/.exec(line);
    if (file) {
      rows.push(<div key={i} className="git-patch-file">{file[1]}</div>);
      return;
    }
    if (/^(index |--- |\+\+\+ |new file mode|deleted file mode|old mode|new mode|similarity index|rename from|rename to)/.test(line)) return;
    let cls = 'git-patch-line';
    if (line.startsWith('+')) cls += ' diff-add';
    else if (line.startsWith('-')) cls += ' diff-del';
    else if (line.startsWith('@@')) cls += ' diff-hunk';
    rows.push(<div key={i} className={cls}>{line || ' '}</div>);
  });
  return (
    <div className="git-patch">
      {rows}
      {truncated && <div className="git-patch-line diff-hunk">… the rest of this diff is too long to show</div>}
    </div>
  );
}

function CommitDetail({ root, commit, detail }: { root: string; commit: GitCommit; detail: GitCommitDetail }) {
  const addToast = useAppStore(s => s.addToast);
  const [showAll, setShowAll] = useState(false);
  const [showDiff, setShowDiff] = useState(false);
  const body = useMemo(() => messageBody(detail.body, commit.subject), [detail.body, commit.subject]);
  const long = body.length > 360 || body.split('\n').length > 7;
  const files = useMemo<ChangeItem[]>(
    () => detail.files.map(f => ({ path: f.path, oldPath: f.old_path, ...commitChange(f.status) })),
    [detail.files],
  );

  const copyHash = () => {
    navigator.clipboard.writeText(detail.hash)
      .then(() => addToast('Copied the commit ID', 'success'))
      .catch(() => addToast('Couldn’t copy the commit ID', 'error'));
  };

  return (
    <div className="git-detail">
      {body && (
        <>
          <div className={`git-detail-body${long && !showAll ? ' clamped' : ''}`}>{body}</div>
          {long && (
            <button type="button" className="git-link" onClick={() => setShowAll(v => !v)}>
              {showAll ? 'Show less' : 'Show full message'}
            </button>
          )}
        </>
      )}
      <div className="git-detail-meta">
        <span>{detail.author}</span>
        <span aria-hidden="true">·</span>
        <span>{formatDate(detail.time)}</span>
        <button type="button" className="git-hash-btn" onClick={copyHash} title="Copy the full commit ID">
          {detail.short}
        </button>
      </div>
      {files.length > 0 && <ChangeList root={root} items={files} />}
      <button
        type="button"
        className="git-link git-diff-toggle"
        aria-expanded={showDiff}
        onClick={() => setShowDiff(v => !v)}
      >
        {showDiff ? 'Hide line-by-line changes' : 'Show line-by-line changes'}
      </button>
      {showDiff && <PatchView patch={detail.patch} truncated={detail.patch_truncated} />}
    </div>
  );
}

function CommitRow({ root, commit, showAuthor, remotes }: {
  root: string; commit: GitCommit; showAuthor: boolean; remotes: Set<string>;
}) {
  const loadGitDetail = useAppStore(s => s.loadGitDetail);
  const detail = useAppStore(s => s.gitDetail);
  const expanded = detail?.hash === commit.hash;
  const refs = parseRefs(commit.refs, remotes);
  return (
    <div className={`git-commit${expanded ? ' expanded' : ''}`}>
      <button
        type="button"
        className="git-commit-row"
        onClick={() => void loadGitDetail(commit.hash)}
        aria-expanded={expanded}
      >
        <span className="git-commit-subject">{commit.subject}</span>
        <span className="git-commit-meta">
          <span>{timeLabel(commit.time)}</span>
          {showAuthor && <span className="git-commit-author">{commit.author}</span>}
          {refs.map(r => (
            <span key={r.label} className={`git-ref ${r.kind}`} title={`${REF_TITLE[r.kind]}: ${r.label}`}>
              {r.label}
            </span>
          ))}
        </span>
      </button>
      {expanded && detail && <CommitDetail root={root} commit={commit} detail={detail} />}
    </div>
  );
}

function HistoryView({ root }: { root: string }) {
  const commits = useAppStore(s => s.gitCommits);
  const logDone = useAppStore(s => s.gitLogDone);
  const logLoading = useAppStore(s => s.gitLogLoading);
  const branches = useAppStore(s => s.gitBranches);
  const loadGitLog = useAppStore(s => s.loadGitLog);

  // An author column only says something when there's more than one author.
  const showAuthor = useMemo(() => new Set(commits.map(c => c.author)).size > 1, [commits]);
  const remotes = useMemo(
    () => new Set(branches.filter(b => b.is_remote).map(b => b.name)),
    [branches],
  );
  const days = useMemo(() => {
    const out: { label: string; commits: GitCommit[] }[] = [];
    for (const c of commits) {
      const label = dayLabel(c.time);
      const last = out[out.length - 1];
      if (last?.label === label) last.commits.push(c);
      else out.push({ label, commits: [c] });
    }
    return out;
  }, [commits]);

  if (!commits.length && logLoading) return <div className="git-loading">Loading history…</div>;
  if (!commits.length) {
    return <EmptyState icon={<BranchIcon size={28} />} title="No commits yet" text="Commits will show up here once you make one." />;
  }

  return (
    <>
      {days.map((day, i) => (
        <section key={`${day.label}-${i}`} className="git-day" aria-label={day.label}>
          <h3 className="git-day-head">{day.label}</h3>
          {day.commits.map(c => (
            <CommitRow key={c.hash} root={root} commit={c} showAuthor={showAuthor} remotes={remotes} />
          ))}
        </section>
      ))}
      {logLoading && <div className="git-loading">Loading…</div>}
      {!logDone && !logLoading && (
        <button type="button" className="git-more" onClick={() => void loadGitLog()}>
          Show older commits
        </button>
      )}
    </>
  );
}

// ── Panel ──────────────────────────────────────────────────

export function GitPanel() {
  const open = useAppStore(s => s.gitPanelOpen);
  const root = useAppStore(s => s.gitRoot);
  const detached = useAppStore(s => s.gitDetached);
  const ahead = useAppStore(s => s.gitAhead);
  const behind = useAppStore(s => s.gitBehind);
  const fileCount = useAppStore(s => s.gitFiles.length);
  const branches = useAppStore(s => s.gitBranches);
  const tab = useAppStore(s => s.gitPanelTab);
  const toggleGitPanel = useAppStore(s => s.toggleGitPanel);
  const setGitPanelTab = useAppStore(s => s.setGitPanelTab);
  const loadGitLog = useAppStore(s => s.loadGitLog);
  const refreshGit = useAppStore(s => s.refreshGit);
  const loadGitBranches = useAppStore(s => s.loadGitBranches);

  if (!open) return null;

  const repoName = root?.split('/').filter(Boolean).pop() ?? '';
  const head = branches.find(b => b.is_head && !b.is_remote);
  const sync = syncState(detached, ahead, behind, head);
  const TABS: { id: GitPanelTab; label: string; count?: number }[] = [
    { id: 'changes', label: 'Changes', count: fileCount || undefined },
    { id: 'history', label: 'History' },
  ];

  return (
    <aside className="git-panel" aria-label="Git">
      <div className="git-head">
        <div className="git-head-top">
          <span className="git-repo-name" title={root ?? ''}>{repoName || 'Git'}</span>
          {root && (
            <button
              className="nav-btn"
              title="Refresh"
              aria-label="Refresh"
              onClick={() => {
                void refreshGit();
                void loadGitBranches();
                if (tab === 'history') void loadGitLog(true);
              }}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M17.65 6.35A7.96 7.96 0 0012 4C7.58 4 4 7.58 4 12s3.58 8 8 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0112 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>
            </button>
          )}
          <button className="nav-btn" title="Close" aria-label="Close git panel" onClick={() => toggleGitPanel()}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>
          </button>
        </div>

        {root && (
          <>
            <div className="git-head-sub">
              <BranchPicker />
              {sync && (
                <span className={`git-sync ${sync.tone}`} title={sync.title}>{sync.text}</span>
              )}
            </div>
            <div className="git-seg" role="tablist" aria-label="Git view">
              {TABS.map(t => (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={tab === t.id}
                  className={`git-seg-btn${tab === t.id ? ' active' : ''}`}
                  onClick={() => setGitPanelTab(t.id)}
                >
                  {t.label}
                  {t.count !== undefined && <span className="git-count">{t.count}</span>}
                </button>
              ))}
            </div>
          </>
        )}
      </div>

      <div className="git-body" role={root ? 'tabpanel' : undefined}>
        {!root && (
          <EmptyState
            icon={<BranchIcon size={28} />}
            title="Not a Git repository"
            text="Open a folder that's inside a Git repository to see its changes and history."
          />
        )}
        {root && tab === 'changes' && <ChangesView root={root} />}
        {root && tab === 'history' && <HistoryView root={root} />}
      </div>
    </aside>
  );
}
