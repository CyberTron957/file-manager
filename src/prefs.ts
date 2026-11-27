/**
 * Preferences set in Settings that change how the app looks and behaves:
 * light or dark, the accent colour, the interface's size, spacing and
 * corners, where new windows open, how names, sizes and dates read, which
 * built-in places the sidebar lists, and the text editor.
 *
 * A small store of its own rather than part of the view settings, so any
 * window can read it: file windows, tool windows and Quick Look. A change
 * is saved, then broadcast as `prefs:apply`; every window that has loaded
 * this module follows at once.
 */
import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow, LogicalSize } from '@tauri-apps/api/window';

export type Appearance = 'system' | 'light' | 'dark';
export type Accent = 'system' | 'blue' | 'purple' | 'pink' | 'red' | 'orange' | 'yellow' | 'green' | 'graphite';
/** Where ⌘N opens: the front window's folder, a standard folder, or `path`. */
export type NewWindowFolder = 'current' | 'home' | 'desktop' | 'documents' | 'downloads' | 'path';
export type SizeUnits = 'binary' | 'decimal';
export type DateFormat = 'short' | 'numeric' | 'iso';
/** How much room rows and the sidebar get, on top of the window's layout (compact or not). */
export type Spacing = 'tight' | 'standard' | 'relaxed' | 'roomy';
export type Corners = 'square' | 'standard' | 'round';

export interface Prefs {
  appearance: Appearance;
  accent: Accent;
  /** Everything in file windows and dialogs, drawn this much larger: 1 is 100%. */
  uiScale: number;
  spacing: Spacing;
  corners: Corners;
  newWindowFolder: NewWindowFolder;
  /** The folder for `newWindowFolder: 'path'`. */
  newWindowPath: string;
  /** Ask before Move to Trash. Finder doesn't, since the Trash can be undone. */
  confirmTrash: boolean;
  /** Off: file names in the list leave out their extension (`report` for `report.pdf`). */
  showExtensions: boolean;
  /** 1 KB = 1,024 bytes, or 1,000 bytes as Finder counts. */
  sizeUnits: SizeUnits;
  /** "Today" and "Yesterday" instead of those dates. */
  relativeDates: boolean;
  dateFormat: DateFormat;
  clock24: boolean;
  /** Built-in sidebar places left out: a place's icon id, or 'volumes' for other disks. */
  sidebarHidden: string[];
  editorFontSize: number;
  editorWrap: boolean;
  editorLineNumbers: boolean;
  editorTabSize: number;
}

export const PREFS_KEY = 'filemanager_prefs';
export const PREFS_EVENT = 'prefs:apply';

/** Every default matches how the app behaved before these were settings. */
export const DEFAULT_PREFS: Prefs = {
  appearance: 'system',
  accent: 'system',
  uiScale: 1,
  spacing: 'standard',
  corners: 'standard',
  newWindowFolder: 'current',
  newWindowPath: '',
  confirmTrash: false,
  showExtensions: true,
  sizeUnits: 'binary',
  relativeDates: true,
  dateFormat: 'short',
  clock24: false,
  sidebarHidden: [],
  editorFontSize: 12,
  editorWrap: true,
  editorLineNumbers: true,
  editorTabSize: 2,
};

export const EDITOR_FONT_MIN = 10;
export const EDITOR_FONT_MAX = 22;

/** The interface sizes Settings offers. */
export const UI_SCALES = [0.9, 1, 1.1, 1.2, 1.3] as const;

/** What each spacing adds to a list row's height (see styles/layout.css). */
export const SPACING_ROW: Record<Spacing, number> = { tight: -4, standard: 0, relaxed: 4, roomy: 8 };

/** A file window's smallest size at 100%; it grows with the interface so the layout always has this much room. */
const FILE_WINDOW_MIN = { w: 700, h: 450 };

const pick = <T extends string>(v: unknown, ok: readonly T[], fallback: T): T =>
  ok.includes(v as T) ? (v as T) : fallback;
const bool = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : fallback);

/** Fills anything missing or malformed from the defaults, so a hand-edited blob can't break a window. */
export function sanitizePrefs(raw: unknown): Prefs {
  const p = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_PREFS;
  const font = Number(p.editorFontSize);
  const scale = Number(p.uiScale);
  return {
    appearance: pick(p.appearance, ['system', 'light', 'dark'], d.appearance),
    accent: pick(p.accent, ['system', 'blue', 'purple', 'pink', 'red', 'orange', 'yellow', 'green', 'graphite'], d.accent),
    uiScale: (UI_SCALES as readonly number[]).includes(scale) ? scale : d.uiScale,
    spacing: pick(p.spacing, ['tight', 'standard', 'relaxed', 'roomy'], d.spacing),
    corners: pick(p.corners, ['square', 'standard', 'round'], d.corners),
    newWindowFolder: pick(p.newWindowFolder, ['current', 'home', 'desktop', 'documents', 'downloads', 'path'], d.newWindowFolder),
    newWindowPath: typeof p.newWindowPath === 'string' ? p.newWindowPath : d.newWindowPath,
    confirmTrash: bool(p.confirmTrash, d.confirmTrash),
    showExtensions: bool(p.showExtensions, d.showExtensions),
    sizeUnits: pick(p.sizeUnits, ['binary', 'decimal'], d.sizeUnits),
    relativeDates: bool(p.relativeDates, d.relativeDates),
    dateFormat: pick(p.dateFormat, ['short', 'numeric', 'iso'], d.dateFormat),
    clock24: bool(p.clock24, d.clock24),
    sidebarHidden: Array.isArray(p.sidebarHidden) ? p.sidebarHidden.filter((x): x is string => typeof x === 'string') : d.sidebarHidden,
    editorFontSize: Number.isFinite(font) ? Math.round(Math.min(Math.max(font, EDITOR_FONT_MIN), EDITOR_FONT_MAX)) : d.editorFontSize,
    editorWrap: bool(p.editorWrap, d.editorWrap),
    editorLineNumbers: bool(p.editorLineNumbers, d.editorLineNumbers),
    editorTabSize: [2, 4, 8].includes(Number(p.editorTabSize)) ? Number(p.editorTabSize) : d.editorTabSize,
  };
}

export function loadPrefs(): Prefs {
  try {
    return sanitizePrefs(JSON.parse(localStorage.getItem(PREFS_KEY) ?? 'null'));
  } catch {
    return DEFAULT_PREFS;
  }
}

export const usePrefs = create<Prefs>()(() => loadPrefs());

const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

/**
 * Put the look on this window: the accent, spacing and corners on <html>
 * (styles/layout.css reads them), the interface size, and light or dark
 * app-wide.
 */
function applyLook(p: Prefs, prev?: Prefs): void {
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    if (p.accent === 'system') delete root.dataset.accent;
    else root.dataset.accent = p.accent;
    root.dataset.spacing = p.spacing;
    root.dataset.corners = p.corners;
  }
  if (!prev || prev.uiScale !== p.uiScale) applyScale(p.uiScale);
  if (inTauri && (!prev || prev.appearance !== p.appearance)) {
    void invoke('set_app_theme', { theme: p.appearance }).catch(() => {});
  }
}

/** This window's interface size: 1 in Quick Look, which has a zoom of its own. */
export function uiZoom(): number {
  return windowLabel().startsWith('ql-') ? 1 : usePrefs.getState().uiScale;
}

/**
 * Draws the whole page larger or smaller (WebKit's page zoom, as Safari's
 * ⌘+ does), so text, icons, rows and the virtualizer's arithmetic all stay
 * in step. The title bar's band and the traffic lights are the window's own
 * and don't scale: layout.css keeps the toolbar 52 points tall and clear of
 * the lights by dividing by --ui-zoom. A file window's smallest size grows
 * with the interface, so a large size never squeezes the toolbar.
 */
function applyScale(scale: number): void {
  const label = windowLabel();
  if (label.startsWith('ql-')) return;
  if (typeof document !== 'undefined') document.documentElement.style.setProperty('--ui-zoom', String(scale));
  if (!inTauri) return;
  void getCurrentWebview().setZoom(scale).catch(() => {});
  if (label === 'main' || label.startsWith('win-')) void fitMinSize(scale);
}

async function fitMinSize(scale: number): Promise<void> {
  try {
    const win = getCurrentWindow();
    const min = { w: Math.round(FILE_WINDOW_MIN.w * scale), h: Math.round(FILE_WINDOW_MIN.h * scale) };
    await win.setMinSize(new LogicalSize(min.w, min.h));
    const [size, factor] = await Promise.all([win.innerSize(), win.scaleFactor()]);
    const now = size.toLogical(factor);
    if (now.width < min.w || now.height < min.h) {
      await win.setSize(new LogicalSize(Math.max(now.width, min.w), Math.max(now.height, min.h)));
    }
  } catch { /* no window API (plain browser) */ }
}

/** Apply a change in this window only (another window made it, or startup). */
function applyHere(patch: Partial<Prefs>): void {
  const prev = usePrefs.getState();
  const next = sanitizePrefs({ ...prev, ...patch });
  usePrefs.setState(next, true);
  applyLook(next, prev);
}

/**
 * Broadcasts can arrive out of order, and back at the window that sent
 * them. Each is stamped; a window ignores its own, and takes a field only
 * if it's newer than the last change to that field it has seen.
 */
export interface Stamped<T> { patch: Partial<T>; at: number; from: string }

export function stampSync<T extends object>() {
  const newest: Record<string, number> = {};
  let clock = 0;
  return {
    /** Stamp a change made here. */
    stamp(patch: Partial<T>): Stamped<T> {
      clock = Math.max(Date.now(), clock + 1);
      for (const k of Object.keys(patch)) newest[k] = clock;
      return { patch, at: clock, from: windowLabel() };
    },
    /** The part of a broadcast this window should apply (null: none of it). */
    fresh(m: Stamped<T>): Partial<T> | null {
      if (m.from === windowLabel()) return null;
      clock = Math.max(clock, m.at);
      const out: Partial<T> = {};
      let any = false;
      for (const [k, v] of Object.entries(m.patch)) {
        if ((newest[k] ?? 0) >= m.at) continue;
        newest[k] = m.at;
        (out as Record<string, unknown>)[k] = v;
        any = true;
      }
      return any ? out : null;
    },
  };
}

const sync = stampSync<Prefs>();

/** Change preferences: save, apply here, and tell every other window. */
export function setPrefs(patch: Partial<Prefs>): void {
  applyHere(patch);
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(usePrefs.getState())); } catch { /* applies for this session */ }
  if (inTauri) void emit(PREFS_EVENT, sync.stamp(patch)).catch(() => {});
}

/** Re-read what's saved (the Settings window does so whenever it comes forward). */
export function reloadPrefs(): void {
  applyHere(loadPrefs());
}

// Every window that loads this follows changes made elsewhere. Only the
// look is applied at load: the app-wide light/dark is set once, by the
// first window (the hidden main one), and kept by macOS from then on. Each
// window starts at 100%, so every one sets its own interface size.
if (typeof window !== 'undefined') {
  applyLook(usePrefs.getState(), inTauri && windowLabel() !== 'main' ? usePrefs.getState() : undefined);
  if (inTauri && windowLabel() !== 'main') applyScale(usePrefs.getState().uiScale);
  if (inTauri) {
    void listen<Stamped<Prefs>>(PREFS_EVENT, ({ payload }) => {
      const p = sync.fresh(payload);
      if (p) applyHere(p);
    }).catch(() => {});
  }
}

/** This window's label ('main', 'win-2', 'tool-1', …), without needing the window API. */
export function windowLabel(): string {
  try {
    return (window as any).__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? '';
  } catch {
    return '';
  }
}

// ── What the preferences decide ───────────────────────────────

/**
 * A file's name as the list shows it: without its extension when
 * extensions are hidden. Folders, dotfiles and names that would be left
 * empty keep their whole name.
 */
export function displayName(name: string, isDir: boolean, show = usePrefs.getState().showExtensions): string {
  if (show || isDir) return name;
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

const STANDARD: Record<Exclude<NewWindowFolder, 'current' | 'path'>, string> = {
  home: '', desktop: 'Desktop', documents: 'Documents', downloads: 'Downloads',
};

/** The folder ⌘N opens: the front window's (`current`) unless Settings says otherwise. */
export async function newWindowDir(current: string | undefined): Promise<string | undefined> {
  const { newWindowFolder: f, newWindowPath } = usePrefs.getState();
  if (f === 'current') return current;
  if (f === 'path') return newWindowPath || current;
  try {
    const home = await invoke<string>('get_home_dir');
    return STANDARD[f] ? `${home}/${STANDARD[f]}` : home;
  } catch {
    return current;
  }
}
