import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { ConflictAction, ConflictInfo, TransferJob } from '../../types';
import type { SliceCreator } from '../types';

/**
 * Transfer jobs are event-driven: `start_transfer` returns a job id, then
 * `transfer-progress` / `transfer-conflict` / `transfer-finished` carry the
 * state. Listeners are installed once (initTransfers from App) and write
 * straight into this slice.
 */

interface ProgressPayload {
  jobId: string;
  phase: TransferJob['phase'];
  label: string;
  copy: boolean;
  destDir: string;
  totalItems: number;
  totalBytes: number;
  doneItems: number;
  doneBytes: number;
  current: string;
  bytesPerSec: number;
  movedCount: number;
  failedCount: number;
}

interface FinishedPayload {
  jobId: string;
  outcome: 'done' | 'cancelled' | 'failed';
  copy: boolean;
  destDir: string;
  moved: string[];
  failed: { path: string; error: string }[];
}

let listenersStarted = false;

/** Told when a transfer lands files in a folder, so other panes showing it can follow. */
let transferLanded: ((destDir: string, moved: string[], ownerPane: number) => void | Promise<void>) | null = null;
export function setTransferLandedHook(fn: typeof transferLanded): void {
  transferLanded = fn;
}

/**
 * Fire-and-forget invoke: swallows rejections AND synchronous throws, which
 * happen when the Tauri bridge is absent (tests, plain-browser dev).
 */
function fire(cmd: string, args?: Record<string, unknown>) {
  try {
    void invoke(cmd, args).catch(() => {});
  } catch {
    // No bridge — the command simply never runs.
  }
}

export interface TransfersSlice {
  /** Insertion-ordered active/finished jobs. */
  jobs: TransferJob[];
  /** Conflict dialogs waiting for an answer, oldest first. */
  conflicts: ConflictInfo[];
  /** Undo stack mirror — refreshed after every mutating op. */
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;

  transfer: (sources: string[], destDir: string, copy: boolean) => Promise<void>;
  pauseJob: (jobId: string) => void;
  resumeJob: (jobId: string) => void;
  cancelJob: (jobId: string) => void;
  resolveConflict: (jobId: string, action: ConflictAction, applyAll: boolean) => void;
  dismissJob: (jobId: string) => void;
  initTransfers: () => void;
  refreshJournal: () => Promise<void>;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
}

export const createTransfersSlice: SliceCreator<TransfersSlice> = (set, get) => ({
  jobs: [],
  conflicts: [],
  canUndo: false,
  canRedo: false,
  undoLabel: null,
  redoLabel: null,

  transfer: async (sources, destDir, copy) => {
    // Moving an item into the folder it already lives in is a no-op — a
    // drag that ends where it started, or a cut pasted straight back. Drop
    // those before they become a job (and a "Moved 0 items" toast).
    // Copies stay: Finder duplicates an Option-drag into the same folder.
    if (!copy) {
      const dest = destDir.replace(/\/+$/, '') || '/';
      sources = sources.filter(p => {
        const parent = p.slice(0, p.lastIndexOf('/')) || '/';
        return parent !== dest;
      });
    }
    if (!sources.length) return;
    try {
      await invoke('start_transfer', { sources, destDir, copy });
      // Job state arrives via transfer-progress; no store writes needed here.
    } catch (e) {
      get().addToast(`${copy ? 'Copy' : 'Move'} failed: ${String(e)}`, 'error');
    }
  },

  pauseJob: jobId => fire('pause_transfer', { jobId }),

  resumeJob: jobId => fire('resume_transfer', { jobId }),

  cancelJob: jobId => {
    // The job's pending conflict dialog goes with it — the backend stops
    // waiting for an answer once the job is cancelled.
    set(s => ({ conflicts: s.conflicts.filter(c => c.jobId !== jobId) }));
    fire('cancel_transfer', { jobId });
  },

  resolveConflict: (jobId, action, applyAll) => {
    set(s => ({ conflicts: s.conflicts.filter(c => c.jobId !== jobId) }));
    fire('resolve_transfer_conflict', { jobId, action, applyAll });
  },

  dismissJob: jobId => set(s => ({ jobs: s.jobs.filter(j => j.id !== jobId) })),

  initTransfers: () => {
    if (listenersStarted) return;
    listenersStarted = true;

    void listen<ProgressPayload>('transfer-progress', ev => {
      const p = ev.payload;
      set(s => {
        const existing = s.jobs.find(j => j.id === p.jobId);
        const job: TransferJob = existing
          ? {
              ...existing,
              phase: p.phase,
              totalItems: p.totalItems,
              totalBytes: p.totalBytes,
              doneItems: p.doneItems,
              doneBytes: p.doneBytes,
              current: p.current,
              bytesPerSec: p.bytesPerSec,
              movedCount: p.movedCount,
              failedCount: p.failedCount,
            }
          : {
              id: p.jobId,
              label: p.label,
              copy: p.copy,
              destDir: p.destDir,
              phase: p.phase,
              totalItems: p.totalItems,
              totalBytes: p.totalBytes,
              doneItems: p.doneItems,
              doneBytes: p.doneBytes,
              current: p.current,
              bytesPerSec: p.bytesPerSec,
              movedCount: p.movedCount,
              failedCount: p.failedCount,
              startedAt: Date.now(),
            };
        const jobs = existing
          ? s.jobs.map(j => (j.id === job.id ? job : j))
          : [...s.jobs, job];
        return { jobs };
      });
    });

    void listen<ConflictInfo>('transfer-conflict', ev => {
      set(s => ({ conflicts: [...s.conflicts, ev.payload] }));
    });

    void listen<FinishedPayload>('transfer-finished', ev => {
      const p = ev.payload;
      // A finished job can't be waiting on a conflict answer any more.
      set(s => ({ conflicts: s.conflicts.filter(c => c.jobId !== p.jobId) }));
      void (async () => {
        // Landed paths land in the listing only if we're looking at them —
        // and the entries must be refreshed before checking which arrived.
        if (p.moved.length) {
          // Dropped into a subfolder of this listing: its total changed.
          get().dropFolderSizesUnder(p.moved);
          await get().refresh();
          const s = get();
          if (p.destDir === s.currentPath) {
            const live = new Set(p.moved);
            const landed = s.entries
              .map(e => e.path)
              .filter(path => live.has(path));
            if (landed.length) {
              set({ selected: new Set(landed), cursorPath: landed[0], anchorPath: landed[0] });
            }
          }
          void transferLanded?.(p.destDir, p.moved, get().paneId ?? 0);
        }

        const s = get();
        if (p.outcome === 'done') {
          const n = p.moved.length;
          // Nothing moved and nothing failed (every conflict skipped): there's
          // no news to report.
          if (n === 0 && !p.failed.length) { void s.refreshJournal(); return; }
          s.addToast(
            `${p.copy ? 'Copied' : 'Moved'} ${n} item${n === 1 ? '' : 's'}` +
              (p.failed.length ? ` · ${p.failed.length} failed` : ''),
            p.failed.length ? 'info' : 'success',
          );
        } else if (p.outcome === 'failed') {
          s.addToast(`Transfer failed: ${p.failed[0]?.error ?? 'unknown error'}`, 'error');
        }
        for (const f of p.failed.slice(0, 3)) {
          s.addToast(f.error, 'error');
        }

        void s.refreshJournal();
      })();
    });

    void get().refreshJournal();
  },

  refreshJournal: async () => {
    try {
      const st: {
        canUndo: boolean;
        undoLabel: string | null;
        canRedo: boolean;
        redoLabel: string | null;
      } = await invoke('journal_state');
      set({
        canUndo: st.canUndo,
        canRedo: st.canRedo,
        undoLabel: st.undoLabel,
        redoLabel: st.redoLabel,
      });
    } catch {
      // Journal unavailable (tests, plain browser).
    }
  },

  undo: async () => {
    const s = get();
    try {
      const label: string = await invoke('undo_op');
      s.addToast(label, 'info');
      // It may have put things back deep inside a subfolder: measure folders again.
      await s.refresh({ force: true });
    } catch (e) {
      s.addToast(`Undo failed: ${String(e)}`, 'error');
    }
    await s.refreshJournal();
  },

  redo: async () => {
    const s = get();
    try {
      const label: string = await invoke('redo_op');
      s.addToast(label, 'info');
      // It may have put things back deep inside a subfolder: measure folders again.
      await s.refresh({ force: true });
    } catch (e) {
      s.addToast(`Redo failed: ${String(e)}`, 'error');
    }
    await s.refreshJournal();
  },
});
