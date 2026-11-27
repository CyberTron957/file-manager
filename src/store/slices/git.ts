import { invoke } from '@tauri-apps/api/core';
import type { GitBranch, GitCommit, GitCommitDetail, GitStatusFile, GitStatusInfo } from '../../types';
import type { SliceCreator } from '../types';
import { archiveSplit } from '../../utils';
import { isRemote } from '../../remote';

/** History pagination size — a page per "Load more" click. */
const LOG_PAGE = 100;
/** Caps the ancestor set so a pathological status output can't hang a render. */
const MAX_DIRTY_DIRS = 4000;


const cleared = {
  gitRoot: null as string | null,
  gitBranch: '',
  gitDetached: false,
  gitAhead: 0,
  gitBehind: 0,
  gitFiles: [] as GitStatusFile[],
  gitStatus: {} as Record<string, string>,
  gitDirtyDirs: new Set<string>(),
};

/** Every ancestor directory of each changed path, up to the repo root —
 *  used to dot-mark folders that contain changes beneath them. */
function computeDirtyDirs(files: GitStatusFile[], root: string): Set<string> {
  const dirs = new Set<string>();
  for (const f of files) {
    let p = f.path;
    for (;;) {
      const i = p.lastIndexOf('/');
      const parent = i <= 0 ? '/' : p.slice(0, i);
      if (parent === p || parent.length < root.length) break;
      if (dirs.has(parent)) break; // ancestors already walked
      dirs.add(parent);
      if (dirs.size >= MAX_DIRTY_DIRS) return dirs;
      p = parent;
    }
  }
  dirs.delete(root);
  return dirs;
}

export type GitPanelTab = 'changes' | 'history';

export interface GitSlice {
  gitRoot: string | null;
  gitBranch: string;
  gitDetached: boolean;
  gitAhead: number;
  gitBehind: number;
  /** Changed paths, newest fetch order — backs the panel's Changes tab. */
  gitFiles: GitStatusFile[];
  /** path → porcelain XY code, for per-row badges. */
  gitStatus: Record<string, string>;
  /** Directories containing at least one changed path. */
  gitDirtyDirs: Set<string>;

  gitPanelOpen: boolean;
  gitPanelTab: GitPanelTab;
  gitCommits: GitCommit[];
  gitLogDone: boolean;
  gitLogLoading: boolean;
  gitDetail: GitCommitDetail | null;
  gitBranches: GitBranch[];
  gitBranchesLoading: boolean;

  /** Called by fs.navigate/refresh; resolves the repo and loads status. */
  syncGitFor: (path: string) => Promise<void>;
  refreshGit: () => Promise<void>;
  toggleGitPanel: (tab?: GitPanelTab) => void;
  setGitPanelTab: (tab: GitPanelTab) => void;
  loadGitLog: (reset?: boolean) => Promise<void>;
  loadGitDetail: (hash: string) => Promise<void>;
  closeGitDetail: () => void;
  loadGitBranches: () => Promise<void>;
  checkoutBranch: (name: string) => Promise<void>;
  /** Navigate to a path's parent folder and select it there. */
  revealGitPath: (path: string) => void;
}

export const createGitSlice: SliceCreator<GitSlice> = (set, get) => {
  /**
   * Bumped on every sync (per pane); a stale `git_status` response (the user
   * already navigated elsewhere) is discarded instead of mislabeling rows.
   */
  let gitSeq = 0;
  return {
  ...cleared,
  gitPanelOpen: false,
  gitPanelTab: 'changes',
  gitCommits: [],
  gitLogDone: false,
  gitLogLoading: false,
  gitDetail: null,
  gitBranches: [],
  gitBranchesLoading: false,

  syncGitFor: async (path) => {
    // Archive and server paths can't belong to a work tree.
    if (!path || archiveSplit(path) || isRemote(path)) {
      set(cleared);
      return;
    }
    const seq = ++gitSeq;
    try {
      const info: GitStatusInfo | null = await invoke('git_status', { path });
      if (seq !== gitSeq) return;
      if (!info) {
        set(cleared);
        return;
      }
      const status: Record<string, string> = {};
      for (const f of info.files) status[f.path] = f.xy;
      const repoChanged = info.root !== get().gitRoot;
      set({
        gitRoot: info.root,
        gitBranch: info.branch,
        gitDetached: info.detached,
        gitAhead: info.ahead,
        gitBehind: info.behind,
        gitFiles: info.files,
        gitStatus: status,
        gitDirtyDirs: computeDirtyDirs(info.files, info.root),
      });
      // Another repository: the history and branches on screen belong to the
      // old one, so drop them and reload what the open panel shows.
      if (repoChanged) {
        set({ gitCommits: [], gitLogDone: false, gitDetail: null, gitBranches: [] });
        if (get().gitPanelOpen) {
          void get().loadGitBranches();
          if (get().gitPanelTab === 'history') void get().loadGitLog(true);
        }
      }
    } catch {
      // git missing or a mid-navigation race — degrade to no badges.
      if (seq === gitSeq) set(cleared);
    }
  },

  refreshGit: async () => {
    const path = get().currentPath;
    if (path) await get().syncGitFor(path);
  },

  toggleGitPanel: (tab) => {
    const s = get();
    const opening = !s.gitPanelOpen;
    set({ gitPanelOpen: opening, gitPanelTab: tab ?? s.gitPanelTab });
    if (opening) {
      // The header needs the branch list for "Up to date" / "Not pushed yet".
      void get().loadGitBranches();
      if (get().gitPanelTab === 'history' && !s.gitCommits.length) void get().loadGitLog(true);
    }
  },

  setGitPanelTab: (tab) => {
    set({ gitPanelTab: tab });
    if (tab === 'history' && !get().gitCommits.length) void get().loadGitLog(true);
  },

  loadGitLog: async (reset = false) => {
    const s = get();
    if (!s.gitRoot || s.gitLogLoading) return;
    const skip = reset ? 0 : s.gitCommits.length;
    if (reset) set({ gitCommits: [], gitLogDone: false, gitDetail: null });
    set({ gitLogLoading: true });
    try {
      const commits: GitCommit[] = await invoke('git_log', {
        path: s.gitRoot,
        limit: LOG_PAGE,
        skip,
      });
      set(prev => ({
        gitCommits: reset ? commits : [...prev.gitCommits, ...commits],
        gitLogDone: commits.length < LOG_PAGE,
        gitLogLoading: false,
      }));
    } catch (e) {
      set({ gitLogLoading: false });
      get().addToast(`git log failed: ${String(e)}`, 'error');
    }
  },

  loadGitDetail: async (hash) => {
    const s = get();
    if (!s.gitRoot) return;
    if (s.gitDetail?.hash === hash) {
      set({ gitDetail: null }); // click again collapses
      return;
    }
    try {
      const detail: GitCommitDetail = await invoke('git_commit_detail', {
        path: s.gitRoot,
        hash,
      });
      if (get().gitRoot !== s.gitRoot) return;
      set({ gitDetail: detail });
    } catch (e) {
      get().addToast(`Commit detail failed: ${String(e)}`, 'error');
    }
  },

  closeGitDetail: () => set({ gitDetail: null }),

  loadGitBranches: async () => {
    const s = get();
    if (!s.gitRoot) return;
    set({ gitBranchesLoading: true });
    try {
      const branches: GitBranch[] = await invoke('git_branches', { path: s.gitRoot });
      if (get().gitRoot !== s.gitRoot) return set({ gitBranchesLoading: false });
      set({ gitBranches: branches, gitBranchesLoading: false });
    } catch (e) {
      set({ gitBranchesLoading: false });
      get().addToast(`Branch list failed: ${String(e)}`, 'error');
    }
  },

  checkoutBranch: async (name) => {
    const s = get();
    if (!s.gitRoot) return;
    try {
      await invoke('git_checkout', { path: s.gitRoot, branch: name });
      s.addToast(`Switched to ${name}`, 'success');
      await Promise.all([get().refreshGit(), get().loadGitBranches(), get().refresh()]);
      set({ gitCommits: [], gitLogDone: false });
      if (get().gitPanelTab === 'history') void get().loadGitLog(true);
    } catch (e) {
      s.addToast(`Checkout failed: ${String(e)}`, 'error');
    }
  },

  revealGitPath: (path) => {
    const parent = path.slice(0, path.lastIndexOf('/')) || '/';
    void (async () => {
      await get().navigate(parent);
      set({ selected: new Set([path]), cursorPath: path, anchorPath: path });
    })();
  },
  };
};
