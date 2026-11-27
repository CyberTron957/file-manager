import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { uiZoom } from '../prefs';

/**
 * Shared pieces of the hand-built context menus (ContextMenu.tsx): the
 * macOS-style ▴ / ▾ rows a menu taller than the window scrolls between, and
 * the placement maths that keeps menus inside the window and off the
 * traffic lights.
 */

const SCROLL_TRIANGLE = (
  <svg width="9" height="5" viewBox="0 0 9 5" aria-hidden="true"><path d="M0 0h9L4.5 5z" fill="currentColor" /></svg>
);

/**
 * Scroll state for a menu's item list. Attach `ref` to the scrolling element
 * (`.ctx-scroll`) and `measure` to its onScroll; `edge` says which arrows to
 * show. Resting the pointer on an arrow scrolls until the end is reached.
 */
export function useScrollEdges(active: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [edge, setEdge] = useState({ up: false, down: false });
  const timer = useRef<number | undefined>(undefined);
  const dir = useRef<1 | -1>(1);

  const stop = useCallback(() => window.clearInterval(timer.current), []);
  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const up = el.scrollTop > 1;
    const down = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
    // The arrow being rested on unmounts at the end, so no mouseleave comes.
    if ((dir.current === 1 && !down) || (dir.current === -1 && !up)) stop();
    setEdge(e => (e.up === up && e.down === down ? e : { up, down }));
  }, [stop]);
  const start = useCallback((d: 1 | -1) => {
    stop();
    dir.current = d;
    timer.current = window.setInterval(() => ref.current?.scrollBy({ top: d * 6 }), 16);
  }, [stop]);

  useEffect(() => stop, [stop]);
  // Rows change with the target (Open With fills in late), so re-check after
  // every render; setEdge bails out when nothing changed.
  useLayoutEffect(() => { if (active) measure(); else stop(); });

  return { ref, edge, measure, start, stop };
}

export function ScrollArrow({ dir, onStart, onStop }: {
  dir: 'up' | 'down';
  onStart: (d: 1 | -1) => void;
  onStop: () => void;
}) {
  return (
    <div
      className={`ctx-scroll-arrow ${dir}`}
      aria-hidden="true"
      onMouseEnter={() => onStart(dir === 'up' ? -1 : 1)}
      onMouseLeave={onStop}
    >
      {SCROLL_TRIANGLE}
    </div>
  );
}

/** Gap kept between a menu and the window's edges. */
export const MENU_MARGIN = 8;

/**
 * The macOS traffic lights sit over the top-left corner of the webview (the
 * title bar is transparent and the page runs under it). They draw above any
 * page content, so a menu must not slide underneath them.
 */
const LIGHTS = { right: 80, bottom: 30 };

/**
 * Lowest top a menu spanning [left, left + width) may use. The lights are
 * the window's, in points; the page is zoomed by the interface size.
 */
export function minMenuTop(left: number): number {
  const native = document.documentElement.classList.contains('native-glass');
  const z = uiZoom();
  return native && left < LIGHTS.right / z ? LIGHTS.bottom / z + 2 : MENU_MARGIN;
}

/**
 * Where a submenu goes beside its parent menu: to the right if it fits,
 * else to the left if it fits, else on the roomier side, narrowed to that
 * room (its rows cut short with an ellipsis) so it never covers the parent.
 */
export function placeSubmenu(
  parent: DOMRect,
  row: DOMRect,
  size: { w: number; h: number },
  viewport = { w: window.innerWidth, h: window.innerHeight },
): { left: number; top: number; maxWidth?: number; maxHeight: number } {
  const M = MENU_MARGIN;
  const OVERLAP = 2; // tucks the submenu's edge against the parent's, like macOS
  const roomR = viewport.w - M - (parent.right - OVERLAP);
  const roomL = (parent.left + OVERLAP) - M;
  let left: number;
  let maxWidth: number | undefined;
  if (size.w <= roomR) left = parent.right - OVERLAP;
  else if (size.w <= roomL) left = parent.left + OVERLAP - size.w;
  else if (roomR >= roomL) { maxWidth = Math.max(roomR, 160); left = parent.right - OVERLAP; }
  else { maxWidth = Math.max(roomL, 160); left = Math.max(M, parent.left + OVERLAP - maxWidth); }

  const minTop = minMenuTop(left);
  const maxHeight = viewport.h - minTop - M;
  const h = Math.min(size.h, maxHeight);
  // First row lines up with the row that opened it (menu padding is ~6px).
  const top = Math.max(minTop, Math.min(row.top - 6, viewport.h - h - M));
  return { left, top, maxWidth, maxHeight };
}
