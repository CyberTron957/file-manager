import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { archiveSplit } from '../utils';
import type { TextPreview } from '../types';

/**
 * Skips the request while the user is still arrowing through the file list.
 * Quick Look-style panels feel best when they settle a beat after motion
 * stops, rather than firing (and mostly discarding) a read per row.
 */
const PREVIEW_DEBOUNCE_MS = 120;

export type PreviewStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface UseTextPreviewResult {
  status: PreviewStatus;
  data: TextPreview | null;
  error: string | null;
}

/**
 * Fetches `read_text_preview` for `path`, debounced and sequence-guarded so
 * that rapid navigation (arrow keys, fast clicking) never lets a slow, stale
 * read overwrite what the user is currently looking at.
 *
 * `path` should be `null` for directories and the "nothing selected" state —
 * the hook does not make a request in that case.
 *
 * `version` (the file's size and mtime) re-reads the same path when the file
 * changes on disk, so the preview never keeps showing the old text. That
 * re-read is quiet: the current text stays up until the new text arrives.
 */
export function useTextPreview(path: string | null, version?: string): UseTextPreviewResult {
  // Results are stored with the path they were fetched for. On a path change
  // the state still holds the previous file's data for one render — gating on
  // `forPath` means consumers never see stale text or a stale 'ready' status.
  // Without this, switching off a text file with the panel open renders the
  // code view against a null target and crashes the app.
  const [res, setRes] = useState<{
    status: PreviewStatus;
    data: TextPreview | null;
    error: string | null;
    forPath: string | null;
  }>({ status: 'idle', data: null, error: null, forPath: null });
  const seq = useRef(0);

  useEffect(() => {
    const mySeq = ++seq.current;

    if (!path) {
      setRes({ status: 'idle', data: null, error: null, forPath: null });
      return;
    }

    // A new file shows "Loading…"; a new version of the same file keeps
    // the old text up until the fresh read lands.
    setRes(r => (r.forPath === path && r.status === 'ready' ? r : { ...r, status: 'loading', error: null }));

    const timer = setTimeout(async () => {
      try {
        // Members of an archive aren't real files — extract to a temp file
        // first so read_text_preview has a path it can actually open.
        const inside = archiveSplit(path);
        const readPath = inside?.inner
          ? await invoke<string>('extract_archive_member', {
              archivePath: inside.archive,
              innerPath: inside.inner,
            })
          : path;
        const result: TextPreview = await invoke('read_text_preview', { path: readPath });
        if (seq.current !== mySeq) return; // superseded by a newer selection
        setRes({ status: 'ready', data: result, error: null, forPath: path });
      } catch (e) {
        if (seq.current !== mySeq) return;
        setRes({ status: 'error', data: null, error: String(e), forPath: path });
      }
    }, PREVIEW_DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [path, version]);

  if (res.forPath !== path) {
    return { status: path ? 'loading' : 'idle', data: null, error: null };
  }
  return { status: res.status, data: res.data, error: res.error };
}
