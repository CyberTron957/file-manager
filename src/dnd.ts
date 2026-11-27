import type { MouseEvent as ReactMouseEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useAppStore } from './store';
import { uiZoom } from './prefs';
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
 * Height (CSS px) of the strip at the top of the webview's native view that
 * the page viewport doesn't cover — the title bar on windows that have a
 * visible one (spawned `win-N` windows; `main` uses an overlay title bar).
 * wry measures drag positions from the top of the native view, while client
 * coordinates start below this inset. Refreshed by refreshDropInset().
 */
let webviewTopInset = 0;

/**
 * Re-measures webviewTopInset: the native view is as tall as the window's
 * inner size, the page viewport is window.innerHeight; the difference is the
 * title bar WebKit insets the page beneath.
 */
export async function refreshDropInset(): Promise<void> {
  try {
    const win = getCurrentWindow();
    const [size, scale] = await Promise.all([win.innerSize(), win.scaleFactor()]);
    // The page is zoomed by the interface size; the inset is in points.
    webviewTopInset = Math.max(0, Math.round(size.height / scale - window.innerHeight * uiZoom()));
  } catch {
    webviewTopInset = 0; // plain browser / no window API
  }
}

/**
 * Converts a webview drag-drop event position to CSS (client) pixels.
 *
 * Tauri types the position as `PhysicalPosition`, but wry only reports real
 * device pixels on Windows. On macOS (NSDraggingInfo.draggingLocation) and
 * Linux (GTK) the value is already in logical points and tauri-runtime-wry
 * passes it through unscaled — dividing by devicePixelRatio halved every
 * coordinate on Retina. On macOS the y is also measured from the top of the
 * native view, so a window with a real title bar reports every point one
 * title-bar height (28px) too low; `insetTop` takes that back off.
 */
export function dropPointToClient(
  pos: { x: number; y: number },
  {
    userAgent = navigator.userAgent,
    ratio = window.devicePixelRatio || 1,
    insetTop = webviewTopInset,
    zoom = uiZoom(),
  }: { userAgent?: string; ratio?: number; insetTop?: number; zoom?: number } = {},
): { x: number; y: number } {
  // Windows reports device pixels, and its pixel ratio already includes the
  // page zoom. macOS and Linux report points: take the inset off, then
  // undo the interface size (Settings → Appearance), which zooms the page.
  if (/Windows/i.test(userAgent)) return { x: pos.x / ratio, y: pos.y / ratio - insetTop };
  return { x: pos.x / zoom, y: (pos.y - insetTop) / zoom };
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
