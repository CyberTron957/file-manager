import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../store';
import { formatSize } from '../utils';

/** Selections larger than this aren't worth a recursive size scan. */
const SIZE_SCAN_LIMIT = 25;
const SIZE_DEBOUNCE_MS = 300;

export function StatusBar() {
  const entries = useAppStore(s => s.entries);
  const selected = useAppStore(s => s.selected);
  const currentPath = useAppStore(s => s.currentPath);
  const loading = useAppStore(s => s.loading);
  const busy = useAppStore(s => s.busy);
  const jobs = useAppStore(s => s.jobs);
  const gitRoot = useAppStore(s => s.gitRoot);
  const gitBranch = useAppStore(s => s.gitBranch);
  const gitDetached = useAppStore(s => s.gitDetached);
  const gitAhead = useAppStore(s => s.gitAhead);
  const gitBehind = useAppStore(s => s.gitBehind);

  const [selSize, setSelSize] = useState<number | null>(null);
  const [sizePending, setSizePending] = useState(false);
  const [space, setSpace] = useState<{ free: number; total: number } | null>(null);
  const seq = useRef(0);

  const totalItems = entries.length;
  const selCount = selected.size;

  const activeJobs = jobs.filter(j =>
    j.phase === 'running' || j.phase === 'scanning' || j.phase === 'paused' || j.phase === 'conflict'
  );
  const leadJob = activeJobs[0];

  // ── Selection size ──────────────────────────────────────
  useEffect(() => {
    const mySeq = ++seq.current;

    if (selCount === 0) {
      setSelSize(null);
      setSizePending(false);
      return;
    }

    const paths = [...selected];
    const chosen = paths
      .map(p => entries.find(e => e.path === p))
      .filter((e): e is NonNullable<typeof e> => Boolean(e));

    // Files carry their size in the listing already — no IPC needed.
    if (!chosen.some(e => e.is_dir)) {
      setSelSize(chosen.reduce((sum, e) => sum + e.size, 0));
      setSizePending(false);
      return;
    }

    // Folders need a recursive scan, so debounce it and skip huge selections.
    if (chosen.length > SIZE_SCAN_LIMIT) {
      setSelSize(null);
      setSizePending(false);
      return;
    }

    setSizePending(true);
    const timer = setTimeout(async () => {
      try {
        const total: number = await invoke('get_total_size', { paths });
        if (seq.current !== mySeq) return; // selection moved on
        setSelSize(total);
      } catch {
        if (seq.current === mySeq) setSelSize(null);
      } finally {
        if (seq.current === mySeq) setSizePending(false);
      }
    }, SIZE_DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [selected, entries, selCount]);

  // ── Volume free space ──────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    setSpace(null);
    if (!currentPath) return;
    invoke<[number, number]>('volume_space', { path: currentPath })
      .then(([free, total]) => { if (!cancelled) setSpace({ free, total }); })
      .catch(() => { if (!cancelled) setSpace(null); });
    return () => { cancelled = true; };
  }, [currentPath]);

  let statusText: string;
  if (loading) {
    statusText = 'Loading…';
  } else if (busy) {
    statusText = 'Working…';
  } else if (selCount > 0) {
    const base = `${selCount} of ${totalItems} item${totalItems !== 1 ? 's' : ''} selected`;
    if (selSize !== null) statusText = `${base} · ${formatSize(selSize, false)}`;
    else if (sizePending) statusText = `${base} · calculating…`;
    else statusText = base;
  } else {
    statusText = `${totalItems} item${totalItems !== 1 ? 's' : ''}`;
  }

  return (
    <div className="status-bar">
      <span className="status-text">{statusText}</span>

      {leadJob && (
        <span className="status-transfer" title={leadJob.label}>
          {leadJob.copy ? 'Copying' : 'Moving'} {leadJob.label}
          {leadJob.totalBytes > 0 &&
            ` · ${Math.round((leadJob.doneBytes / leadJob.totalBytes) * 100)}%`}
          {activeJobs.length > 1 && ` (+${activeJobs.length - 1})`}
        </span>
      )}

      <span className="status-spacer" />
      {gitRoot && (
        <span
          className="status-git"
          title={`${gitRoot}${gitDetached ? ' (detached HEAD)' : ''}`}
        >
          ⎇ {gitDetached ? 'detached' : gitBranch || '—'}
          {gitAhead > 0 && ` ↑${gitAhead}`}
          {gitBehind > 0 && ` ↓${gitBehind}`}
        </span>
      )}
      <span className="status-path">{currentPath}</span>
      {space && (
        <span
          className="status-space"
          title={`${formatSize(space.free, false)} free of ${formatSize(space.total, false)}`}
        >
          {formatSize(space.free, false)} free
        </span>
      )}
    </div>
  );
}
