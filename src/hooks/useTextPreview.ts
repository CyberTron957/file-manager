import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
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
 */
export function useTextPreview(path: string | null): UseTextPreviewResult {
  const [status, setStatus] = useState<PreviewStatus>('idle');
  const [data, setData] = useState<TextPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    const mySeq = ++seq.current;

    if (!path) {
      setStatus('idle');
      setData(null);
      setError(null);
      return;
    }

    setStatus('loading');
    setError(null);

    const timer = setTimeout(async () => {
      try {
        const result: TextPreview = await invoke('read_text_preview', { path });
        if (seq.current !== mySeq) return; // superseded by a newer selection
        setData(result);
        setStatus('ready');
      } catch (e) {
        if (seq.current !== mySeq) return;
        setData(null);
        setError(String(e));
        setStatus('error');
      }
    }, PREVIEW_DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [path]);

  return { status, data, error };
}
