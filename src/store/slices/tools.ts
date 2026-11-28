import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { AiAgent, AiAnswer, ChatGptStatus, CompressResult, DuplicateGroup, RenameResult, ToolModal } from '../../types';
import type { SliceCreator } from '../types';
import { archiveSplit, formatSize } from '../../utils';
import { isRemote } from '../../remote';
import { wfOrder, wfPassThrough } from '../workflow';
import { convertToPdf } from '../../markdown';

/** Callbacks for `aiRun`. */
export interface AiRunOpts {
  onDelta?: (piece: string) => void;
  onProgress?: (done: number, total: number) => void;
}

/**
 * Honest summary of a PDF compression. Rasterizing a text/vector PDF often
 * makes it *bigger*; never print "-1199% smaller".
 */
export function pdfCompressMessage(r: CompressResult, targetKb?: number): string {
  const before = formatSize(r.before, false);
  const after = formatSize(r.after, false);
  if (!r.path) {
    return `Not saved: compressing would make this PDF larger (${before} → ${after}). ` +
      'It is probably mostly text or vector art, which re-rendering as images only bloats. ' +
      'Try the "Smallest" preset if you need it smaller anyway.';
  }
  if (r.after >= r.before) {
    return `Couldn't shrink this PDF: best result is ${after} (original ${before})` +
      (targetKb ? `, above the ${formatSize(targetKb * 1024, false)} target` : '');
  }
  const pct = Math.round((1 - r.after / r.before) * 100);
  const missed = targetKb && r.after > targetKb * 1024 ? ' (target not reachable)' : '';
  return `Compressed ${before} → ${after} (${pct}% smaller)${missed}`;
}

const dirname = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';

/** Which of the window's walks a pane's is (the first pane's needs no name). */
const paneSlot = (paneId: number | undefined) => (paneId ? { slot: paneId } : undefined);

/** Each store's folder-size bookkeeping, cleared by the test seam. */
const sizeResets = new Set<() => void>();

/**
 * Each folder's child sizes from its last walk, oldest first, shared by this
 * window's panes. Coming back to a folder shows them at once while a fresh
 * walk runs, since a big folder can take seconds to add up.
 */
const sizeMemory = new Map<string, Record<string, number>>();
const SIZE_MEMORY_FOLDERS = 40;

function rememberSizes(path: string, sizes: Record<string, number>) {
  sizeMemory.delete(path);
  sizeMemory.set(path, sizes);
  if (sizeMemory.size > SIZE_MEMORY_FOLDERS) sizeMemory.delete(sizeMemory.keys().next().value!);
}

/** Test seam: clears in-flight walk bookkeeping between cases. */
export function __resetFolderSizes() {
  for (const reset of sizeResets) reset();
  sizeMemory.clear();
}

function fire(cmd: string, args?: Record<string, unknown>) {
  try {
    void invoke(cmd, args).catch(() => {});
  } catch {
    // No Tauri bridge (tests / plain browser) — the op is a no-op.
  }
}

export interface ToolsSlice {
  /** Recursive sizes for child dirs of `folderSizesFor`, for the size column. */
  folderSizes: Record<string, number>;
  folderSizesFor: string | null;
  toolModal: ToolModal | null;

  dupesOpen: boolean;
  dupesScanning: boolean;
  /** A Move to Trash is in flight — the button is locked so a second click can't resend the same paths. */
  dupesTrashing: boolean;
  dupeGroups: DuplicateGroup[];
  dupeChecked: Set<string>;

  loadFolderSizes: (path: string, opts?: { force?: boolean }) => Promise<void>;
  /**
   * Forget the Size column's total for every listed folder that holds one of
   * `paths`, so the next refresh measures them again. For changes deep inside
   * a subfolder, which the folder watcher doesn't see.
   */
  dropFolderSizesUnder: (paths: string[]) => void;
  openToolModal: (m: ToolModal) => void;
  closeToolModal: () => void;

  pdfMerge: (paths: string[]) => Promise<void>;
  pdfExtract: (path: string, ranges: string) => Promise<boolean>;
  pdfRotate: (path: string, degrees: number) => Promise<void>;
  pdfCompress: (path: string, dpi: number, quality: number, targetKb?: number) => Promise<boolean>;
  pdfOrganize: (path: string, order: number[], rotations: [number, number][], insert?: { path: string; at: number; ranges: string }) => Promise<boolean>;
  pdfRedact: (path: string, terms: string[], auto: boolean) => Promise<boolean>;
  convertToPdf: (paths: string[]) => Promise<void>;
  ocrExtract: (path: string) => Promise<void>;
  ocrSearchable: (path: string) => Promise<boolean>;
  removeBackground: (path: string) => Promise<boolean>;

  /** null = not yet probed. */
  mediaTools: boolean | null;
  ensureMediaTools: () => Promise<void>;
  mediaConvert: (path: string, format: string) => Promise<boolean>;
  mediaCompress: (path: string, crf: number) => Promise<boolean>;
  mediaTrim: (path: string, start: number, end: number) => Promise<boolean>;
  mediaExtractAudio: (path: string, format: string) => Promise<boolean>;
  videoToGif: (path: string, fps: number, width: number) => Promise<boolean>;
  videoExtractFrames: (path: string, at: number, every: number) => Promise<boolean>;

  sanitizeFile: (path: string) => Promise<boolean>;
  shareFiles: (paths: string[], service: string) => Promise<void>;

  aiAgents: AiAgent[] | null;
  /** Load the AI providers once; `force` reloads (after signing in or out). */
  ensureAiAgents: (force?: boolean) => Promise<void>;
  /** Ask `agent` about the files. `onDelta` gets ChatGPT's answer as it streams in. */
  askAi: (paths: string[], prompt: string, agent: string, onDelta?: (piece: string) => void) => Promise<AiAnswer>;
  /**
   * Run an AI command (`ai_suggest_names`, `ai_ask_folder`…) as a request
   * `cancelAi` can stop. `onDelta` gets streamed text, `onProgress` how many
   * of the items are done.
   */
  aiRun: <T>(cmd: string, args: Record<string, unknown>, opts?: AiRunOpts) => Promise<{ value: T } | { error: string }>;
  /** Stop the AI request in flight. */
  cancelAi: () => void;

  /** Sign in with ChatGPT. null until loaded. */
  chatgpt: ChatGptStatus | null;
  loadChatgpt: () => Promise<void>;
  /** `consent` asks again for plan usage after the user turned it down. */
  chatgptSignIn: (consent?: boolean) => Promise<void>;
  chatgptCancelSignIn: () => void;
  chatgptSignOut: () => Promise<void>;
  chatgptAckWelcome: () => Promise<void>;
  openChatgptUsage: () => void;
  runWorkflow: (paths: string[], steps: string[],
    onStep?: (step: string, status: 'run' | 'ok' | 'err', detail?: string) => void) => Promise<boolean>;
  pdfToImages: (path: string, format: string) => Promise<void>;
  imagesToPdf: (paths: string[]) => Promise<void>;
  imageConvert: (paths: string[], format: string, quality?: number, maxDim?: number) => Promise<void>;
  imageCompress: (paths: string[], targetKb: number) => Promise<void>;
  imageStrip: (paths: string[]) => Promise<void>;

  openDupes: (path: string) => Promise<void>;
  closeDupes: () => void;
  setDupeChecked: (checked: Set<string>) => void;
  trashDupes: () => Promise<void>;

  applyBatchRename: (pairs: [string, string][]) => Promise<RenameResult | null>;

  /** Permanently erase files (no undo — that's the point). Returns per-file errors. */
  secureDelete: (paths: string[], passes: number) => Promise<boolean>;

  /**
   * Journal tool outputs as a Create (so Cmd+Z trashes them), refresh, select
   * the first one and toast. `dirs` marks outputs that are folders.
   */
  recordOutputs: (paths: string[], toast: string, opts?: { dirs?: boolean }) => Promise<void>;
  /**
   * Invoke a backend tool that writes new file(s) and returns their path(s);
   * journals + toasts on success, toasts the error otherwise. `done` builds
   * the success toast. Returns the outputs, or null on failure.
   */
  toolRun: (
    cmd: string, args: Record<string, unknown>, verb: string,
    opts?: { dirs?: boolean; done?: (out: string[]) => string },
  ) => Promise<string[] | null>;
  /** Run one backend tool per path (one combined toast, errors collected). */
  toolRunEach: (
    paths: string[], cmd: string, args: (p: string) => Record<string, unknown>, verb: string,
  ) => Promise<string[]>;
}

export const createToolsSlice: SliceCreator<ToolsSlice> = (set, get) => {
  // Per store, so two panes' Size columns don't cancel each other's walks.
  /** Guards against a stale folder-sizes result landing on a newer directory. */
  let sizesSeq = 0;
  /**
   * The walk currently in flight for this pane — `dirs: null` means a full
   * walk, otherwise the set of child dirs being computed. Refresh must not
   * restart a walk that is already running: on a busy folder a re-issued call
   * cancels the in-flight one in the backend, and sizes would never land.
   */
  let walking: { path: string; dirs: Set<string> | null } | null = null;
  sizeResets.add(() => { sizesSeq = 0; walking = null; });
  const mediaTools: boolean | null = null;
  /** The id of the AI request in flight, for cancelAi. */
  let aiRequest: string | null = null;
  let chatgptListening = false;

  const runMedia = async (
    cmd: string, args: Record<string, unknown>, verb: string,
  ): Promise<boolean> => {
    try {
      const out: string | string[] = await invoke(cmd, args);
      const outs = Array.isArray(out) ? out : [out];
      await journalCreated(outs, `${verb} "${String(args.path).split('/').pop()}"`);
      return true;
    } catch (e) {
      // `verb` is past tense ("Trimmed"), so it can't introduce a failure.
      get().addToast(`Couldn't finish with "${String(args.path).split('/').pop()}": ${String(e)}`, 'error');
      return false;
    }
  };

  /** Journal the output files as a Create so Cmd+Z trashes them. */
  const journalCreated = async (
    paths: string[], toast: string, type: 'success' | 'info' = 'success', dirs = false,
  ) => {
    if (paths.length) {
      fire('journal_record', {
        op: { kind: 'create', items: paths.map(p => [p, dirs]) },
      });
      void get().refreshJournal();
    }
    await get().refresh();
    // Select the first output so the user sees the result.
    const first = paths[0];
    if (first && get().entries.some(e => e.path === first)) {
      set({ selected: new Set([first]), cursorPath: first, anchorPath: first });
    }
    get().addToast(toast, type);
  };

  /** Run a per-file tool across the selection; failures go to one toast. */
  const perFile = async (
    paths: string[],
    fn: (p: string) => Promise<string>,
    verb: string,
  ) => {
    const out: string[] = [];
    const errs: string[] = [];
    for (const p of paths) {
      try {
        out.push(await fn(p));
      } catch (e) {
        errs.push(`${p.split('/').pop()}: ${String(e)}`);
      }
    }
    if (out.length) {
      await journalCreated(out, `${verb} ${out.length} file${out.length !== 1 ? 's' : ''}`);
    }
    if (errs.length) get().addToast(errs.join('; '), 'error');
    return out;
  };

  return {
    recordOutputs: async (paths, toast, opts) => {
      await journalCreated(paths, toast, 'success', !!opts?.dirs);
    },

    toolRun: async (cmd, args, verb, opts) => {
      try {
        const res: string | string[] = await invoke(cmd, args);
        const outs = Array.isArray(res) ? res : [res];
        const name = typeof args.path === 'string' ? ` "${args.path.split('/').pop()}"` : '';
        await journalCreated(outs, opts?.done ? opts.done(outs) : `${verb}${name}`, 'success', !!opts?.dirs);
        return outs;
      } catch (e) {
        // `verb` is past tense ("Removed password from"), so it can't
        // introduce a failure: name the file instead.
        const file = typeof args.path === 'string' ? `“${args.path.split('/').pop()}”` : 'that';
        get().addToast(`Couldn't finish with ${file}: ${String(e)}`, 'error');
        return null;
      }
    },

    toolRunEach: (paths, cmd, args, verb) =>
      perFile(paths, p => invoke<string>(cmd, args(p)), verb),

    folderSizes: {},
    folderSizesFor: null,
    toolModal: null,
    dupesOpen: false,
    dupesScanning: false,
    dupesTrashing: false,
    dupeGroups: [],
    dupeChecked: new Set(),

    loadFolderSizes: async (path, opts) => {
      // Folder sizes only back the details view's Size column — in any other
      // view just stop whatever walk may still be running.
      if (get().viewMode !== 'details') {
        ++sizesSeq;
        // The cancelled walk can't satisfy a later request — forget it now
        // rather than when its rejection eventually arrives.
        walking = null;
        fire('cancel_folder_sizes', paneSlot(get().paneId));
        if (get().folderSizesFor !== path) {
          set({ folderSizes: {}, folderSizesFor: null });
        }
        return;
      }
      // Archives are virtual, and walking a server would be far too slow.
      if (!path || archiveSplit(path) || isRemote(path)) {
        ++sizesSeq;
        set({ folderSizes: {}, folderSizesFor: path });
        return;
      }
      const forced = !!opts?.force;
      // A walk still running for another folder means we just came back
      // here from it: walk afresh (which stops that one, so it can't land
      // here) rather than trust the sizes from before.
      const cameBack = walking !== null && walking.path !== path;
      let only: string[] | null = null;
      if (forced || cameBack || get().folderSizesFor !== path) {
        // A full walk for this folder is already running — let it finish.
        if (!forced && walking?.path === path && walking.dirs === null) return;
        // Been here before: show what it added up to then until the walk lands.
        const known = !forced && sizeMemory.get(path);
        if (known) {
          const live = new Set(get().entries.filter(e => e.is_dir).map(e => e.path));
          set({ folderSizes: Object.fromEntries(Object.entries(known).filter(([d]) => live.has(d))) });
        }
      } else {
        // Same folder (watcher/op refresh): drop sizes for dirs that vanished
        // and compute only the child dirs we're still missing.
        const dirs = get().entries.filter(e => e.is_dir).map(e => e.path);
        const live = new Set(dirs);
        const pruned = Object.fromEntries(
          Object.entries(get().folderSizes).filter(([k]) => live.has(k)));
        if (Object.keys(pruned).length !== Object.keys(get().folderSizes).length) {
          set({ folderSizes: pruned });
        }
        only = dirs.filter(p => !(p in get().folderSizes));
        if (!only.length) return;
        // An in-flight walk already covers everything we're missing.
        const w = walking;
        if (w?.path === path && (w.dirs === null || only.every(d => w.dirs?.has(d)))) {
          return;
        }
      }
      // seq is bumped only now: an early return above must not discard a
      // result that is still in flight.
      const seq = ++sizesSeq;
      const mine = { path, dirs: only ? new Set(only) : null };
      walking = mine;
      try {
        const pairs: [string, number][] = await invoke('folder_sizes', { path, only, ...paneSlot(get().paneId) });
        if (walking === mine) walking = null;
        if (seq !== sizesSeq) return;
        if (only) {
          set({ folderSizes: { ...get().folderSizes, ...Object.fromEntries(pairs) } });
          rememberSizes(path, get().folderSizes);
        } else {
          const sizes = Object.fromEntries(pairs);
          set({ folderSizes: sizes, folderSizesFor: path });
          rememberSizes(path, sizes);
          // Child dirs created while the walk ran are absent from its result —
          // one incremental pass picks them up (never loops: only after full).
          const missing = get().entries.filter(e => e.is_dir && !(e.path in sizes));
          if (missing.length) void get().loadFolderSizes(path);
        }
      } catch (e) {
        if (walking === mine) walking = null;
        // A cancelled walk just means a newer call owns the state.
        if (String(e) === 'cancelled') return;
        if (seq === sizesSeq) set({ folderSizes: {} });
      }
    },

    dropFolderSizesUnder: (paths) => {
      const sizes = get().folderSizes;
      const keep = Object.fromEntries(Object.entries(sizes)
        .filter(([d]) => !paths.some(p => p === d || p.startsWith(`${d}/`))));
      if (Object.keys(keep).length !== Object.keys(sizes).length) set({ folderSizes: keep });
    },

    openToolModal: (m) => set({ toolModal: m }),
    closeToolModal: () => set({ toolModal: null }),

    pdfMerge: async (paths) => {
      try {
        const out: string = await invoke('pdf_merge', { paths });
        await journalCreated([out], `Merged ${paths.length} PDFs`);
      } catch (e) {
        get().addToast(`Merge failed: ${String(e)}`, 'error');
      }
    },

    pdfExtract: async (path, ranges) => {
      try {
        const out: string = await invoke('pdf_extract', { path, ranges });
        await journalCreated([out], `Extracted pages to "${out.split('/').pop()}"`);
        return true;
      } catch (e) {
        get().addToast(`Extract failed: ${String(e)}`, 'error');
        return false;
      }
    },

    pdfRotate: async (path, degrees) => {
      try {
        const out: string = await invoke('pdf_rotate', { path, degrees });
        await journalCreated([out], `Rotated "${path.split('/').pop()}"`);
      } catch (e) {
        get().addToast(`Rotate failed: ${String(e)}`, 'error');
      }
    },

    pdfCompress: async (path, dpi, quality, targetKb) => {
      try {
        const r: CompressResult = await invoke('pdf_compress', {
          path, dpi, quality, targetKb: targetKb ?? null,
        });
        const msg = pdfCompressMessage(r, targetKb);
        if (!r.path) {
          // Backend discarded an output that came out larger. Keep the modal
          // open (return false) so a lower preset can be tried right away.
          get().addToast(msg, 'info');
          return false;
        }
        // Target mode keeps its best attempt even when it didn't shrink —
        // the user asked for a file — but says so instead of "success".
        await journalCreated([r.path], msg, r.after >= r.before ? 'info' : 'success');
        return true;
      } catch (e) {
        get().addToast(`Compress failed: ${String(e)}`, 'error');
        return false;
      }
    },

    pdfOrganize: async (path, order, rotations, insert) => {
      try {
        const out: string = await invoke('pdf_organize', {
          path,
          order,
          rotations,
          insertPath: insert?.path ?? null,
          insertAt: insert?.at ?? null,
          insertRanges: insert?.ranges ?? null,
        });
        await journalCreated([out], `Organized "${path.split('/').pop()}"`);
        return true;
      } catch (e) {
        get().addToast(`Organize failed: ${String(e)}`, 'error');
        return false;
      }
    },

    pdfRedact: async (path, terms, auto) => {
      try {
        const [out, n]: [string, number] = await invoke('pdf_redact', { path, terms, auto });
        await journalCreated([out], `Redacted ${n} area${n !== 1 ? 's' : ''} in "${path.split('/').pop()}"`);
        return true;
      } catch (e) {
        get().addToast(`Redact failed: ${String(e)}`, 'error');
        return false;
      }
    },

    convertToPdf: async (paths) => {
      try {
        const results = await convertToPdf(paths);
        const outPaths = results.map(r => r.output).filter((p): p is string => !!p);
        if (outPaths.length) {
          await journalCreated(outPaths, `Converted ${outPaths.length} file${outPaths.length !== 1 ? 's' : ''} to PDF`);
        }
        for (const r of results) {
          if (r.error) get().addToast(`${r.source.split('/').pop()}: ${r.error}`, 'error');
          else if (r.warning) get().addToast(`${r.source.split('/').pop()}: ${r.warning}`, 'info');
        }
      } catch (e) {
        get().addToast(`Convert to PDF failed: ${String(e)}`, 'error');
      }
    },

    ocrExtract: async (path) => {
      try {
        const text: string = await invoke('ocr_extract', { path });
        if (!text.trim()) {
          get().addToast('No text found', 'info');
          return;
        }
        set({ toolModal: { kind: 'ocrText', path, text } });
      } catch (e) {
        get().addToast(`OCR failed: ${String(e)}`, 'error');
      }
    },

    ocrSearchable: async (path) => {
      try {
        const out: string = await invoke('ocr_searchable_pdf', { path });
        await journalCreated([out], `Made "${path.split('/').pop()}" searchable`);
        return true;
      } catch (e) {
        get().addToast(`Searchable PDF failed: ${String(e)}`, 'error');
        return false;
      }
    },

    removeBackground: async (path) => {
      try {
        const out: string = await invoke('image_remove_background', { path });
        await journalCreated([out], `Removed background from "${path.split('/').pop()}"`);
        return true;
      } catch (e) {
        get().addToast(`Background removal failed: ${String(e)}`, 'error');
        return false;
      }
    },

    mediaTools,
    ensureMediaTools: async () => {
      if (get().mediaTools !== null) return;
      try {
        const ok: boolean = await invoke('media_tools_available');
        set({ mediaTools: ok });
      } catch {
        set({ mediaTools: false });
      }
    },

    mediaConvert: (path, format) =>
      runMedia('media_convert', { path, format }, `Converted to ${format}`),
    mediaCompress: (path, crf) =>
      runMedia('media_compress', { path, crf }, 'Compressed'),
    mediaTrim: (path, start, end) =>
      runMedia('media_trim', { path, start, end }, 'Trimmed'),
    mediaExtractAudio: (path, format) =>
      runMedia('media_extract_audio', { path, format }, `Extracted ${format.toUpperCase()}`),
    videoToGif: (path, fps, width) =>
      runMedia('video_to_gif', { path, fps, width }, 'Created GIF'),
    videoExtractFrames: (path, at, every) =>
      runMedia('video_extract_frames', { path, atSecs: at, everySecs: every }, 'Extracted frame'),

    sanitizeFile: async (path) => {
      try {
        const out: string = await invoke('sanitize_file', { path });
        await journalCreated([out], `Sanitized "${path.split('/').pop()}"`);
        return true;
      } catch (e) {
        get().addToast(`Sanitize failed: ${String(e)}`, 'error');
        return false;
      }
    },

    shareFiles: async (paths, service) => {
      try {
        await invoke('share_files', { paths, service });
        const label = { airdrop: 'AirDrop', mail: 'Mail', messages: 'Messages', readinglist: 'Reading List' }[service] ?? service;
        get().addToast(`Shared via ${label}`, 'success');
      } catch (e) {
        get().addToast(`Share failed: ${String(e)}`, 'error');
      }
    },

    aiAgents: null,
    ensureAiAgents: async (force) => {
      if (!force && get().aiAgents !== null) return;
      try {
        set({ aiAgents: await invoke('ai_agents') });
      } catch {
        set({ aiAgents: [] });
      }
    },

    askAi: async (paths, prompt, agent, onDelta) => {
      const res = await get().aiRun<string>('ai_ask', { paths, prompt, agent }, { onDelta });
      return 'value' in res ? { text: res.value } : res;
    },
    aiRun: async <T,>(cmd: string, args: Record<string, unknown>, opts?: AiRunOpts) => {
      const id = `ai-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      aiRequest = id;
      const { onDelta, onProgress } = opts ?? {};
      const unlisten = await Promise.all([
        onDelta ? listen<{ id: string; text: string }>('ai:delta', e => { if (e.payload.id === id) onDelta(e.payload.text); }) : null,
        onProgress ? listen<{ id: string; done: number; total: number }>('ai:progress', e => {
          if (e.payload.id === id) onProgress(e.payload.done, e.payload.total);
        }) : null,
      ]);
      try {
        return { value: await invoke<T>(cmd, { ...args, id }) };
      } catch (e) {
        const error = String(e);
        // The Rust side already dropped the dead session; refresh what we show.
        if (error.startsWith('CHATGPT_SIGNED_OUT')) void get().loadChatgpt();
        return { error };
      } finally {
        for (const u of unlisten) u?.();
        if (aiRequest === id) aiRequest = null;
      }
    },
    cancelAi: () => {
      if (aiRequest) void invoke('ai_cancel', { id: aiRequest });
    },

    chatgpt: null,
    loadChatgpt: async () => {
      if (!chatgptListening) {
        chatgptListening = true;
        // Every window (tool windows have their own store) follows sign-in changes.
        void listen<ChatGptStatus>('chatgpt:status', e => {
          set({ chatgpt: e.payload });
          void get().ensureAiAgents(true);
        });
      }
      try {
        set({ chatgpt: await invoke<ChatGptStatus>('chatgpt_status') });
      } catch {
        set({ chatgpt: null });
      }
    },
    chatgptSignIn: async (consent) => {
      try {
        set({ chatgpt: await invoke<ChatGptStatus>('chatgpt_sign_in', { consent: !!consent }) });
        void get().ensureAiAgents(true);
      } catch (e) {
        if (String(e) !== 'CANCELLED') get().addToast(String(e), 'error');
      }
    },
    chatgptCancelSignIn: () => { void invoke('chatgpt_cancel_sign_in'); },
    chatgptSignOut: async () => {
      try {
        const confirmed = await invoke<boolean>('chatgpt_sign_out');
        get().addToast(confirmed
          ? 'Signed out of ChatGPT'
          : "Signed out here, but OpenAI didn't confirm it. You can also disconnect this app in ChatGPT's settings.",
        confirmed ? 'success' : 'info');
      } catch (e) {
        get().addToast(`Couldn't sign out: ${String(e)}`, 'error');
      }
    },
    chatgptAckWelcome: async () => { await invoke('chatgpt_ack_welcome').catch(() => {}); },
    openChatgptUsage: () => {
      invoke('chatgpt_open_usage').catch(e => get().addToast(String(e), 'error'));
    },

    /** Run a chain of tool steps; each step consumes the file set and
     *  produces new outputs (later steps see the *original* selection —
     *  chains are fans, not pipes, since e.g. sanitize+to-pdf on the same
     *  source is the common case). */
    runWorkflow: async (paths, steps, onStep) => {
      // A pipeline: each step works on what the previous one made. Files made
      // along the way are moved to the Trash at the end, so only the results stay.
      let cur = paths;
      const made: string[] = [];
      let ok = true;
      for (const step of wfOrder(steps)) {
        onStep?.(step, 'run');
        try {
          const next: string[] = [];
          const each = async (fn: (p: string) => Promise<string>) => {
            for (const p of cur) next.push(wfPassThrough(step, p) ? p : await fn(p));
          };
          switch (step) {
            case 'ocr': await each(p => invoke<string>('ocr_searchable_pdf', { path: p })); break;
            case 'pdfCompress': await each(p => invoke<string>('pdf_compress', { path: p, dpi: 120, quality: 0.6, targetKb: null })); break;
            case 'stripMeta': await each(p => invoke<string>('image_strip_metadata', { path: p })); break;
            case 'sanitize': await each(p => invoke<string>('sanitize_file', { path: p })); break;
            case 'toJpg': await each(p => invoke<string>('image_convert', { path: p, format: 'jpeg', quality: 85, maxDim: null })); break;
            case 'toPng': await each(p => invoke<string>('image_convert', { path: p, format: 'png', quality: null, maxDim: null })); break;
            case 'toPdf': {
              const todo = cur.filter(p => !wfPassThrough(step, p));
              const rs = todo.length ? await convertToPdf(todo) : [];
              made.push(...rs.flatMap(r => (r.output ? [r.output] : [])));
              const failed = rs.find(r => r.error);
              if (failed) throw new Error(failed.error ?? 'conversion failed');
              let k = 0;
              for (const p of cur) next.push(wfPassThrough(step, p) ? p : rs[k++].output as string);
              break;
            }
            case 'zip':
              next.push(await invoke<string>('compress_items', { paths: cur, destDir: dirname(cur[0]), level: 6, password: null }));
              break;
            default:
              throw new Error(`unknown step "${step}"`);
          }
          if (step !== 'toPdf') made.push(...next.filter(p => !cur.includes(p)));
          cur = next;
          onStep?.(step, 'ok');
        } catch (e) {
          onStep?.(step, 'err', String(e));
          ok = false;
          break; // later steps need this one's results
        }
      }
      const finals = ok ? cur.filter(p => !paths.includes(p)) : made;
      const between = ok ? made.filter(p => !finals.includes(p)) : [];
      if (between.length) await invoke('trash_items', { paths: between }).catch(() => {});
      await journalCreated(finals, ok
        ? `Workflow done: ${finals.length === 1 ? `"${finals[0].split('/').pop()}"` : `${finals.length} new files`}`
        : 'The workflow stopped at a step that failed. What it made so far is kept.', ok ? 'success' : 'info');
      return ok;
    },

    pdfToImages: async (path, format) => {
      try {
        const out: string[] = await invoke('pdf_to_images', { path, format });
        await journalCreated(out, `Wrote ${out.length} image${out.length !== 1 ? 's' : ''}`);
      } catch (e) {
        get().addToast(`PDF to images failed: ${String(e)}`, 'error');
      }
    },

    imagesToPdf: async (paths) => {
      try {
        const out: string = await invoke('images_to_pdf', { paths });
        await journalCreated([out], `Combined ${paths.length} images into a PDF`);
      } catch (e) {
        get().addToast(`Images to PDF failed: ${String(e)}`, 'error');
      }
    },

    imageConvert: async (paths, format, quality, maxDim) => {
      await perFile(
        paths,
        p => invoke<string>('image_convert', { path: p, format, quality, maxDim }),
        'Converted',
      );
    },

    imageCompress: async (paths, targetKb) => {
      await perFile(
        paths,
        p => invoke<string>('image_compress', { path: p, targetKb }),
        `Compressed under ${targetKb} KB:`,
      );
    },

    imageStrip: async (paths) => {
      await perFile(
        paths,
        p => invoke<string>('image_strip_metadata', { path: p }),
        'Stripped metadata from',
      );
    },

    openDupes: async (path) => {
      set({ dupesOpen: true, dupesScanning: true, dupeGroups: [], dupeChecked: new Set() });
      try {
        const groups: DuplicateGroup[] = await invoke('find_duplicates', { path });
        // Nothing is ticked for the Trash until the user says so ("Keep one
        // of each" ticks every extra copy in one click).
        set({ dupeGroups: groups, dupesScanning: false, dupeChecked: new Set() });
        if (!groups.length) get().addToast('No duplicates found', 'info');
      } catch (e) {
        set({ dupesScanning: false });
        get().addToast(`Scan failed: ${String(e)}`, 'error');
      }
    },

    closeDupes: () => set({ dupesOpen: false, dupeGroups: [], dupeChecked: new Set() }),

    setDupeChecked: (checked) => set({ dupeChecked: checked }),

    trashDupes: async () => {
      const { dupeChecked, dupesTrashing } = get();
      const paths = [...dupeChecked];
      if (!paths.length || dupesTrashing) return;
      set({ dupesTrashing: true });
      try {
        const trashed: [string, string][] = await invoke('trash_items', { paths });
        if (trashed.length) {
          fire('journal_record', { op: { kind: 'trash', items: trashed } });
          void get().refreshJournal();
        }
        const trashedSet = new Set(trashed.map(([o]) => o));
        get().dropFolderSizesUnder([...trashedSet]);
        const groups = get().dupeGroups
          .map(g => ({ ...g, paths: g.paths.filter(p => !trashedSet.has(p)) }))
          .filter(g => g.paths.length > 1);
        set(s => ({
          dupeGroups: groups,
          dupeChecked: new Set([...s.dupeChecked].filter(p => !trashedSet.has(p))),
        }));
        // Nothing left to clean up: the job is done, so the window goes away
        // instead of sitting there with a dead Move to Trash button.
        if (!groups.length) get().closeDupes();
        await get().refresh();
        const failed = paths.length - trashed.length;
        get().addToast(
          `Moved ${trashed.length} duplicate${trashed.length !== 1 ? 's' : ''} to Trash` +
            (failed ? ` · ${failed} couldn't be moved` : ''),
          failed ? 'error' : 'success',
        );
      } catch (e) {
        get().addToast(`Delete failed: ${String(e)}`, 'error');
      } finally {
        set({ dupesTrashing: false });
      }
    },

    applyBatchRename: async (pairs) => {
      try {
        const res: RenameResult = await invoke('apply_renames', { pairs });
        if (res.renamed.length) {
          fire('journal_record', { op: { kind: 'renameBatch', pairs: res.renamed } });
          void get().refreshJournal();
        }
        await get().refresh();
        if (res.failed.length) {
          get().addToast(
            res.failed.map(f => `${f.path.split('/').pop()}: ${f.error}`).join('; '),
            'error',
          );
        }
        return res;
      } catch (e) {
        get().addToast(`Rename failed: ${String(e)}`, 'error');
        return null;
      }
    },

    secureDelete: async (paths, passes) => {
      try {
        const results: [string, string | null][] = await invoke('secure_delete', { paths, passes });
        const errs = results.filter(([, e]) => e);
        const ok = results.length - errs.length;
        get().dropFolderSizesUnder(paths);
        await get().refresh();
        if (ok) get().addToast(`Securely deleted ${ok} file${ok !== 1 ? 's' : ''}`, 'success');
        if (errs.length) {
          get().addToast(errs.map(([p, e]) => `${p.split('/').pop()}: ${e}`).join('; '), 'error');
        }
        return errs.length === 0;
      } catch (e) {
        get().addToast(`Secure delete failed: ${String(e)}`, 'error');
        return false;
      }
    },
  };
};
