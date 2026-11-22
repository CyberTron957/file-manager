import { useEffect, useRef, useState } from 'react';
import { useAppStore } from '../store';
import { formatSize } from '../utils';
import type { TransferJob } from '../types';

/** How long a cleanly finished job lingers before leaving the panel. */
export const AUTO_DISMISS_MS = 4000;

/** Only clean successes go away on their own; problems wait for the user. */
function autoDismissable(job: TransferJob): boolean {
  return job.phase === 'done' && job.failedCount === 0;
}

/** "Copying" while it runs, "Copied" once done, plain "Copy" if it stopped. */
function verbFor(job: TransferJob, active: boolean): string {
  if (active) return job.copy ? 'Copying' : 'Moving';
  if (job.phase === 'done') return job.copy ? 'Copied' : 'Moved';
  return job.copy ? 'Copy' : 'Move';
}

function phaseText(job: TransferJob): string {
  switch (job.phase) {
    case 'scanning': return 'Preparing…';
    case 'paused':   return 'Paused';
    case 'conflict': return 'Waiting for answer…';
    case 'done':     return `Done · ${job.movedCount} item${job.movedCount === 1 ? '' : 's'}` +
      (job.failedCount ? ` · ${job.failedCount} failed` : '');
    case 'cancelled': return 'Cancelled';
    case 'failed':   return `Failed — ${job.failedCount} error${job.failedCount === 1 ? '' : 's'}`;
    default:         return '';
  }
}

function JobRow({ job }: { job: TransferJob }) {
  const { pauseJob, resumeJob, cancelJob, dismissJob } = useAppStore.getState();
  const running = job.phase === 'running' || job.phase === 'scanning';
  const paused = job.phase === 'paused';
  const active = running || paused || job.phase === 'conflict';
  const pct = job.totalBytes > 0
    ? Math.min(100, (job.doneBytes / job.totalBytes) * 100)
    : job.totalItems > 0
      ? Math.min(100, (job.doneItems / job.totalItems) * 100)
      : 0;

  return (
    <div className={`transfer-row phase-${job.phase}`}>
      <div className="transfer-info">
        <div className="transfer-title">
          <span className="transfer-verb">{verbFor(job, active)}</span>
          <span className="transfer-label" title={job.label}>{job.label}</span>
        </div>
        <div className="transfer-sub">
          {active && job.totalItems > 0 && (
            <>{job.doneItems}/{job.totalItems} items · {formatSize(job.doneBytes, false)}/{formatSize(job.totalBytes, false)}</>
          )}
          {active && job.bytesPerSec > 0 && <> · {formatSize(job.bytesPerSec, false)}/s</>}
          {!active && phaseText(job)}
          {job.failedCount > 0 && active && <> · {job.failedCount} failed</>}
        </div>
        {job.phase === 'scanning' ? (
          <div className="transfer-bar"><div className="transfer-bar-fill indeterminate" /></div>
        ) : (
          <div className="transfer-bar">
            <div className="transfer-bar-fill" style={{ width: `${pct}%` }} />
          </div>
        )}
      </div>
      <div className="transfer-actions">
        {running && (
          <button className="transfer-btn" title="Pause" onClick={() => pauseJob(job.id)}>
            <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>
          </button>
        )}
        {paused && (
          <button className="transfer-btn" title="Resume" onClick={() => resumeJob(job.id)}>
            <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
          </button>
        )}
        {active && (
          <button className="transfer-btn" title="Cancel" onClick={() => cancelJob(job.id)}>
            <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>
          </button>
        )}
        {!active && (
          <button className="transfer-btn" title="Dismiss" onClick={() => dismissJob(job.id)}>
            <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * The Explorer-style transfer queue: a floating panel at the bottom-right
 * listing every job with progress, pause/resume/cancel, and dismiss. Hidden
 * entirely when there is nothing to report.
 */
export function TransferPanel() {
  const jobs = useAppStore(s => s.jobs);
  const dismissJob = useAppStore(s => s.dismissJob);
  const [collapsed, setCollapsed] = useState(false);
  const [hovered, setHovered] = useState(false);

  // One timer per finished job, started once (progress events from other
  // jobs must not keep pushing it back). Hovering the panel holds them all;
  // leaving restarts the countdown.
  const timers = useRef(new Map<string, number>());
  useEffect(() => {
    const m = timers.current;
    const due = new Set(jobs.filter(autoDismissable).map(j => j.id));
    for (const [id, t] of m) {
      if (hovered || !due.has(id)) { clearTimeout(t); m.delete(id); }
    }
    if (hovered) return;
    for (const id of due) {
      if (m.has(id)) continue;
      m.set(id, window.setTimeout(() => { m.delete(id); dismissJob(id); }, AUTO_DISMISS_MS));
    }
  }, [jobs, hovered, dismissJob]);
  useEffect(() => {
    const m = timers.current;
    return () => { for (const t of m.values()) clearTimeout(t); m.clear(); };
  }, []);

  if (!jobs.length) return null;

  const active = jobs.filter(j =>
    j.phase === 'running' || j.phase === 'scanning' || j.phase === 'paused' || j.phase === 'conflict'
  );

  return (
    <div
      className="transfer-panel"
      role="region"
      aria-label="Transfers"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        type="button"
        className="transfer-panel-head"
        onClick={() => setCollapsed(c => !c)}
        aria-expanded={!collapsed}
      >
        <span className="transfer-panel-title">
          {active.length
            ? `${active.length} transfer${active.length === 1 ? '' : 's'} in progress`
            : 'Transfers'}
        </span>
        <span className="transfer-panel-chev" aria-hidden="true">{collapsed ? '▴' : '▾'}</span>
      </button>
      {!collapsed && (
        <div className="transfer-panel-body">
          {jobs.map(j => <JobRow key={j.id} job={j} />)}
        </div>
      )}
    </div>
  );
}
