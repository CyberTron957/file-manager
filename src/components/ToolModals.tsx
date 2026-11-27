import { ConnectServerModal, ConfirmDeleteModal } from './tools/ConnectServer';
import { useEffect, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { listen } from '@tauri-apps/api/event';
import { useAppStore } from '../store';
import { TOOL_WINDOWS, toolShowFor, type ToolSelect, type ToolToast } from '../toolWindows';
import type { RuleActivity, ToolModal } from '../types';
import { ImageEditor } from './tools/ImageEditor';
import { ImageToolsModal, QrNewModal, QrReadModal, StitchModal } from './tools/ImageTools';
import { JoinModal } from './tools/MediaExtras';
import { DataPreviewModal, ReplaceModal, TextEncodingModal, TextStatsModal, ValidateModal } from './tools/DataTools';
import { CompareFoldersModal, EncryptDmgModal, FileDatesModal, LargeOldModal, OrganizeModal, SpaceUsageModal, SplitFileModal, useCopyPathShortcut } from './tools/FileTools';
import { PdfEditor } from './tools/PdfEditor';
import { MediaToolsModal } from './tools/MediaTools';
import { PdfCompressModal, PdfCropModal, PdfExtractModal, PdfFormModal, PdfImagesModal, PdfPasswordModal, PdfSignModal, PdfSplitModal, PdfStampModal } from './tools/PdfTools';
import { PrintModal } from './tools/PrintModal';
import { SettingsModal } from './tools/SettingsModal';
import { AiModal, AutoTagModal, FolderRulesModal, activityText } from './tools/AiTools';
import {
  ArchiveInfoModal, BatchRenameModal, ChecksumsModal, CompareModal, CompressModal, DuplicatesModal, FindModal, MetaModal,
  OcrTextModal, PdfRedactModal, SecureDeleteModal, ConfirmTrashModal, ToPdfModal, TranscribeModal, WorkflowModal,
} from './tools/GeneralTools';

/**
 * The open tool dialog. In the app each one opens in a window of its own
 * (see toolWindows.ts): the file window hands it over and listens for what
 * it changes. Without windows (tests, the browser shim) it shows here.
 */
export function ToolModals() {
  const toolModal = useAppStore(s => s.toolModal);
  const closeToolModal = useAppStore(s => s.closeToolModal);
  useCopyPathShortcut();
  useToolWindowHost(toolModal);
  useFolderRulesToasts();
  if (!toolModal || TOOL_WINDOWS) return null;
  return <ToolModalView modal={toolModal} onClose={closeToolModal} />;
}

/**
 * Tell the user when Folder Rules sorted a new file, or has one to ask
 * about. Only the focused window says so, so several windows don't all toast.
 */
function useFolderRulesToasts() {
  useEffect(() => {
    if (!TOOL_WINDOWS) return;
    const un = listen<RuleActivity[]>('rules:activity', e => {
      if (!document.hasFocus()) return;
      const s = useAppStore.getState();
      const done = e.payload.filter(a => a.status === 'done');
      const asks = e.payload.filter(a => a.status === 'suggested');
      if (done.length) {
        s.addToast(`Folder Rules: ${activityText(done[0])}${done.length > 1 ? ` and ${done.length - 1} more` : ''}`, 'success');
      }
      if (asks.length) {
        const folder = asks[0].dir.split('/').pop();
        s.addToast(`Folder Rules: ${asks.length === 1 ? `${activityText(asks[0])} Open Folder Rules for “${folder}” to do it.` : `${asks.length} new files in “${folder}” fit your rules. Open Folder Rules to review them.`}`, 'info');
      }
      if (e.payload.some(a => a.dir === s.currentPath || (a.to && a.to.startsWith(`${s.currentPath}/`)))) void s.refresh();
    });
    return () => { void un.then(f => f()); };
  }, []);
}

/** Opens tool dialogs in their own windows, and carries out what they send back. */
function useToolWindowHost(toolModal: ToolModal | null) {
  const sent = useRef<ToolModal | null>(null);
  useEffect(() => {
    if (!TOOL_WINDOWS || !toolModal || sent.current === toolModal) return;
    sent.current = toolModal;
    const parent = getCurrentWebviewWindow().label;
    const show = toolShowFor(toolModal, parent);
    useAppStore.getState().closeToolModal();
    invoke('tool_window_open', { parent, payload: JSON.stringify(show) }).catch(e => {
      useAppStore.getState().addToast(`Couldn't open the tool: ${String(e)}`, 'error');
    });
  }, [toolModal]);

  useEffect(() => {
    if (!TOOL_WINDOWS) return;
    const win = getCurrentWebviewWindow();
    // Selecting waits for the refresh before it, so the new files are listed.
    let settled: Promise<unknown> = Promise.resolve();
    const unlisten = [
      win.listen('tool:refresh', () => {
        const s = useAppStore.getState();
        settled = Promise.all([s.refresh(), s.refreshJournal()]).catch(() => {});
      }),
      win.listen<ToolSelect>('tool:select', e => {
        const { dir, paths, cursor } = e.payload;
        settled = settled.then(async () => {
          const s = useAppStore.getState();
          if (dir && dir !== s.currentPath) {
            if (!(await s.navigate(dir))) return;
          } else if (paths.some(p => !s.entries.some(x => x.path === p))) {
            await s.refresh();
          }
          useAppStore.setState({ selected: new Set(paths), cursorPath: cursor, anchorPath: cursor });
        }).catch(() => {});
      }),
      win.listen<ToolToast[]>('tool:toasts', e => {
        for (const t of e.payload) useAppStore.getState().addToast(t.message, t.type);
      }),
    ];
    // A tool window made ahead of time, so the first tool opens at once.
    const t = setTimeout(() => { void invoke('tool_window_prewarm').catch(() => {}); }, 4000);
    return () => {
      clearTimeout(t);
      for (const u of unlisten) void u.then(f => f());
    };
  }, []);
}

/** Duplicates: scans `dir` on opening; closes with its dialog. */
function DupesTool({ dir, onClose }: { dir: string; onClose: () => void }) {
  const open = useAppStore(s => s.dupesOpen);
  const scanned = useRef<string | null>(null);
  const shown = useRef(false);
  useEffect(() => {
    if (scanned.current === dir) return;
    scanned.current = dir;
    void useAppStore.getState().openDupes(dir);
  }, [dir]);
  useEffect(() => {
    if (open) shown.current = true;
    else if (shown.current) onClose();
  }, [open, onClose]);
  return <DuplicatesModal />;
}

/** One tool dialog. */
export function ToolModalView({ modal: toolModal, onClose: closeToolModal }: { modal: ToolModal; onClose: () => void }) {
  switch (toolModal.kind) {
    case 'settings': return <SettingsModal initial={toolModal.tab} onClose={closeToolModal} />;
    case 'rename': return <BatchRenameModal paths={toolModal.paths} initial={toolModal.mode} onClose={closeToolModal} />;
    case 'image': return <ImageToolsModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'pdfExtract': return <PdfExtractModal path={toolModal.path} onClose={closeToolModal} />;
    case 'pdfCompress': return <PdfCompressModal path={toolModal.path} onClose={closeToolModal} />;
    case 'checksums': return <ChecksumsModal path={toolModal.path} onClose={closeToolModal} />;
    case 'secureDelete': return <SecureDeleteModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'confirmTrash': return <ConfirmTrashModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'confirmDelete': return <ConfirmDeleteModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'connectServer': return <ConnectServerModal edit={toolModal.edit} error={toolModal.error} onClose={closeToolModal} />;
    case 'print': return <PrintModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'compress': return <CompressModal paths={toolModal.paths} submit={toolModal.submit} onClose={closeToolModal} />;
    case 'archiveInfo': return <ArchiveInfoModal path={toolModal.path} onClose={closeToolModal} />;
    case 'pdfOrganize': return <PdfEditor paths={[toolModal.path]} onClose={closeToolModal} />;
    case 'pdfEditor': return <PdfEditor paths={toolModal.paths} onClose={closeToolModal} />;
    case 'pdfRedact': return <PdfRedactModal path={toolModal.path} onClose={closeToolModal} />;
    case 'compare': return <CompareModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'toPdf': return <ToPdfModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'ocrText': return <OcrTextModal path={toolModal.path} text={toolModal.text} onClose={closeToolModal} />;
    case 'media': return <MediaToolsModal path={toolModal.path} onClose={closeToolModal} />;
    case 'meta': return <MetaModal path={toolModal.path} onClose={closeToolModal} />;
    case 'ai': return <AiModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'autoTag': return <AutoTagModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'askFolder': return <AiModal paths={[toolModal.dir]} folder project={toolModal.project} onClose={closeToolModal} />;
    case 'folderRules': return <FolderRulesModal dir={toolModal.dir} onClose={closeToolModal} />;
    case 'workflow': return <WorkflowModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'find': return <FindModal dir={toolModal.dir} initial={toolModal.mode} query={toolModal.query} onClose={closeToolModal} />;
    case 'transcribe': return <TranscribeModal path={toolModal.path} onClose={closeToolModal} />;
    case 'imageEdit': return <ImageEditor path={toolModal.path} onClose={closeToolModal} />;
    case 'stitch': return <StitchModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'qrNew': return <QrNewModal dir={toolModal.dir} onClose={closeToolModal} />;
    case 'qrRead': return <QrReadModal path={toolModal.path} codes={toolModal.codes} onClose={closeToolModal} />;
    case 'pdfSplit': return <PdfSplitModal path={toolModal.path} onClose={closeToolModal} />;
    case 'pdfPassword': return <PdfPasswordModal path={toolModal.path} onClose={closeToolModal} />;
    case 'pdfStamp': return <PdfStampModal path={toolModal.path} initial={toolModal.mode} onClose={closeToolModal} />;
    case 'pdfSign': return <PdfSignModal path={toolModal.path} onClose={closeToolModal} />;
    case 'pdfImages': return <PdfImagesModal path={toolModal.path} onClose={closeToolModal} />;
    case 'pdfCrop': return <PdfCropModal path={toolModal.path} onClose={closeToolModal} />;
    case 'pdfForm': return <PdfFormModal path={toolModal.path} onClose={closeToolModal} />;
    case 'join': return <JoinModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'dataPreview': return <DataPreviewModal path={toolModal.path} onClose={closeToolModal} />;
    case 'validate': return <ValidateModal path={toolModal.path} onClose={closeToolModal} />;
    case 'textStats': return <TextStatsModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'textEncoding': return <TextEncodingModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'replace': return <ReplaceModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'spaceUsage': return <SpaceUsageModal dir={toolModal.dir} onClose={closeToolModal} />;
    case 'largeOld': return <LargeOldModal dir={toolModal.dir} onClose={closeToolModal} />;
    case 'organize': return <OrganizeModal dir={toolModal.dir} initial={toolModal.mode} onClose={closeToolModal} />;
    case 'compareFolders': return <CompareFoldersModal left={toolModal.left} right={toolModal.right} onClose={closeToolModal} />;
    case 'splitFile': return <SplitFileModal path={toolModal.path} onClose={closeToolModal} />;
    case 'fileDates': return <FileDatesModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'encryptDmg': return <EncryptDmgModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'dupes': return <DupesTool dir={toolModal.dir} onClose={closeToolModal} />;
  }
}
