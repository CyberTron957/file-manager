import { useAppStore } from '../store';
import { ImageEditor } from './tools/ImageEditor';
import { ImageToolsModal, QrNewModal, QrReadModal, StitchModal } from './tools/ImageTools';
import { JoinModal } from './tools/MediaExtras';
import { DataPreviewModal, ReplaceModal, TextEncodingModal, TextStatsModal, ValidateModal } from './tools/DataTools';
import { CompareFoldersModal, EncryptDmgModal, FileDatesModal, LargeOldModal, OrganizeModal, SpaceUsageModal, SplitFileModal, useCopyPathShortcut } from './tools/FileTools';
import { PdfEditor } from './tools/PdfEditor';
import { MediaToolsModal } from './tools/MediaTools';
import { PdfCompressModal, PdfCropModal, PdfExtractModal, PdfFormModal, PdfImagesModal, PdfPasswordModal, PdfSignModal, PdfSplitModal, PdfStampModal } from './tools/PdfTools';
import { PrintModal } from './tools/PrintModal';
import {
  AiModal, ArchiveInfoModal, BatchRenameModal, ChecksumsModal, CompareModal, CompressModal, FindModal, MetaModal,
  OcrTextModal, PdfRedactModal, SecureDeleteModal, ToPdfModal, TranscribeModal, WorkflowModal,
} from './tools/GeneralTools';

export { DuplicatesModal } from './tools/GeneralTools';

export function ToolModals() {
  const toolModal = useAppStore(s => s.toolModal);
  const closeToolModal = useAppStore(s => s.closeToolModal);
  useCopyPathShortcut();
  if (!toolModal) return null;
  switch (toolModal.kind) {
    case 'rename': return <BatchRenameModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'image': return <ImageToolsModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'pdfExtract': return <PdfExtractModal path={toolModal.path} onClose={closeToolModal} />;
    case 'pdfCompress': return <PdfCompressModal path={toolModal.path} onClose={closeToolModal} />;
    case 'checksums': return <ChecksumsModal path={toolModal.path} onClose={closeToolModal} />;
    case 'secureDelete': return <SecureDeleteModal paths={toolModal.paths} onClose={closeToolModal} />;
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
    case 'workflow': return <WorkflowModal paths={toolModal.paths} onClose={closeToolModal} />;
    case 'find': return <FindModal dir={toolModal.dir} onClose={closeToolModal} />;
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
  }
}
