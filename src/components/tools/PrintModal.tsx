import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../../store';
import { isMarkdown, markdownHtml } from '../../markdown';
import { Modal, ModeTabs, OutName, Stepper, basename, dirname } from './Modal';
import { loadThumb } from './PdfPages';
import { parsePages } from './pages';
import {
  DEFAULT_OPTS, PAPERS, flipEdge, layoutSheets, padForDuplex, paperCount, pickSides,
  type Layout, type LayoutOpts, type Orientation, type PageRef, type Placed, type Sheet,
} from './printLayout';

/**
 * Print: pick a printer (or Save as PDF), see every sheet before it
 * prints, and get the things the system dialog hides or lacks — handouts
 * with note lines, booklets, several pages a sheet, two-sided printing by
 * hand for printers that can't flip paper, ink levels and draft quality.
 */

interface Ink { name: string; level: number; color: string; low: number }
interface Printer {
  name: string; label: string; is_default: boolean; state: string; problems: string[]; accepting: boolean;
  duplex: boolean; color: boolean; papers: string[]; paper: string | null; qualities: string[]; inks: Ink[];
}
interface Source { path: string; pdf: string | null; sizes: [number, number][]; warning: string | null; error: string | null }

const TO_PDF = '\u0000pdf';
export const PREFS = 'fm.print.v1';
type Sides = 'off' | 'on' | 'hand';
type Prefs = { printer?: string; paper?: string; gray?: boolean; quality?: string; sides?: Sides };

function loadPrefs(): Prefs {
  try { return JSON.parse(localStorage.getItem(PREFS) ?? '{}') as Prefs; } catch { return {}; }
}
function savePrefs(p: Prefs) {
  try { localStorage.setItem(PREFS, JSON.stringify(p)); } catch { /* private mode: just don't remember */ }
}

/** Extensions Print offers for (what print_sources can turn into pages). */
export const PRINTABLE_EXTS = new Set([
  'pdf', 'png', 'jpg', 'jpeg', 'gif', 'bmp', 'tiff', 'tif', 'heic', 'heif', 'webp',
  'txt', 'md', 'markdown', 'mdown', 'mkd', 'rtf', 'rtfd', 'doc', 'docx', 'odt', 'html', 'htm', 'webarchive',
  'ppt', 'pptx', 'xls', 'xlsx', 'ods', 'odp', 'csv', 'tsv', 'json', 'yaml', 'yml', 'xml', 'css', 'js', 'ts', 'tsx', 'jsx',
  'py', 'rb', 'rs', 'go', 'java', 'c', 'h', 'cpp', 'hpp', 'swift', 'kt', 'sh', 'sql', 'tex', 'log',
]);

const plural = (n: number, word: string, many = `${word}s`) => `${n.toLocaleString()} ${n === 1 ? word : many}`;
const stemOf = (p: string) => basename(p).replace(/\.[^.]+$/, '');
const localPaper = () => (/^en-(US|CA)|^es-(MX|US)/.test(navigator.language) ? 'Letter' : 'A4');

/** The colour swatch for an ink: one colour, or a stripe for a tri-colour cartridge. */
function inkFill(color: string): string {
  const cs = color.match(/#[0-9a-f]{6}/gi) ?? [];
  if (cs.length <= 1) return cs[0] ?? 'var(--text-muted)';
  return `linear-gradient(90deg, ${cs.map((c, i) => `${c} ${(i / cs.length) * 100}% ${((i + 1) / cs.length) * 100}%`).join(', ')})`;
}

// ── Preview ─────────────────────────────────────────────────

function SheetPage({ it, pdf, scale }: { it: Placed; pdf: string; scale: number }) {
  const turned = it.rot % 180 !== 0;
  const pw = turned ? it.h : it.w;
  const ph = turned ? it.w : it.h;
  const px = Math.max(80, Math.min(2400, Math.round((pw * scale * Math.min(2, window.devicePixelRatio || 1)) / 40) * 40));
  const [url, setUrl] = useState<string | null>(null);
  const clipId = `pc${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  useEffect(() => {
    let live = true;
    loadThumb(pdf, it.page, px).then(t => { if (live) setUrl(t.url); }, () => {});
    return () => { live = false; };
  }, [pdf, it.page, px]);
  const cx = it.x + it.w / 2;
  const cy = it.y + it.h / 2;
  const body = url
    ? <image href={url} x={cx - pw / 2} y={cy - ph / 2} width={pw} height={ph} preserveAspectRatio="none" transform={it.rot ? `rotate(${it.rot} ${cx} ${cy})` : undefined} />
    : <rect x={it.x} y={it.y} width={it.w} height={it.h} fill="#ececec" />;
  if (!it.clip) return body;
  const [x, y, w, h] = it.clip;
  return (
    <g clipPath={`url(#${clipId})`}>
      <clipPath id={clipId}><rect x={x} y={y} width={w} height={h} /></clipPath>
      {body}
    </g>
  );
}

function SheetView({ sheet, pdfs, maxW, maxH, gray }: { sheet: Sheet; pdfs: string[]; maxW: number; maxH: number; gray: boolean }) {
  const scale = Math.max(0.05, Math.min(maxW / sheet.w, maxH / sheet.h));
  return (
    <svg className="pr-sheet" width={sheet.w * scale} height={sheet.h * scale} viewBox={`0 0 ${sheet.w} ${sheet.h}`}
      style={gray ? { filter: 'grayscale(1)' } : undefined} role="img" aria-label={sheet.items.length ? `Sheet with ${plural(sheet.items.length, 'page')}` : 'Blank side'}>
      <rect width={sheet.w} height={sheet.h} fill="#fff" />
      {sheet.items.map((it, k) => <SheetPage key={`${it.src}-${it.page}-${k}`} it={it} pdf={pdfs[it.src]} scale={scale} />)}
      {sheet.lines.map(([x1, y1, x2, y2], k) => <line key={k} x1={x1} y1={y1} x2={x2} y2={y2} stroke="#b8b8b8" strokeWidth={0.6} />)}
      {sheet.frames.map(([x, y, w, h], k) => <rect key={k} x={x} y={y} width={w} height={h} fill="none" stroke="#8c8c8c" strokeWidth={0.6} />)}
      {sheet.label && <text x={18} y={14} fontSize={7.5} fill="#666" dominantBaseline="middle">{sheet.label}</text>}
      {sheet.labelRight && <text x={sheet.w - 18} y={14} fontSize={7.5} fill="#666" textAnchor="end" dominantBaseline="middle">{sheet.labelRight}</text>}
      {!sheet.items.length && <text x={sheet.w / 2} y={sheet.h / 2} fontSize={sheet.w / 22} fill="#c4c4c4" textAnchor="middle" dominantBaseline="middle">Blank</text>}
    </svg>
  );
}

// ── Dialog ──────────────────────────────────────────────────

export function PrintModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const { addToast, recordOutputs } = useAppStore();
  const prefs = useMemo(loadPrefs, []);
  const [printers, setPrinters] = useState<Printer[] | null>(null);
  const [printerName, setPrinterName] = useState<string>('');
  const [sources, setSources] = useState<Source[] | null>(null);
  const [srcErr, setSrcErr] = useState<string | null>(null);

  const [layout, setLayout] = useState<Layout>('normal');
  const [perSheet, setPerSheet] = useState(1);
  const [slidesPer, setSlidesPer] = useState(3);
  const [rangeMode, setRangeMode] = useState<'all' | 'range'>('all');
  const [rangeText, setRangeText] = useState('');
  const [copies, setCopies] = useState(1);
  const [collate, setCollate] = useState(true);
  const [sides, setSides] = useState<Sides>(prefs.sides ?? 'off');
  const [paperName, setPaperName] = useState<string>('');
  const [orientation, setOrientation] = useState<Orientation>('auto');
  const [gray, setGray] = useState(!!prefs.gray);
  const [quality, setQuality] = useState<string>(prefs.quality ?? 'Normal');
  const [scaleMode, setScaleMode] = useState<'fit' | 'actual' | 'custom'>('fit');
  const [pct, setPct] = useState(100);
  const [margin, setMargin] = useState<'auto' | 0 | 18 | 36 | 72>('auto');
  const [borders, setBorders] = useState(false);
  const [labels, setLabels] = useState(false);
  /** null: decide from the files (see `newSheetPerFile`). */
  const [newSheetPref, setNewSheetPerFile] = useState<boolean | null>(null);
  const [order, setOrder] = useState<'across' | 'down'>('across');
  const [only, setOnly] = useState<'all' | 'odd' | 'even'>('all');
  const [reverse, setReverse] = useState(false);
  const [flip, setFlip] = useState<'auto' | 'long' | 'short'>('auto');
  const [more, setMore] = useState(false);
  const [sheetIdx, setSheetIdx] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  /** Printing both sides by hand: fronts are out, backs are next. */
  const [backsNext, setBacksNext] = useState(false);
  const [backsReverse, setBacksReverse] = useState(false);

  const loadPrinters = () => {
    invoke<Printer[]>('printers').then(list => {
      setPrinters(list);
      setPrinterName(cur => {
        if (cur && (cur === TO_PDF || list.some(p => p.name === cur))) return cur;
        if (prefs.printer && (prefs.printer === TO_PDF || list.some(p => p.name === prefs.printer))) return prefs.printer;
        return list.find(p => p.is_default)?.name ?? list[0]?.name ?? TO_PDF;
      });
    }, () => { setPrinters([]); setPrinterName(TO_PDF); });
  };
  useEffect(loadPrinters, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    let live = true;
    (async () => {
      const html: Record<string, string> = {};
      for (const p of paths.filter(isMarkdown)) {
        try { html[p] = await markdownHtml(p); } catch { /* converted as plain text instead */ }
      }
      return invoke<Source[]>('print_sources', { paths, html });
    })().then(s => { if (live) setSources(s); }, e => { if (live) setSrcErr(String(e)); });
    return () => { live = false; };
  }, [paths]);

  const toPdf = printerName === TO_PDF;
  const printer = printers?.find(p => p.name === printerName) ?? null;
  const papers = useMemo(() => {
    const known = Object.keys(PAPERS);
    if (toPdf || !printer?.papers.length) return known;
    const ok = known.filter(k => printer.papers.includes(k));
    return ok.length ? ok : known;
  }, [toPdf, printer]);
  // The paper follows the printer unless the user picked one it has.
  useEffect(() => {
    if (!printers) return;
    setPaperName(cur => {
      if (cur && papers.includes(cur)) return cur;
      for (const c of [prefs.paper, printer?.paper, localPaper()]) if (c && papers.includes(c)) return c;
      return papers[0];
    });
  }, [papers, printers, printer, prefs.paper]);
  const canColor = toPdf || !printer || printer.color;
  const isGray = gray || !canColor;
  const canDuplex = !toPdf && !!printer?.duplex;
  const effSides: Sides = toPdf ? 'off' : sides === 'on' && !canDuplex ? 'hand' : sides;
  // A booklet has to be printed on both sides.
  const sidesUsed: Sides = layout === 'booklet' && !toPdf && effSides === 'off' ? (canDuplex ? 'on' : 'hand') : effSides;

  const ok = useMemo(() => sources?.filter(s => s.pdf) ?? [], [sources]);
  const failed = sources?.filter(s => !s.pdf) ?? [];
  const totalPages = ok.reduce((a, s) => a + s.sizes.length, 0);
  const single = ok.length === 1 ? ok[0] : null;

  let rangeErr: string | null = null;
  let picked: number[] | null = null;
  if (single && rangeMode === 'range' && rangeText.trim()) {
    try { picked = parsePages(rangeText, single.sizes.length); } catch (e) { rangeErr = (e as Error).message; }
    if (picked && !picked.length) rangeErr = 'No pages picked';
  }

  const files: PageRef[][] = useMemo(() => ok.map((s, src) => {
    const all = s.sizes.map(([w, h], page) => ({ src, page, w, h }));
    return single && picked ? picked.map(i => all[i]) : all;
  }), [ok, single, picked?.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
  const names = ok.map(s => basename(s.path));
  const perSheetUsed = layout === 'handout' ? slidesPer : layout === 'booklet' ? 2 : perSheet;
  // Fresh sheet per file only pays off when each file fills a sheet; ten
  // one-page files at 4 a sheet should still share sheets.
  const newSheetPerFile = newSheetPref ?? ok.every(s => s.sizes.length >= perSheetUsed);
  const pdfs = ok.map(s => s.pdf!);

  const opts: LayoutOpts = {
    ...DEFAULT_OPTS,
    layout,
    perSheet: perSheetUsed,
    order,
    paper: PAPERS[paperName]?.size ?? PAPERS.A4.size,
    orientation: layout === 'booklet' ? 'landscape' : orientation,
    scale: scaleMode === 'fit' || layout !== 'normal' || perSheet !== 1 ? 'fit' : scaleMode === 'actual' ? 100 : pct,
    margin,
    borders,
    labels,
    newSheetPerFile,
  };
  const sheets = useMemo(() => layoutSheets(files, names, opts), [files, JSON.stringify(opts), names.join('\n')]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setSheetIdx(i => Math.min(i, Math.max(0, sheets.length - 1))); }, [sheets.length]);

  const twoSided = sidesUsed !== 'off';
  const chosen = pickSides(sheets, only, reverse);
  const autoEdge = flipEdge(sheets, layout);
  const edge = flip === 'auto' ? autoEdge : flip;
  const paperUsed = paperCount(chosen.length, twoSided, copies);
  const plainSheets = paperCount(totalPages, false, copies);
  const title = ok.length === 1 ? names[0] : ok.length > 1 ? `${names[0]} and ${ok.length - 1} more` : 'Print';
  const suffix = layout === 'booklet' ? 'booklet' : layout === 'handout' ? 'handout' : perSheet > 1 ? `${perSheet}-up` : 'print';
  const pdfName = `${ok.length === 1 ? stemOf(ok[0].path) : 'Combined'} ${suffix}.pdf`;
  const outDir = dirname(paths[0]);
  const colorInk = printer?.inks.find(i => /colou?r|tri|cyan|magenta|yellow/i.test(i.name));
  const colorEmpty = !!colorInk && colorInk.level >= 0 && colorInk.level <= Math.max(1, colorInk.low);

  const remember = () => savePrefs({ printer: printerName, paper: paperName, gray, quality, sides });

  const render = (subset: Sheet[], save?: [string, string]) =>
    invoke<string>('print_render', { spec: { pdfs, sheets: subset, gray: isGray, save: save ?? null } });

  const send = async (subset: Sheet[], n: number, mode: 'one-sided' | 'two-sided-long-edge' | 'two-sided-short-edge') => {
    const path = await render(subset);
    return invoke<string>('print_send', {
      path,
      opts: {
        printer: printer!.name, copies: n, collate, sides: mode, media: paperName, gray: isGray,
        quality: printer!.qualities.length ? quality : null, title,
      },
    });
  };

  const sentToast = (n: number) => {
    const where = printer?.label ?? 'the printer';
    addToast(`Sent ${plural(n, 'sheet')} of paper to ${where}`, 'success');
    if (printer?.problems.length) addToast(`It's waiting in the queue: ${printer.problems[0].toLowerCase()}.`, 'info');
  };

  const run = async () => {
    if (!sheets.length) return;
    remember();
    try {
      if (toPdf) {
        setBusy('Saving…');
        const out = await render(chosen, [outDir, pdfName]);
        await recordOutputs([out], `Saved "${basename(out)}"`);
        onClose();
        return;
      }
      if (!printer) return;
      if (sidesUsed === 'hand') {
        // Each copy is a padded stack; fronts go first, backs after the user turns the paper over.
        const stack = Array.from({ length: copies }, () => padForDuplex(chosen)).flat();
        setBusy('Sending fronts…');
        await send(pickSides(stack, 'odd'), 1, 'one-sided');
        setBacksNext(true);
        setBusy(null);
        return;
      }
      setBusy('Sending…');
      const subset = twoSided && copies > 1 ? padForDuplex(chosen) : chosen;
      await send(subset, copies, twoSided ? (edge === 'short' ? 'two-sided-short-edge' : 'two-sided-long-edge') : 'one-sided');
      sentToast(paperUsed);
      onClose();
    } catch (e) {
      addToast(`Couldn't print: ${String(e)}`, 'error');
      setBusy(null);
    }
  };

  const printBacks = async () => {
    if (!printer) return;
    setBusy('Sending backs…');
    try {
      const stack = Array.from({ length: copies }, () => padForDuplex(chosen)).flat();
      await send(pickSides(stack, 'even', backsReverse), 1, 'one-sided');
      sentToast(paperCount(stack.length, true, 1));
      onClose();
    } catch (e) {
      addToast(`Couldn't print: ${String(e)}`, 'error');
      setBusy(null);
    }
  };

  const systemDialog = async () => {
    remember();
    setBusy('Opening…');
    try {
      const path = await render(chosen);
      const printed = await invoke<boolean>('print_dialog', { path, title });
      if (printed) { addToast(`Printed “${title}”`, 'success'); onClose(); return; }
    } catch (e) {
      addToast(`Couldn't open the print panel: ${String(e)}`, 'error');
    }
    setBusy(null);
  };

  // Preview size follows the space it has.
  const stageRef = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState({ w: 480, h: 520 });
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setStage({ w: el.clientWidth - 32, h: el.clientHeight - 32 }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [sources === null]);

  const sheet = sheets[sheetIdx];
  const sideName = (i: number) => (twoSided ? `Sheet ${Math.floor(i / 2) + 1}, ${i % 2 ? 'back' : 'front'}` : `Sheet ${i + 1}`);
  const ready = !!sources && sheets.length > 0 && !rangeErr && printers !== null && (toPdf || !!printer);

  const note = !sources ? 'Getting the pages ready…' : !sheets.length ? 'Nothing to print.' : toPdf ? (
    <>Saves <OutName dir={outDir} name={pdfName} /> next to the original · {plural(chosen.length, 'page')}.</>
  ) : (
    <>
      {plural(files.reduce((a, f) => a + f.length, 0), 'page')} on <b>{plural(paperUsed, 'sheet')} of paper</b>
      {copies > 1 ? ` (${copies} copies)` : ''}
      {paperUsed < plainSheets ? ` · saves ${plural(plainSheets - paperUsed, 'sheet')}` : ''}.
    </>
  );

  return (
    <Modal title="Print" subtitle={title} onClose={onClose} size="xl" className="pr-modal" note={note}
      footer={backsNext ? (
        <>
          <button key="done" className="btn btn-ghost" onClick={onClose}>Done</button>
          <button key="backs" className="btn btn-primary" disabled={!!busy} onClick={() => void printBacks()}>{busy ?? 'Print Backs'}</button>
        </>
      ) : (
        <>
          {!toPdf && <button key="system" className="btn btn-ghost" disabled={!ready || !!busy} onClick={() => void systemDialog()} title="Show these sheets in the macOS print panel, for settings like paper tray">System Dialog…</button>}
          <button key="cancel" className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button key="print" className="btn btn-primary" disabled={!ready || !!busy} onClick={() => void run()}>
            {busy ?? (toPdf ? 'Save PDF' : sidesUsed === 'hand' ? 'Print Fronts' : 'Print')}
          </button>
        </>
      )}>
      <div className="pr-body">
        <div className="pr-stage" ref={stageRef}>
          {srcErr ? <div className="pr-msg">Couldn't read the files: {srcErr}</div>
            : !sources ? <div className="pr-msg"><div className="spinner" />Getting the pages ready…</div>
            : !sheet ? <div className="pr-msg">{failed.length ? 'None of these files could be turned into pages.' : 'Nothing to print.'}</div>
            : <SheetView sheet={sheet} pdfs={pdfs} maxW={stage.w} maxH={stage.h - 36} gray={isGray} />}
          {sheet && (
            <div className="pr-nav">
              <button className="btn btn-ghost" aria-label="Previous sheet" disabled={sheetIdx === 0} onClick={() => setSheetIdx(sheetIdx - 1)}>‹</button>
              <span aria-live="polite">{sideName(sheetIdx)} <small>of {plural(twoSided ? Math.ceil(sheets.length / 2) : sheets.length, 'sheet')}</small></span>
              <button className="btn btn-ghost" aria-label="Next sheet" disabled={sheetIdx >= sheets.length - 1} onClick={() => setSheetIdx(sheetIdx + 1)}>›</button>
            </div>
          )}
        </div>

        <div className="pr-side">
          {backsNext && (
            <div className="pr-step" role="status">
              <b>Fronts sent.</b>
              <p>When they've finished printing, take the stack out, turn it over and put it back in the paper tray. Then print the backs.</p>
              <label className="tool-check"><input type="checkbox" checked={backsReverse} onChange={e => setBacksReverse(e.target.checked)} />Backs in reverse order</label>
              <span className="tool-hint">Tick this if your printer stacks pages face up. Not sure? Try it with two sheets first.</span>
            </div>
          )}

          {/* Between fronts and backs nothing may change, or the backs wouldn't match. */}
          <fieldset className="pr-fields" disabled={backsNext}>
          <section className="pr-sec" aria-label="Printer">
            <div className="pr-row">
              <select className="profile-terminal pr-printer" value={printerName} onChange={e => setPrinterName(e.target.value)} aria-label="Printer">
                {printers === null && <option value="">Looking for printers…</option>}
                {printers?.map(p => <option key={p.name} value={p.name}>{p.label}</option>)}
                <option value={TO_PDF}>Save as PDF</option>
              </select>
              <button className="btn btn-ghost pr-refresh" title="Look for printers again" aria-label="Look for printers again" onClick={loadPrinters}>↻</button>
            </div>
            {printers?.length === 0 && <div className="tool-hint">No printers set up. <button className="link-btn" onClick={() => void invoke('print_open_settings')}>Add a printer…</button></div>}
            {printer && printer.problems.length > 0 && <div className="pr-warn">⚠ {printer.problems.join(' · ')}</div>}
            {printer && !printer.accepting && <div className="pr-warn">⚠ This printer isn't taking jobs right now.</div>}
            {printer && printer.inks.some(i => i.level >= 0) && (
              <div className="pr-inks" aria-label="Ink levels">
                {printer.inks.filter(i => i.level >= 0).map(i => (
                  <div key={i.name} className={`pr-ink${i.level <= Math.max(1, i.low) ? ' empty' : ''}`} title={`${i.name}: ${i.level}%`}>
                    <span className="pr-ink-name">{i.name.replace(/\s*ink$/i, '')}</span>
                    <span className="pr-ink-bar"><i style={{ width: `${Math.max(2, i.level)}%`, background: inkFill(i.color) }} /></span>
                    <span className="pr-ink-pct">{i.level <= Math.max(1, i.low) ? (i.level === 0 ? 'empty' : 'low') : `${i.level}%`}</span>
                  </div>
                ))}
              </div>
            )}
          </section>

          {!toPdf && (
            <section className="pr-sec">
              <div className="pr-row">
                <span className="pr-label">Copies</span>
                <Stepper value={copies} onChange={setCopies} min={1} max={99} label="Copies" />
                {copies > 1 && chosen.length > 1 && <label className="tool-check"><input type="checkbox" checked={collate} onChange={e => setCollate(e.target.checked)} />Keep sets together</label>}
              </div>
            </section>
          )}

          {sources && (single ? single.sizes.length > 1 : ok.length > 1 || failed.length > 0) && (
            <section className="pr-sec" aria-label="Pages">
              {single ? (
                <>
                  <div className="pr-label">Pages <small>of {single.sizes.length}</small></div>
                  <ModeTabs modes={[['all', 'All'], ['range', 'Some']] as const} value={rangeMode} onChange={setRangeMode} />
                  {rangeMode === 'range' && (
                    <>
                      <input className="modal-input" value={rangeText} onChange={e => setRangeText(e.target.value)} placeholder="e.g. 1-5, 8, 11-" autoFocus spellCheck={false} aria-label="Pages to print" aria-invalid={!!rangeErr} />
                      <span className={`tool-hint${rangeErr ? ' pr-err' : ''}`}>{rangeErr ?? (picked ? `${plural(picked.length, 'page')}` : 'Ranges like 1-5, single pages, “odd” or “even”.')}</span>
                    </>
                  )}
                </>
              ) : (
                <>
                  <div className="pr-label">Files <small>{plural(totalPages, 'page')} in all</small></div>
                  <ul className="pr-files">
                    {sources.map(s => (
                      <li key={s.path} className={s.pdf ? '' : 'bad'} title={s.error ?? s.warning ?? s.path}>
                        <span>{basename(s.path)}</span>
                        <small>{s.pdf ? plural(s.sizes.length, 'page') : `can't print: ${s.error}`}</small>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {sources.some(s => s.warning) && <span className="tool-hint">{sources.find(s => s.warning)!.warning}</span>}
            </section>
          )}

          <section className="pr-sec" aria-label="Layout">
            <div className="pr-label">Layout</div>
            <ModeTabs modes={[['normal', 'Pages'], ['handout', 'Handout'], ['booklet', 'Booklet']] as const} value={layout} onChange={setLayout} />
            {layout === 'normal' && (
              <div className="chip-row pr-chips" role="radiogroup" aria-label="Pages per sheet">
                {[1, 2, 4, 6, 9, 16].map(n => (
                  <button key={n} role="radio" aria-checked={perSheet === n} className={`chip${perSheet === n ? ' active' : ''}`} onClick={() => setPerSheet(n)}>{n === 1 ? '1 a sheet' : n}</button>
                ))}
              </div>
            )}
            {layout === 'handout' && (
              <>
                <div className="chip-row pr-chips" role="radiogroup" aria-label="Slides per sheet">
                  {[1, 2, 3, 4].map(n => (
                    <button key={n} role="radio" aria-checked={slidesPer === n} className={`chip${slidesPer === n ? ' active' : ''}`} onClick={() => setSlidesPer(n)}>{n} {n === 1 ? 'slide' : 'slides'}</button>
                  ))}
                </div>
                <span className="tool-hint">Lines beside each slide for your notes.</span>
              </>
            )}
            {layout === 'booklet' && (
              <span className="tool-hint">
                Two pages a side, in the order that lets you fold the stack in half into a booklet.
                {!toPdf && (canDuplex ? ' Prints both sides, flipping on the short edge.' : ' Your printer can’t print both sides by itself, so it prints the fronts, then you turn the stack over for the backs.')}
              </span>
            )}
          </section>

          {!toPdf && layout !== 'booklet' && (
            <section className="pr-sec" aria-label="Two-sided">
              <div className="pr-label">Both sides of the paper</div>
              <ModeTabs modes={(canDuplex ? [['off', 'No'], ['on', 'Yes'], ['hand', 'By hand']] : [['off', 'No'], ['hand', 'By hand']]) as readonly (readonly [Sides, string])[]}
                value={effSides} onChange={setSides} />
              {effSides === 'hand' && <span className="tool-hint">Prints the fronts, then you turn the stack over and print the backs.</span>}
            </section>
          )}

          <section className="pr-sec" aria-label="Paper">
            <div className="pr-label">Paper</div>
            <select className="profile-terminal" value={paperName} onChange={e => setPaperName(e.target.value)} aria-label="Paper size">
              {papers.map(k => <option key={k} value={k}>{PAPERS[k].label}</option>)}
            </select>
            {layout !== 'booklet' && <ModeTabs modes={[['auto', 'Auto'], ['portrait', 'Upright'], ['landscape', 'Sideways']] as const} value={orientation} onChange={setOrientation} />}
          </section>

          <section className="pr-sec" aria-label="Colour">
            <div className="pr-label">Colour</div>
            {canColor ? (
              <ModeTabs modes={[['color', 'Colour'], ['gray', 'Black & white']] as const} value={gray ? 'gray' : 'color'} onChange={m => setGray(m === 'gray')} />
            ) : <span className="tool-hint">This printer prints in black and white.</span>}
            {colorEmpty && !isGray && <div className="pr-warn">⚠ The colour ink is empty. Black &amp; white still prints.</div>}
            {!toPdf && printer && printer.qualities.length > 1 && (
              <>
                <div className="pr-label pr-sub">Quality</div>
                <ModeTabs modes={printer.qualities.map(q => [q, q === 'Draft' ? 'Draft (less ink)' : q] as const)} value={quality} onChange={setQuality} />
              </>
            )}
          </section>

          <section className="pr-sec">
            <button className="link-btn pr-more" aria-expanded={more} onClick={() => setMore(!more)}>{more ? '▾' : '▸'} More options</button>
            {more && (
              <div className="pr-more-body">
                {layout === 'normal' && perSheet === 1 && (
                  <div className="pr-opt">
                    <span className="pr-label">Size</span>
                    <ModeTabs modes={[['fit', 'Fit to paper'], ['actual', 'Actual size'], ['custom', 'Custom']] as const} value={scaleMode} onChange={setScaleMode} />
                    {scaleMode === 'custom' && <span className="pr-row"><Stepper value={pct} onChange={setPct} min={10} max={400} step={5} label="Scale percent" /><span className="tool-hint">%</span></span>}
                  </div>
                )}
                <div className="pr-opt">
                  <span className="pr-label">Margins</span>
                  <ModeTabs modes={[['auto', 'Auto'], ['0', 'None'], ['18', 'Narrow'], ['36', 'Normal'], ['72', 'Wide']] as const}
                    value={String(margin) as 'auto' | '0' | '18' | '36' | '72'} onChange={m => setMargin(m === 'auto' ? 'auto' : (Number(m) as 0 | 18 | 36 | 72))} />
                </div>
                {layout === 'normal' && perSheet > 1 && (
                  <div className="pr-opt">
                    <span className="pr-label">Order</span>
                    <ModeTabs modes={[['across', 'Across, then down'], ['down', 'Down, then across']] as const} value={order} onChange={setOrder} />
                  </div>
                )}
                {(layout !== 'normal' || perSheet > 1) && <label className="tool-check"><input type="checkbox" checked={borders} onChange={e => setBorders(e.target.checked)} />Border around each page</label>}
                {ok.length > 1 && layout !== 'booklet' && (layout === 'handout' || perSheet > 1) && (
                  <label className="tool-check"><input type="checkbox" checked={newSheetPerFile} onChange={e => setNewSheetPerFile(e.target.checked)} />Start each file on a new sheet</label>
                )}
                <label className="tool-check"><input type="checkbox" checked={labels} onChange={e => setLabels(e.target.checked)} />File name and sheet number at the top</label>
                <div className="pr-opt">
                  <span className="pr-label">Print</span>
                  <ModeTabs modes={[['all', 'Every side'], ['odd', 'Odd only'], ['even', 'Even only']] as const} value={only} onChange={setOnly} />
                </div>
                <label className="tool-check"><input type="checkbox" checked={reverse} onChange={e => setReverse(e.target.checked)} />Last sheet first</label>
                {!toPdf && sidesUsed === 'on' && layout !== 'booklet' && (
                  <div className="pr-opt">
                    <span className="pr-label">Flip on</span>
                    <ModeTabs modes={[['auto', `Auto (${autoEdge} edge)`], ['long', 'Long edge'], ['short', 'Short edge']] as const} value={flip} onChange={setFlip} />
                  </div>
                )}
              </div>
            )}
          </section>
          </fieldset>
        </div>
      </div>
    </Modal>
  );
}
