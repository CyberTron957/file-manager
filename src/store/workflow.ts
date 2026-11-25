/**
 * Workflow steps run as a pipeline: each step works on what the step before
 * it made, and ZIP (when ticked) always runs last to bundle the results.
 * These helpers are shared by the store (which runs it) and the dialog
 * (whose footer names the file that will come out).
 */

export type WfStepId = 'ocr' | 'pdfCompress' | 'toPdf' | 'toJpg' | 'toPng' | 'stripMeta' | 'sanitize' | 'zip';

const base = (p: string) => p.split('/').filter(Boolean).pop() ?? p;
const extOf = (p: string) => { const b = base(p); const i = b.lastIndexOf('.'); return i > 0 ? b.slice(i + 1).toLowerCase() : ''; };
const stemOf = (p: string) => { const b = base(p); const i = b.lastIndexOf('.'); return i > 0 ? b.slice(0, i) : b; };
const rawExt = (p: string) => { const b = base(p); const i = b.lastIndexOf('.'); return i > 0 ? b.slice(i + 1) : ''; };

/** True when a step has nothing to do for this file because it's already in that format. */
export function wfPassThrough(step: string, path: string): boolean {
  const e = extOf(path);
  return (step === 'toPdf' && e === 'pdf')
    || (step === 'toJpg' && (e === 'jpg' || e === 'jpeg'))
    || (step === 'toPng' && e === 'png');
}

/** The name a step writes for one file, before any "copy" de-duplication (see the Rust commands). */
export function wfStepName(step: string, path: string): string {
  if (wfPassThrough(step, path)) return base(path);
  const stem = stemOf(path);
  switch (step) {
    case 'ocr': return `${stem} searchable.pdf`;
    case 'pdfCompress': return `${stem} compressed.pdf`;
    case 'toPdf': return `${stem}.pdf`;
    case 'toJpg': return `${stem}.jpg`;
    case 'toPng': return `${stem}.png`;
    case 'stripMeta':
    case 'sanitize': return `${stem} clean.${rawExt(path) || 'jpg'}`;
    default: return base(path);
  }
}

/** The archive name compress_items picks for these files. */
export function wfZipName(paths: string[]): string {
  return `${paths.length === 1 ? stemOf(paths[0]) : 'Archive'}.zip`;
}

/** Picked order with ZIP moved to the end, since it bundles what the other steps made. */
export function wfOrder(order: string[]): string[] {
  return order.includes('zip') ? [...order.filter(s => s !== 'zip'), 'zip'] : order;
}
