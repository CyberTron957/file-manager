import { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { FileEntry } from '../types';
import { isRemote, REMOTE_PREVIEW_MAX } from '../remote';
import { formatSize } from '../utils';

/** Arrowing through a server folder shouldn't download every file passed over. */
const FETCH_DELAY_MS = 150;

export interface RemoteCopy {
  /** The entry with `path` pointing at the local copy, once fetched. */
  entry: FileEntry | null;
  pending: boolean;
  error: string | null;
}

/**
 * Previews read files from this Mac's disk; a server file is fetched into
 * the cache first (only up to REMOTE_PREVIEW_MAX), and the preview is given
 * the same entry pointing at that copy. Local files and folders pass
 * through untouched (`entry: null`).
 */
export function useRemoteCopy(entry: FileEntry | null): RemoteCopy {
  const remote = !!entry && !entry.is_dir && isRemote(entry.path);
  const key = remote ? `${entry.path}\n${entry.size}\n${entry.modified}` : null;
  const [st, setSt] = useState<{ key: string | null; local: string | null; error: string | null }>({ key: null, local: null, error: null });

  useEffect(() => {
    if (!key || !entry) return;
    let cancelled = false;
    if (entry.size > REMOTE_PREVIEW_MAX) {
      setSt({ key, local: null, error: `It's ${formatSize(entry.size, false)}, too big to preview from the server. Open it to download it.` });
      return;
    }
    setSt({ key, local: null, error: null });
    const t = setTimeout(() => {
      invoke<string>('remote_fetch', { path: entry.path, maxBytes: REMOTE_PREVIEW_MAX })
        .then(local => { if (!cancelled) setSt({ key, local, error: null }); })
        .catch(e => { if (!cancelled) setSt({ key, local: null, error: String(e) }); });
    }, FETCH_DELAY_MS);
    return () => { cancelled = true; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const local = st.key === key ? st.local : null;
  const copy = useMemo(() => (entry && local ? { ...entry, path: local } : null), [entry, local]);
  if (!remote) return { entry: null, pending: false, error: null };
  if (st.key !== key) return { entry: null, pending: true, error: null };
  if (st.error) return { entry: null, pending: false, error: st.error };
  return copy ? { entry: copy, pending: false, error: null } : { entry: null, pending: true, error: null };
}
