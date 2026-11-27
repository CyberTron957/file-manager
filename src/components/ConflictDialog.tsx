import { useState } from 'react';
import { useAppStore } from '../store';
import { formatSize, formatDate } from '../utils';
import { readablePath } from '../remote';

function basename(p: string) {
  return p.split('/').filter(Boolean).pop() ?? p;
}
function dirname(p: string) {
  const i = p.lastIndexOf('/');
  const dir = i <= 0 ? '/' : p.slice(0, i);
  // A server folder reads as "Server › folder", not its internal path.
  return readablePath(dir, useAppStore.getState().remotes);
}

/**
 * Explorer-style name-collision dialog. The transfer thread is blocked on a
 * channel while this is open; answering (or cancelling) releases it.
 * `conflicts` is a queue — the oldest pending one is shown.
 */
export function ConflictDialog() {
  const conflict = useAppStore(s => s.conflicts[0]);
  const resolveConflict = useAppStore(s => s.resolveConflict);
  const cancelJob = useAppStore(s => s.cancelJob);
  const [applyAll, setApplyAll] = useState(false);

  if (!conflict) return null;

  const name = basename(conflict.dst);
  const answer = (action: 'replace' | 'skip' | 'keepBoth') => {
    resolveConflict(conflict.jobId, action, applyAll);
    setApplyAll(false);
  };

  return (
    <div className="modal-backdrop">
      <div className="modal conflict-modal" onClick={e => e.stopPropagation()} role="alertdialog" aria-modal="true">
        <div className="modal-title">
          {conflict.bothDirs ? 'Merge folder?' : 'Replace or keep both?'}
        </div>
        <div className="modal-text">
          {conflict.bothDirs
            ? <>A folder named <b>“{name}”</b> already exists in <span className="conflict-dir">{dirname(conflict.dst)}</span>. Merging combines their contents; conflicts inside are asked individually.</>
            : <>An item named <b>“{name}”</b> already exists in <span className="conflict-dir">{dirname(conflict.dst)}</span>.</>}
        </div>

        <div className="conflict-compare">
          <div className="conflict-side">
            <div className="conflict-side-title">Source</div>
            <div className="conflict-side-name" title={conflict.src}>{basename(conflict.src)}</div>
            <div className="conflict-side-meta">
              {formatSize(conflict.srcSize, conflict.bothDirs)}
              {conflict.srcModified > 0 && <> · {formatDate(conflict.srcModified)}</>}
            </div>
          </div>
          <div className="conflict-side">
            <div className="conflict-side-title">Destination</div>
            <div className="conflict-side-name" title={conflict.dst}>{name}</div>
            <div className="conflict-side-meta">
              {formatSize(conflict.dstSize, conflict.bothDirs)}
              {conflict.dstModified > 0 && <> · {formatDate(conflict.dstModified)}</>}
            </div>
          </div>
        </div>

        <label className="conflict-apply-all">
          <input
            type="checkbox"
            checked={applyAll}
            onChange={e => setApplyAll(e.target.checked)}
          />
          Do this for all remaining conflicts
        </label>

        <div className="modal-actions conflict-actions">
          <button className="btn btn-ghost" onClick={() => cancelJob(conflict.jobId)}>
            Cancel transfer
          </button>
          <span className="conflict-spacer" />
          <button className="btn btn-ghost" onClick={() => answer('keepBoth')}>Keep Both</button>
          <button className="btn btn-ghost" onClick={() => answer('skip')}>Skip</button>
          <button className="btn btn-primary" onClick={() => answer('replace')}>
            {conflict.bothDirs ? 'Merge' : 'Replace'}
          </button>
        </div>
      </div>
    </div>
  );
}
