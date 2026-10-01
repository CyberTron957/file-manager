import { invoke } from '@tauri-apps/api/core';
import type { DuplicateGroup, RenameResult, ToolModal } from '../../types';
import type { SliceCreator } from '../types';
import { archiveSplit } from '../../utils';

/** Guards against a stale folder-sizes result landing on a newer directory. */
let sizesSeq = 0;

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
  dupeGroups: DuplicateGroup[];
  dupeChecked: Set<string>;

  loadFolderSizes: (path: string) => Promise<void>;
  openToolModal: (m: ToolModal) => void;
  closeToolModal: () => void;

  pdfMerge: (paths: string[]) => Promise<void>;
  pdfExtract: (path: string, ranges: string) => Promise<boolean>;
  pdfRotate: (path: string, degrees: number) => Promise<void>;
  pdfCompress: (path: string, dpi: number, quality: number) => Promise<boolean>;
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
}

export const createToolsSlice: SliceCreator<ToolsSlice> = (set, get) => {
  /** Journal the output files as a Create so Cmd+Z trashes them. */
  const journalCreated = async (paths: string[], toast: string) => {
    if (paths.length) {
      fire('journal_record', {
        op: { kind: 'create', items: paths.map(p => [p, false]) },
      });
      void get().refreshJournal();
    }
    await get().refresh();
    // Select the first output so the user sees the result.
    const first = paths[0];
    if (first && get().entries.some(e => e.path === first)) {
      set({ selected: new Set([first]), cursorPath: first, anchorPath: first });
    }
    get().addToast(toast, 'success');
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
    folderSizes: {},
    folderSizesFor: null,
    toolModal: null,
    dupesOpen: false,
    dupesScanning: false,
    dupeGroups: [],
    dupeChecked: new Set(),

    loadFolderSizes: async (path) => {
      const seq = ++sizesSeq;
      // Archives are virtual — no real subtree to measure.
      if (!path || archiveSplit(path)) {
        set({ folderSizes: {}, folderSizesFor: path });
        return;
      }
      try {
        const pairs: [string, number][] = await invoke('folder_sizes', { path });
        if (seq !== sizesSeq) return;
        set({ folderSizes: Object.fromEntries(pairs), folderSizesFor: path });
      } catch {
        if (seq === sizesSeq) set({ folderSizes: {} });
      }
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

    pdfCompress: async (path, dpi, quality) => {
      try {
        const out: string = await invoke('pdf_compress', { path, dpi, quality });
        await journalCreated([out], `Compressed "${path.split('/').pop()}"`);
        return true;
      } catch (e) {
        get().addToast(`Compress failed: ${String(e)}`, 'error');
        return false;
      }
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
        // Default-check every copy after the first in each group — the
        // "keep one" workflow is what everyone wants.
        const checked = new Set<string>();
        for (const g of groups) for (const p of g.paths.slice(1)) checked.add(p);
        set({ dupeGroups: groups, dupesScanning: false, dupeChecked: checked });
        if (!groups.length) get().addToast('No duplicates found', 'info');
      } catch (e) {
        set({ dupesScanning: false });
        get().addToast(`Scan failed: ${String(e)}`, 'error');
      }
    },

    closeDupes: () => set({ dupesOpen: false, dupeGroups: [], dupeChecked: new Set() }),

    setDupeChecked: (checked) => set({ dupeChecked: checked }),

    trashDupes: async () => {
      const { dupeChecked } = get();
      const paths = [...dupeChecked];
      if (!paths.length) return;
      try {
        const trashed: [string, string][] = await invoke('trash_items', { paths });
        if (trashed.length) {
          fire('journal_record', { op: { kind: 'trash', items: trashed } });
          void get().refreshJournal();
        }
        const trashedSet = new Set(trashed.map(([o]) => o));
        set(s => ({
          dupeGroups: s.dupeGroups
            .map(g => ({ ...g, paths: g.paths.filter(p => !trashedSet.has(p)) }))
            .filter(g => g.paths.length > 1),
          dupeChecked: new Set([...s.dupeChecked].filter(p => !trashedSet.has(p))),
        }));
        await get().refresh();
        get().addToast(`Moved ${trashed.length} duplicate${trashed.length !== 1 ? 's' : ''} to Trash`, 'success');
      } catch (e) {
        get().addToast(`Delete failed: ${String(e)}`, 'error');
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
