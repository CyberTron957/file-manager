import { useEffect, useRef, useState } from 'react';
import { useAppStore } from '../store';
import { formatSize } from '../utils';
import type { TransferJob } from '../types';

/** How long a finished job the panel showed lingers, so its bar is seen to complete. */
export const AUTO_DISMISS_MS = 1200;
/**
 * A job joins the panel only once it has run this long. Quick copies are
 * over before then; the status bar and the "Copied" toast report them.
 */
export const SHOW_AFTER_MS = 700;
/** In a window this small the panel starts as one line. */
const SMALL = '(max-width: 760px), (max-height: 540px)';

const isChecking = (j: TransferJob) => j.phase === 'verifying' || j.phase === 'finishing';

const isActive = (j: TransferJob) =>
  isChecking(j) ||
  j.phase === 'running' || j.phase === 'scanning' || j.phase === 'paused' || j.phase === 'conflict';

/** Problems show at once and wait for the user. */
const needsAttention = (j: TransferJob) =>
  j.phase === 'conflict' || j.phase === 'failed' || j.phase === 'cancelled' || (j.phase === 'done' && j.failedCount > 0);

/** Only clean successes go away on their own. */
function autoDismissable(job: TransferJob): boolean {
  return job.phase === 'done' && job.failedCount === 0;
}

function smallWindow(): boolean {
  try { return window.matchMedia?.(SMALL).matches ?? false; } catch { return false; }
}

/** "Copying" while it runs, "Copied" once done, plain "Copy" if it stopped. */
function verbFor(job: TransferJob, active: boolean): string {
  if (job.phase === 'verifying') return 'Verifying';
  if (job.phase === 'finishing') return 'Finishing';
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
  const running = isChecking(job) || job.phase === 'running' || job.phase === 'scanning';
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
          {active && !isChecking(job) && job.totalItems > 0 && (
            <>{job.doneItems}/{job.totalItems} items · {formatSize(job.doneBytes, false)}/{formatSize(job.totalBytes, false)}</>
          )}
          {isChecking(job) && 'Keep both drives connected until done.'}
          {active && !isChecking(job) && job.bytesPerSec > 0 && <> · {formatSize(job.bytesPerSec, false)}/s</>}
          {!active && phaseText(job)}
          {job.failedCount > 0 && active && <> · {job.failedCount} failed</>}
        </div>
        {job.phase === 'scanning' || isChecking(job) ? (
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
 * The transfer queue: a small floating panel at the bottom-right listing
 * jobs that take a while, with progress, pause/resume/cancel, and dismiss.
 * Hidden entirely when there is nothing worth reporting.
 */
export function TransferPanel() {
  const jobs = useAppStore(s => s.jobs);
  const dismissJob = useAppStore(s => s.dismissJob);
  // null: follow the window's size; a click on the header decides from then on.
  const [collapsedPick, setCollapsed] = useState<boolean | null>(null);
  const [small, setSmall] = useState(smallWindow);
  const [hovered, setHovered] = useState(false);
  const [, tick] = useState(0);

  useEffect(() => {
    let mq: MediaQueryList | undefined;
    try { mq = window.matchMedia?.(SMALL); } catch { /* no media queries */ }
    if (!mq) return;
    const on = () => setSmall(mq.matches);
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, []);

  // Jobs the panel has shown stay in it until they are dismissed.
  const shown = useRef(new Set<string>());
  const now = Date.now();
  for (const j of jobs) {
    if (!shown.current.has(j.id) && (needsAttention(j) || (isActive(j) && now - j.startedAt >= SHOW_AFTER_MS))) {
      shown.current.add(j.id);
    }
  }
  const visible = jobs.filter(j => shown.current.has(j.id));

  // Look again when the next running job is due to appear.
  const waiting = jobs.filter(j => isActive(j) && !shown.current.has(j.id));
  const nextDue = waiting.length ? Math.min(...waiting.map(j => j.startedAt + SHOW_AFTER_MS)) : 0;
  useEffect(() => {
    if (!nextDue) return;
    const t = window.setTimeout(() => tick(n => n + 1), Math.max(0, nextDue - Date.now()) + 10);
    return () => clearTimeout(t);
  }, [nextDue]);

  // Quick jobs that finished cleanly before showing are done with: the toast
  // reported them. Forget ids that have left the store.
  useEffect(() => {
    for (const j of jobs) if (autoDismissable(j) && !shown.current.has(j.id)) dismissJob(j.id);
    const ids = new Set(jobs.map(j => j.id));
    for (const id of shown.current) if (!ids.has(id)) shown.current.delete(id);
  }, [jobs, dismissJob]);

  // One timer per finished job, started once (progress events from other
  // jobs must not keep pushing it back). Hovering the panel holds them all;
  // leaving restarts the countdown.
  const timers = useRef(new Map<string, number>());
  useEffect(() => {
    const m = timers.current;
    const due = new Set(jobs.filter(j => autoDismissable(j) && shown.current.has(j.id)).map(j => j.id));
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

  if (!visible.length) return null;

  const active = visible.filter(isActive);
  const failed = visible.filter(j => j.failedCount > 0 || j.phase === 'failed').length;
  const total = active.reduce((n, j) => n + j.totalBytes, 0);
  const pct = total > 0 && !active.some(isChecking) ? Math.min(99, Math.round((active.reduce((n, j) => n + j.doneBytes, 0) / total) * 100)) : null;
  const collapsed = collapsedPick ?? small;

  return (
    <div
      className={`transfer-panel${collapsed ? ' collapsed' : ''}`}
      role="region"
      aria-label="Transfers"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        type="button"
        className="transfer-panel-head"
        onClick={() => setCollapsed(!collapsed)}
        aria-expanded={!collapsed}
        title={collapsed ? 'Show transfers' : 'Hide transfers'}
      >
        <span className="transfer-panel-title">
          <span className="transfer-panel-what">
            {active.length === 1 ? `${verbFor(active[0], true)} ${active[0].label}`
              : active.length ? `${active.length} transfers` : 'Transfers'}
          </span>
          {/* Non-breaking: a flex item drops a leading plain space. */}
          {active.length > 0 && <span className="transfer-panel-pct">{pct !== null ? `\u00a0· ${pct}%` : '…'}</span>}
          {failed > 0 && <span className="transfer-panel-failed">{`\u00a0· ${failed} failed`}</span>}
        </span>
        <span className="transfer-panel-chev" aria-hidden="true">{collapsed ? '▴' : '▾'}</span>
      </button>
      {collapsed ? (
        active.length > 0 && (
          <div className="transfer-bar transfer-head-bar">
            <div className={`transfer-bar-fill${pct === null ? ' indeterminate' : ''}`} style={pct === null ? undefined : { width: `${pct}%` }} />
          </div>
        )
      ) : (
        <div className="transfer-panel-body">
          {visible.map(j => <JobRow key={j.id} job={j} />)}
        </div>
      )}
    </div>
  );
}
