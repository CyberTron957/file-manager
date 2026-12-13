import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore, usePanes } from '../store';
import { formatSize } from '../utils';
import { usePrefs } from '../prefs';
import { ICON_SIZE_MIN, ICON_SIZE_MAX } from '../store/settings';
import { Breadcrumbs } from './PathBar';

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
  usePrefs(p => p.sizeUnits); // sizes below follow Settings
  const gitRoot = useAppStore(s => s.gitRoot);
  const gitBranch = useAppStore(s => s.gitBranch);
  const gitDetached = useAppStore(s => s.gitDetached);
  const gitAhead = useAppStore(s => s.gitAhead);
  const gitBehind = useAppStore(s => s.gitBehind);
  const viewMode = useAppStore(s => s.viewMode);
  const iconSize = useAppStore(s => s.iconSize);
  const setIconSize = useAppStore(s => s.setIconSize);
  // Compact layout: one footer line — path on the left, counts on the right.
  const split = usePanes(s => s.order.length > 1);
  const compact = useAppStore(s => s.density === 'compact');

  const [selSize, setSelSize] = useState<number | null>(null);
  const [sizePending, setSizePending] = useState(false);
  const [space, setSpace] = useState<{ free: number; total: number } | null>(null);
  const seq = useRef(0);

  const totalItems = entries.length;
  const selCount = selected.size;
  // While the search field filters the list, count what it shows (the same
  // name match FileList uses), not the whole folder.
  const searchQuery = useAppStore(s => s.searchQuery);
  const shownItems = useMemo(() => {
    if (!searchQuery) return totalItems;
    const q = searchQuery.toLowerCase();
    return entries.filter(e => e.name.toLowerCase().includes(q)).length;
  }, [entries, searchQuery, totalItems]);

  const activeJobs = jobs.filter(j =>
    j.phase === 'running' || j.phase === 'verifying' || j.phase === 'finishing' || j.phase === 'scanning' || j.phase === 'paused' || j.phase === 'conflict'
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
    // A server's free space isn't something its protocol reports.
    if (!currentPath || currentPath.startsWith('/@remote/')) return;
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
  } else if (searchQuery) {
    statusText = `${shownItems} of ${totalItems} item${totalItems !== 1 ? 's' : ''} match`;
  } else {
    statusText = `${totalItems} item${totalItems !== 1 ? 's' : ''}`;
  }

  return (
    <div className="status-bar">
      {compact && !split && (
        <nav className="status-crumbs" aria-label="Path">
          <Breadcrumbs />
        </nav>
      )}
      <span className="status-text">{statusText}</span>

      {leadJob && (
        <span className="status-transfer" title={leadJob.label}>
          {leadJob.phase === 'verifying' ? 'Verifying' : leadJob.phase === 'finishing' ? 'Finishing' : leadJob.copy ? 'Copying' : 'Moving'} {leadJob.label}
          {leadJob.phase === 'running' && leadJob.totalBytes > 0 &&
            ` · ${Math.min(99, Math.round((leadJob.doneBytes / leadJob.totalBytes) * 100))}%`}
          {activeJobs.length > 1 && ` (+${activeJobs.length - 1})`}
        </span>
      )}

      {(!compact || split) && <span className="status-spacer" />}
      {viewMode === 'icons' && (
        <span className="status-icon-size" title="Icon size">
          <svg width="9" height="9" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
            <rect x="1" y="1" width="6" height="6" rx="1" />
            <rect x="9" y="1" width="6" height="6" rx="1" />
            <rect x="1" y="9" width="6" height="6" rx="1" />
            <rect x="9" y="9" width="6" height="6" rx="1" />
          </svg>
          <input
            type="range"
            min={ICON_SIZE_MIN}
            max={ICON_SIZE_MAX}
            step={8}
            value={iconSize}
            onChange={e => setIconSize(Number(e.target.value))}
            aria-label="Icon size"
          />
          <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
            <rect x="1" y="1" width="6" height="6" rx="1" />
            <rect x="9" y="1" width="6" height="6" rx="1" />
            <rect x="1" y="9" width="6" height="6" rx="1" />
            <rect x="9" y="9" width="6" height="6" rx="1" />
          </svg>
        </span>
      )}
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
      {space && (
        <span
          className="status-space"
          title={`${formatSize(space.free, false)} free of ${formatSize(space.total, false)}`}
        >
          {`${formatSize(space.free, false)} free`}
        </span>
      )}
    </div>
  );
}
