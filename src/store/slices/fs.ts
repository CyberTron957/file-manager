import { invoke } from '@tauri-apps/api/core';
import type { FileEntry, DirListing } from '../../types';
import type { SliceCreator } from '../types';
import { usePrefs } from '../../prefs';
import { uniqueName, joinPath, isArchiveName, archiveSplit, friendlyOpenError, formatSize } from '../../utils';
import { isRemote, remoteSplit } from '../../remote';

/**
 * Bumped on every navigation — and only navigation. A listing that resolves
 * with a stale `listSeq` is discarded, which is what stops fast clicking
 * through folders from landing on the wrong directory. Refreshes use their
 * own `refreshSeq` plus the `navPending` flag: a refresh may never supersede
 * a navigation (it refreshes the folder being left, and its late resolution
 * would silently swallow the navigation), so it is skipped outright while a
 * navigate is in flight and re-validates `listSeq`/`currentPath` on landing.
 */
interface Sequencing {
  listSeq: number;
  refreshSeq: number;
  /** The seq of the in-flight navigation, or 0 when none is running. */
  navPending: number;
  /** Delays the spinner so quick directories never flash an empty pane. */
  spinnerTimer: ReturnType<typeof setTimeout> | null;
}
/** Every store's sequencing (one per pane: their listings don't race), for the test seam. */
const sequencings = new Set<Sequencing>();
const SPINNER_DELAY_MS = 120;

/** Guards against a stray Cmd+A + Enter launching hundreds of apps. */
const MAX_BULK_OPEN = 10;

/**
 * Fire-and-forget invoke: swallows rejections AND synchronous throws, which
 * happen when the Tauri bridge is absent (tests, plain-browser dev).
 */
function fire(cmd: string, args?: Record<string, unknown>) {
  try {
    void invoke(cmd, args).catch(() => {});
  } catch {
    // No bridge — the command simply never runs.
  }
}

function clearSpinner(q: Sequencing) {
  if (q.spinnerTimer) {
    clearTimeout(q.spinnerTimer);
    q.spinnerTimer = null;
  }
}

/** Test seam: resets every store's sequencing between cases. */
export function __resetFsSequencing() {
  for (const q of sequencings) {
    q.listSeq = 0;
    q.refreshSeq = 0;
    q.navPending = 0;
    clearSpinner(q);
  }
}

/** Files this big say they're downloading before they open. */
const SLOW_FETCH_BYTES = 8 * 1024 * 1024;

/** A local copy of a server file (the cache keeps it until it changes there). */
async function fetchRemote(path: string, size: number, toast: (m: string, k: 'info') => void): Promise<string> {
  if (size > SLOW_FETCH_BYTES) toast(`Downloading “${path.split('/').pop()}”…`, 'info');
  return invoke<string>('remote_fetch', { path, maxBytes: null });
}

export interface FsSlice {
  currentPath: string;
  history: string[];
  historyIndex: number;
  entries: FileEntry[];
  loading: boolean;
  error: string | null;
  /** True while a long write operation (copy/move/trash) is in flight. */
  busy: boolean;

  /** Resolves false when the folder couldn't be listed (the view stays put). */
  navigate: (path: string, push?: boolean) => Promise<boolean>;
  goBack: () => void;
  goForward: () => void;
  goUp: () => void;
  refresh: (opts?: { force?: boolean }) => Promise<void>;

  openSelected: () => Promise<void>;
  openPath: (path: string) => Promise<void>;
  openInTerminal: (path: string) => Promise<void>;
  createFolder: (name: string) => Promise<void>;
  createFile: (name: string) => Promise<void>;
  renameItem: (from: string, newName: string) => Promise<void>;
  trashSelected: () => Promise<void>;
  /** Trash specific paths (undoable); resolves to how many went. */
  trashPaths: (paths: string[]) => Promise<number>;
  /** Delete server items for good (servers have no Trash); resolves to how many went. */
  deleteRemote: (paths: string[]) => Promise<number>;
  /** Go to the item's folder and select it. */
  revealPath: (path: string) => Promise<void>;
  /** Compresses the selection (or `paths`) into an archive in `destDir` — zip by default, or "7z" / "tar.gz". */
  compressItems: (paths: string[], destDir: string, level?: number, password?: string, format?: string, opts?: { skip?: string[]; name?: string }) => Promise<void>;
  /** Extracts an archive into a sibling folder. */
  extractArchive: (path: string) => Promise<void>;
}

export const createFsSlice: SliceCreator<FsSlice> = (set, get) => {
  const q: Sequencing = { listSeq: 0, refreshSeq: 0, navPending: 0, spinnerTimer: null };
  sequencings.add(q);
  return {
  currentPath: '',
  history: [],
  historyIndex: -1,
  entries: [],
  loading: false,
  error: null,
  busy: false,

  navigate: async (path, push = true) => {
    const { history, historyIndex, showHidden } = get();
    const seq = ++q.listSeq;
    q.navPending = seq;
    // What the user had, so a failed navigation can leave them exactly here.
    const before = (({ selected, anchorPath, cursorPath, searchQuery, entries }) =>
      ({ selected, anchorPath, cursorPath, searchQuery, entries }))(get());
    const cameFrom = get().currentPath;

    clearSpinner(q);
    q.spinnerTimer = setTimeout(() => {
      if (seq === q.listSeq) set({ loading: true });
    }, SPINNER_DELAY_MS);

    set({
      error: null,
      selected: new Set(),
      anchorPath: null,
      cursorPath: null,
      searchQuery: '',
      contextMenu: null,
      renamingPath: null,
    });

    try {
      const listing: DirListing = await invoke('list_directory', { path, showHidden });
      if (seq !== q.listSeq) return true; // superseded by a newer navigation
      q.navPending = 0;
      clearSpinner(q);

      const newHistory = push
        ? [...history.slice(0, historyIndex + 1), listing.path]
        : history;
      // Going up (⌘↑, Back, a breadcrumb) lands on the folder just left, as
      // in Finder — otherwise a keyboard or VoiceOver user loses their place.
      const prefix = listing.path === '/' ? '/' : listing.path + '/';
      const child = cameFrom.startsWith(prefix)
        ? prefix + cameFrom.slice(prefix.length).split('/')[0]
        : null;
      const landOn = child && listing.entries.some(x => x.path === child) ? child : null;
      set({
        currentPath: listing.path,
        entries: listing.entries,
        loading: false,
        history: newHistory,
        historyIndex: push ? newHistory.length - 1 : historyIndex,
        ...(landOn && { selected: new Set([landOn]), anchorPath: landOn, cursorPath: landOn }),
      });
      get().syncActiveTab();
      // Live refresh watches the browsed directory. Archive paths aren't real
      // directories, so the command rejects them and the catch swallows it.
      // Servers aren't watched: they're refreshed after each change made here.
      if (!isRemote(listing.path)) fire('watch_dir', { path: listing.path });
      // Git badges/branch: resolves the repo (or clears git state) in one call.
      void get().syncGitFor(listing.path);
      // Recursive sizes for the size column run behind the listing.
      void get().loadFolderSizes(listing.path);
      return true;
    } catch (e) {
      if (seq !== q.listSeq) return false;
      q.navPending = 0;
      clearSpinner(q);
      const target = before.entries.find(x => x.path === path);
      const msg = friendlyOpenError(path, e, target?.is_symlink ?? false);
      if (get().currentPath) {
        // Stay where we are: title, tab, breadcrumbs and status bar all
        // still describe this folder, so restore its selection and search
        // too and just say why the destination didn't open.
        const { selected, anchorPath, cursorPath, searchQuery } = before;
        set({ loading: false, selected, anchorPath, cursorPath, searchQuery });
      } else {
        // Nothing to fall back to (first load): the banner is the content.
        set({ loading: false, error: msg });
      }
      get().addToast(msg, 'error');
      return false;
    }
  },

  goBack: () => {
    const { history, historyIndex, navigate } = get();
    if (historyIndex > 0) {
      set({ historyIndex: historyIndex - 1 });
      void navigate(history[historyIndex - 1], false).then(ok => {
        // The entry didn't open: we're still on the old one.
        if (!ok && get().historyIndex === historyIndex - 1) set({ historyIndex });
      });
    }
  },

  goForward: () => {
    const { history, historyIndex, navigate } = get();
    if (historyIndex < history.length - 1) {
      set({ historyIndex: historyIndex + 1 });
      void navigate(history[historyIndex + 1], false).then(ok => {
        if (!ok && get().historyIndex === historyIndex + 1) set({ historyIndex });
      });
    }
  },

  goUp: () => {
    const { currentPath, navigate } = get();
    if (!currentPath || currentPath === '/') return;
    // A server's top folder has nothing above it.
    if (remoteSplit(currentPath)?.inner === '/') return;
    const parts = currentPath.split('/').filter(Boolean);
    if (!parts.length) return;
    parts.pop();
    navigate(parts.length ? '/' + parts.join('/') : '/');
  },

  refresh: async (opts) => {
    const { currentPath, showHidden } = get();
    if (!currentPath) return;
    // A navigation in flight will land a fresh listing — refreshing the
    // folder being left can only race and swallow it.
    if (q.navPending) return;
    const navAt = q.listSeq;
    const pathAt = currentPath;
    const rs = ++q.refreshSeq;
    const fresh = () =>
      q.listSeq === navAt && rs === q.refreshSeq && get().currentPath === pathAt;
    try {
      const listing: DirListing = await invoke('list_directory', { path: currentPath, showHidden });
      if (!fresh()) return;

      // Prune selection, cursor and anchor of anything that vanished, so a
      // later operation can't act on a path that no longer exists.
      const live = new Set(listing.entries.map(e => e.path));
      const { selected, cursorPath, anchorPath } = get();
      set({
        entries: listing.entries,
        loading: false,
        error: null,
        selected: new Set([...selected].filter(p => live.has(p))),
        cursorPath: cursorPath && live.has(cursorPath) ? cursorPath : null,
        anchorPath: anchorPath && live.has(anchorPath) ? anchorPath : null,
      });
      // Refreshes triggered by fs-changed may reflect git work — resync badges.
      void get().syncGitFor(currentPath);
      void get().loadFolderSizes(currentPath, opts);
    } catch (e) {
      if (!fresh()) return;
      set({ loading: false, error: String(e) });
    }
  },

  openPath: async (path) => {
    const { entries, navigate, addToast } = get();
    const item = entries.find(e => e.path === path);
    // Folders and browsable archives both navigate in (not archives on a server).
    if (item?.is_dir || (item && isArchiveName(item.name) && !isRemote(path))) { navigate(path); return; }
    try {
      // A path inside an archive isn't real: extract the member to a temp
      // file and open that. A server file is fetched to the cache first.
      const inside = archiveSplit(path);
      const target = inside
        ? await invoke<string>('extract_archive_member', {
            archivePath: inside.archive,
            innerPath: inside.inner,
          })
        : isRemote(path)
          ? await fetchRemote(path, item?.size ?? 0, addToast)
          : path;
      await invoke('open_file', { path: target });
    } catch (e) {
      addToast(friendlyOpenError(path, e, item?.is_symlink ?? false), 'error');
    }
  },

  openSelected: async () => {
    const { selected, cursorPath, entries, navigate, addToast } = get();
    if (!selected.size) return;

    // Prefer the cursor row so Enter opens what the user last moved to.
    const paths = [...selected];
    const primary = cursorPath && selected.has(cursorPath) ? cursorPath : paths[0];
    const primaryEntry = entries.find(e => e.path === primary);
    const browsable = (e: FileEntry) => e.is_dir || (isArchiveName(e.name) && !isRemote(e.path));
    if (primaryEntry && browsable(primaryEntry)) {
      navigate(primary);
      return;
    }

    const files = paths.filter(p => {
      const e = entries.find(x => x.path === p);
      return e && !browsable(e);
    });
    if (files.length > MAX_BULK_OPEN) {
      addToast(`Refusing to open ${files.length} files at once`, 'error');
      return;
    }
    for (const p of files) {
      try {
        const target = isRemote(p) ? await fetchRemote(p, entries.find(e => e.path === p)?.size ?? 0, addToast) : p;
        await invoke('open_file', { path: target });
      } catch (e) {
        addToast(`Cannot open: ${String(e)}`, 'error');
      }
    }
  },

  openInTerminal: async (path) => {
    // Routes through the launch layer so the user's preferred terminal
    // (iTerm, Ghostty, …) is honoured rather than always Terminal.app.
    await get().openTerminalAt(path);
  },

  createFolder: async (name) => {
    const { currentPath, refresh, addToast, entries } = get();
    const finalName = uniqueName(name, entries);
    const newPath = joinPath(currentPath, finalName);
    try {
      await invoke('create_folder', { path: newPath });
      if (!isRemote(newPath)) fire('journal_record', { op: { kind: 'create', items: [[newPath, true]] } });
      void get().refreshJournal();
      await refresh();
      // Drop straight into rename so the placeholder name can be replaced.
      set({
        selected: new Set([newPath]),
        cursorPath: newPath,
        anchorPath: newPath,
        renamingPath: newPath,
      });
      addToast(`Created "${finalName}"`, 'success');
    } catch (e) {
      addToast(`Failed to create folder: ${String(e)}`, 'error');
    }
  },

  createFile: async (name) => {
    const { currentPath, refresh, addToast, entries } = get();
    const finalName = uniqueName(name, entries);
    const newPath = joinPath(currentPath, finalName);
    try {
      await invoke('create_file', { path: newPath });
      if (!isRemote(newPath)) fire('journal_record', { op: { kind: 'create', items: [[newPath, false]] } });
      void get().refreshJournal();
      await refresh();
      set({
        selected: new Set([newPath]),
        cursorPath: newPath,
        anchorPath: newPath,
        renamingPath: newPath,
      });
      addToast(`Created "${finalName}"`, 'success');
    } catch (e) {
      addToast(`Failed to create file: ${String(e)}`, 'error');
    }
  },

  renameItem: async (from, newName) => {
    const { refresh, addToast } = get();
    const dir = from.split('/').slice(0, -1).join('/') || '/';
    const to = joinPath(dir, newName);
    set({ renamingPath: null });
    if (from === to) return;
    try {
      await invoke('rename_item', { from, to });
      if (!isRemote(from)) fire('journal_record', { op: { kind: 'rename', from, to } });
      void get().refreshJournal();
      await refresh();
      set({ selected: new Set([to]), cursorPath: to, anchorPath: to });
      addToast(`Renamed to "${newName}"`, 'success');
    } catch (e) {
      addToast(`Rename failed: ${String(e)}`, 'error');
    }
  },

  trashSelected: async () => {
    const { selected, refresh, addToast, clearSelection } = get();
    if (!selected.size) return;
    const paths = [...selected];
    // Servers have no Trash: always ask, then delete for good.
    if (paths.some(isRemote)) {
      get().openToolModal({ kind: 'confirmDelete', paths: paths.filter(isRemote) });
      return;
    }
    // Settings → General can ask first; the dialog then calls trashPaths.
    if (usePrefs.getState().confirmTrash) {
      get().openToolModal({ kind: 'confirmTrash', paths });
      return;
    }
    set({ busy: true });
    try {
      // trash_items returns (original, trashed) pairs — what undo needs to
      // put everything back.
      const trashed: [string, string][] = await invoke('trash_items', { paths });
      if (trashed.length) {
        fire('journal_record', { op: { kind: 'trash', items: trashed } });
      }
      void get().refreshJournal();
      clearSelection();
      await refresh();
      addToast(`Moved ${trashed.length} item${trashed.length !== 1 ? 's' : ''} to Trash`, 'success');
    } catch (e) {
      addToast(`Delete failed: ${String(e)}`, 'error');
    } finally {
      set({ busy: false });
    }
  },

  trashPaths: async (paths) => {
    const { refresh, addToast } = get();
    if (!paths.length) return 0;
    try {
      const trashed: [string, string][] = await invoke('trash_items', { paths });
      if (trashed.length) fire('journal_record', { op: { kind: 'trash', items: trashed } });
      void get().refreshJournal();
      const gone = new Set(trashed.map(([p]) => p));
      set(s => ({ selected: new Set([...s.selected].filter(p => !gone.has(p))) }));
      get().dropFolderSizesUnder([...gone]);
      await refresh();
      addToast(`Moved ${trashed.length} item${trashed.length !== 1 ? 's' : ''} to Trash`, 'success');
      return trashed.length;
    } catch (e) {
      addToast(`Delete failed: ${String(e)}`, 'error');
      return 0;
    }
  },

  deleteRemote: async (paths) => {
    const { refresh, addToast } = get();
    if (!paths.length) return 0;
    try {
      const n = await invoke<number>('remote_delete', { paths });
      const gone = new Set(paths);
      set(s => ({ selected: new Set([...s.selected].filter(p => !gone.has(p))) }));
      await refresh();
      addToast(`Deleted ${n} item${n !== 1 ? 's' : ''}`, 'success');
      return n;
    } catch (e) {
      addToast(`Delete failed: ${String(e)}`, 'error');
      await refresh();
      return 0;
    }
  },

  revealPath: async (path) => {
    const parent = path.slice(0, path.lastIndexOf('/')) || '/';
    if (get().currentPath !== parent && !(await get().navigate(parent))) return;
    set({ selected: new Set([path]), cursorPath: path, anchorPath: path });
  },

  compressItems: async (paths, destDir, level, password, format, opts) => {
    const { refresh, addToast } = get();
    if (!paths.length) return;
    try {
      const out: string = await invoke('compress_items', {
        paths, destDir, level: level ?? null, password: password ?? null, format: format ?? null,
        skip: opts?.skip ?? null, name: opts?.name ?? null,
      });
      fire('journal_record', { op: { kind: 'create', items: [[out, false]] } });
      void get().refreshJournal();
      await refresh();
      const made = get().entries.find(e => e.path === out);
      if (made) set({ selected: new Set([out]), cursorPath: out, anchorPath: out });
      addToast(`Created "${out.split('/').pop()}"${made ? ` (${formatSize(made.size, false)})` : ''}`, 'success');
    } catch (e) {
      addToast(`Compress failed: ${String(e)}`, 'error');
    }
  },

  extractArchive: async (path) => {
    const { refresh, addToast } = get();
    try {
      const out: string = await invoke('extract_archive', { path });
      fire('journal_record', { op: { kind: 'create', items: [[out, true]] } });
      void get().refreshJournal();
      await refresh();
      if (get().entries.some(e => e.path === out)) {
        set({ selected: new Set([out]), cursorPath: out, anchorPath: out });
      }
      addToast(`Extracted to "${out.split('/').pop()}"`, 'success');
    } catch (e) {
      addToast(`Extract failed: ${String(e)}`, 'error');
    }
  },
  };
};
