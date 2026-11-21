import type { MouseEvent as ReactMouseEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from './store';
import type { ItemInfo } from './types';

/**
 * Cross-app drag & drop helpers.
 *
 * HTML5 drags inside a WKWebView can't place real file URLs on the system
 * pasteboard, so file drags are always started natively via the
 * `start_file_drag` command (an OS-level drag session). Drops that come back
 * into the window — ours or another app's — arrive through the webview's
 * drag-drop events and are resolved in FileList.
 */

const DRAG_START_THRESHOLD = 4; // px of movement before a press becomes a drag

/**
 * Arms a drag on row mousedown: listeners live until the pointer either
 * crosses the threshold (drag begins) or is released (plain click).
 */
export function armRowDrag(e: ReactMouseEvent, entryPath: string): void {
  if (e.button !== 0) return;
  const s = useAppStore.getState();
  if (s.internalDrag || s.renamingPath === entryPath) return;

  const sx = e.clientX;
  const sy = e.clientY;

  const cleanup = () => {
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
  };
  const onMove = (ev: MouseEvent) => {
    if (
      Math.abs(ev.clientX - sx) < DRAG_START_THRESHOLD &&
      Math.abs(ev.clientY - sy) < DRAG_START_THRESHOLD
    ) return;
    cleanup();
    const st = useAppStore.getState();
    // Dragging an unselected row selects it first, like Finder.
    if (!st.selected.has(entryPath)) st.select(entryPath);
    void startNativeDrag([...useAppStore.getState().selected]);
  };
  const onUp = () => cleanup();

  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
}

/** Begins the OS drag session; drop handling then runs off drag-drop events. */
export async function startNativeDrag(paths: string[]): Promise<void> {
  if (!paths.length) return;
  const s = useAppStore.getState();
  s.beginDrag(paths, true);
  try {
    await invoke('start_file_drag', { paths, iconPng: dragBadgeBytes(paths) });
  } catch (e) {
    s.endDrag();
    s.addToast(`Couldn't start drag: ${String(e)}`, 'error');
  }
}

export interface ModifierState {
  alt: boolean;
  meta: boolean;
  shift: boolean;
  ctrl: boolean;
}

/** Live modifier state for drop-time decisions (Option = copy). */
export async function currentModifiers(): Promise<ModifierState> {
  try {
    return await invoke<ModifierState>('current_modifiers');
  } catch {
    return { alt: false, meta: false, shift: false, ctrl: false };
  }
}

/**
 * Converts a webview drag-drop event position to CSS (client) pixels.
 *
 * Tauri types the position as `PhysicalPosition`, but wry only reports real
 * device pixels on Windows. On macOS (NSDraggingInfo.draggingLocation) and
 * Linux (GTK) the value is already in logical points — i.e. CSS pixels —
 * and tauri-runtime-wry passes it through unscaled. Dividing those by
 * devicePixelRatio on a Retina display halved every coordinate, so drops
 * resolved to whatever sat up-and-left of the cursor.
 */
export function dropPointToClient(
  pos: { x: number; y: number },
  userAgent: string = navigator.userAgent,
  ratio: number = window.devicePixelRatio || 1,
): { x: number; y: number } {
  const physical = /Windows/i.test(userAgent);
  return physical ? { x: pos.x / ratio, y: pos.y / ratio } : { x: pos.x, y: pos.y };
}

/** True when both lists hold the same set of paths. */
export function samePaths(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every(p => b.includes(p));
}

/** Pins dropped folders to the sidebar; non-folders are rejected. */
export async function pinDroppedPaths(paths: string[]): Promise<void> {
  const s = useAppStore.getState();
  const known = new Map(s.entries.map(e => [e.path, e.is_dir] as const));
  const dirs: string[] = [];

  for (const p of paths) {
    const knownDir = known.get(p);
    if (knownDir === false) continue;
    if (knownDir === true) {
      dirs.push(p);
      continue;
    }
    // Dropped from another app: not in the current listing, so ask the fs.
    try {
      const info = await invoke<ItemInfo>('get_item_info', { path: p });
      if (info.is_dir) dirs.push(p);
    } catch {
      // Vanished or unreadable path — skip it.
    }
  }

  if (!dirs.length) {
    s.addToast('Only folders can be pinned to the sidebar', 'error');
    return;
  }
  for (const p of dirs) {
    s.pinToSidebar(p, p.split('/').pop() || p);
  }
}

// ── Drag badge ──────────────────────────────────────────

// A valid 1x1 PNG, used only if canvas rendering is unavailable — an empty
// byte list would make NSImage creation fail inside the drag call.
const FALLBACK_BADGE =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function roundRectPath(ctx: CanvasRenderingContext2D, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(r, 0.5);
  ctx.arcTo(w - 0.5, 0.5, w - 0.5, h - 0.5, r);
  ctx.arcTo(w - 0.5, h - 0.5, 0.5, h - 0.5, r);
  ctx.arcTo(0.5, h - 0.5, 0.5, 0.5, r);
  ctx.arcTo(0.5, 0.5, w - 0.5, 0.5, r);
  ctx.closePath();
}

/** Renders the cursor badge for a native drag as PNG bytes. */
function dragBadgeBytes(paths: string[]): number[] {
  const label = paths.length === 1
    ? (paths[0].split('/').pop() ?? paths[0])
    : `${paths.length} items`;

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return base64ToBytes(FALLBACK_BADGE);

  const font = '12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.font = font;
  const maxTextW = 200;
  const textW = Math.min(ctx.measureText(label).width, maxTextW);
  const w = Math.ceil(textW) + 24;
  const h = 28;
  canvas.width = w;
  canvas.height = h;

  // Resizing the canvas resets the context state, so set styles after.
  ctx.font = font;
  roundRectPath(ctx, w, h, h / 2);
  ctx.fillStyle = 'rgba(43, 44, 50, 0.94)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = '#ffffff';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, 12, h / 2 + 0.5, maxTextW);

  return dataUrlToBytes(canvas.toDataURL('image/png'));
}

function dataUrlToBytes(dataUrl: string): number[] {
  return base64ToBytes(dataUrl.slice(dataUrl.indexOf(',') + 1));
}

function base64ToBytes(b64: string): number[] {
  const bin = atob(b64);
  const out = new Array<number>(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
