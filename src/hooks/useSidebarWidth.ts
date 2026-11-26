import { useCallback, useEffect, useState } from 'react';
import { SIDEBAR_RESET_EVENT } from '../settingsSync';

const KEY = 'fm.sidebarWidth.v1';
/** Whether a width has been saved (Settings greys out Reset when not). */
export function sidebarWidthSaved(): boolean {
  return Object.keys(load()).length > 0;
}

type Saved = Partial<Record<string, number>>;

function load(): Saved {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/**
 * The sidebar's width, remembered across launches and windows. Each layout
 * (comfortable / compact) keeps its own width, so switching layouts still
 * lands on that layout's size — the one you last gave it, or its default.
 *
 * Returns [width, set (live, while dragging), commit (saves)].
 */
export function useSidebarWidth(
  layout: string,
  fallback: number,
  min: number,
  max: number,
): [number, (w: number) => void, (w: number) => void] {
  const pick = useCallback((l: string) => {
    const w = load()[l];
    return typeof w === 'number' && Number.isFinite(w) ? Math.min(max, Math.max(min, Math.round(w))) : fallback;
  }, [fallback, min, max]);

  const [width, setWidth] = useState(() => pick(layout));
  useEffect(() => setWidth(pick(layout)), [layout, pick]);

  // Settings → Sidebar → Reset Width: forget every layout's width.
  useEffect(() => {
    const reset = () => {
      try { localStorage.removeItem(KEY); } catch { /* nothing saved to forget */ }
      setWidth(fallback);
    };
    window.addEventListener(SIDEBAR_RESET_EVENT, reset);
    return () => window.removeEventListener(SIDEBAR_RESET_EVENT, reset);
  }, [fallback]);

  const commit = useCallback((w: number) => {
    try {
      localStorage.setItem(KEY, JSON.stringify({ ...load(), [layout]: Math.round(w) }));
    } catch {
      // Not fatal: the width still holds for this window.
    }
  }, [layout]);

  return [width, setWidth, commit];
}
