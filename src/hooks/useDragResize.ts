import { useCallback, useEffect, useRef, useState } from 'react';

/** A bound may be a function so it can be re-read at drag time (e.g. window width). */
type Bound = number | (() => number);

const resolve = (b: Bound): number => (typeof b === 'function' ? b() : b);

export interface DragResizeOptions {
  /** Current size in pixels. */
  value: number;
  min: Bound;
  max: Bound;
  /** Called on every movement — cheap updates only. */
  onChange: (next: number) => void;
  /** Called once when the drag ends. The place to persist. */
  onCommit?: (final: number) => void;
  /**
   * Set when the handle sits on the panel's leading (left) edge, so dragging
   * left grows the panel instead of shrinking it.
   */
  invert?: boolean;
  /** Size applied on double-click and Home. Omit to disable both. */
  resetTo?: number;
  /** Pixels per arrow-key press. */
  step?: number;
  /** Accessible name for the separator. */
  label?: string;
}

/**
 * Drag-to-resize behaviour for a split-pane divider, shared by the sidebar and
 * the preview panel.
 *
 * Uses pointer capture rather than document-level mouse listeners: the browser
 * routes every subsequent event to the handle, so a fast drag that outruns the
 * cursor — or leaves the window entirely — still tracks and still terminates.
 *
 * The returned props implement the ARIA window-splitter pattern, so the divider
 * is focusable and resizable from the keyboard.
 */
export function useDragResize(options: DragResizeOptions) {
  // Mirrored in a ref so the event callbacks can stay referentially stable
  // without going stale — inline `max: () => ...` closures would otherwise
  // invalidate them on every render.
  const opts = useRef(options);
  opts.current = options;

  const start = useRef({ pos: 0, size: 0 });
  const latest = useRef(options.value);
  const draggingRef = useRef(false);
  const [dragging, setDragging] = useState(false);

  const clamp = useCallback((raw: number): number => {
    const lo = resolve(opts.current.min);
    // Guard a dynamic max that has fallen below the min on a very narrow window.
    const hi = Math.max(lo, resolve(opts.current.max));
    return Math.round(Math.min(Math.max(raw, lo), hi));
  }, []);

  const apply = useCallback((raw: number) => {
    const next = clamp(raw);
    latest.current = next;
    opts.current.onChange(next);
  }, [clamp]);

  // Mirror externally driven value changes (persisted width restore, double-
  // click reset elsewhere) into latest between gestures — never mid-gesture.
  useEffect(() => {
    if (!draggingRef.current) latest.current = options.value;
  }, [options.value]);

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    start.current = { pos: e.clientX, size: opts.current.value };
    latest.current = opts.current.value;
    draggingRef.current = true;
    setDragging(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  }, []);

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    const delta = e.clientX - start.current.pos;
    apply(start.current.size + (opts.current.invert ? -delta : delta));
  }, [apply]);

  const endDrag = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    opts.current.onCommit?.(latest.current);
  }, []);

  const onDoubleClick = useCallback(() => {
    const { resetTo } = opts.current;
    if (resetTo == null) return;
    apply(resetTo);
    opts.current.onCommit?.(latest.current);
  }, [apply]);

  const onKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    const { step = 16, invert, resetTo } = opts.current;
    const grow = invert ? 'ArrowLeft' : 'ArrowRight';
    const shrink = invert ? 'ArrowRight' : 'ArrowLeft';

    // Base on latest.current, not the prop: during key auto-repeat the store
    // re-render can lag a press behind, so a prop-based press would re-apply
    // the same width and the step would be silently dropped.
    let next: number | null = null;
    if (e.key === grow) next = latest.current + step;
    else if (e.key === shrink) next = latest.current - step;
    else if (e.key === 'Home' && resetTo != null) next = resetTo;
    if (next === null) return;

    // Stop the app-level arrow handlers from also navigating the file list.
    e.preventDefault();
    e.stopPropagation();
    apply(next);
    opts.current.onCommit?.(latest.current);
  }, [apply]);

  // Hold the resize cursor for the whole gesture, even while the pointer is
  // over other elements. Previous values are restored so nothing leaks if the
  // handle unmounts mid-drag.
  useEffect(() => {
    if (!dragging) return;
    const { cursor, userSelect } = document.body.style;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    return () => {
      document.body.style.cursor = cursor;
      document.body.style.userSelect = userSelect;
    };
  }, [dragging]);

  return {
    dragging,
    handleProps: {
      role: 'separator' as const,
      tabIndex: 0,
      'aria-orientation': 'vertical' as const,
      'aria-valuenow': Math.round(options.value),
      'aria-valuemin': resolve(options.min),
      'aria-valuemax': resolve(options.max),
      'aria-label': options.label ?? 'Resize panel',
      className: `resize-handle${dragging ? ' dragging' : ''}`,
      onPointerDown,
      onPointerMove,
      onPointerUp: endDrag,
      onPointerCancel: endDrag,
      onDoubleClick,
      onKeyDown,
    },
  };
}
