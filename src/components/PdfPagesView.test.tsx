import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import type { PageText } from './PdfPagesView';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

// jsdom has no layout or canvas: a column width to fit pages to, and text
// that measures 50 px per character at 100 px.
class FakeResizeObserver {
  constructor(private cb: ResizeObserverCallback) {}
  observe() { this.cb([{ contentRect: { width: 640, height: 800 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
  disconnect() {}
  unobserve() {}
}
vi.stubGlobal('ResizeObserver', FakeResizeObserver);
HTMLCanvasElement.prototype.getContext = (() => ({
  font: '',
  measureText: (t: string) => ({ width: t.length * 50 }),
})) as unknown as HTMLCanvasElement['getContext'];

import { PdfPagesView, selectedPdfText } from './PdfPagesView';

const TEXT: PageText = {
  w: 612,
  h: 792,
  rot: 0,
  runs: [
    { t: 'Hello', s: 1, x: 100, y: 50, w: 40, h: 10 },
    { t: 'world', s: 2, x: 150, y: 50, w: 42, h: 10 },
    { t: 'Next', s: 0, x: 90, y: 64, w: 30, h: 10 },
  ],
};

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation((cmd: string) => {
    if (cmd === 'pdf_page_count') return Promise.resolve(1);
    if (cmd === 'pdf_page_image') return Promise.resolve(['data:image/png;base64,', 612, 792]);
    if (cmd === 'pdf_page_text') return Promise.resolve(TEXT);
    return Promise.resolve(null);
  });
  window.getSelection()?.removeAllRanges();
});

function view(path = '/d/a.pdf') {
  return render(<PdfPagesView path={path} version="1" zoom={1} fallback={() => <div>fallback</div>} />);
}

describe('PdfPagesView text layer', () => {
  it('lays each word over the page where PDFKit says it is', async () => {
    const { container } = view();
    await waitFor(() => expect(container.querySelectorAll('.pdf-text > span')).toHaveLength(3));
    const layer = container.querySelector<HTMLElement>('.pdf-text')!;
    // 640 px column less the gaps round the page = 612 px wide: scale 1.
    expect(layer.style.transform).toBe('scale(1)');
    const hello = layer.children[0] as HTMLElement;
    expect(hello.textContent).toBe('Hello');
    // Set at its height (10) its natural width is 25: centred on x = 100,
    // and stretched to its 40 pt on the page.
    expect(hello.style.left).toBe('87.5px');
    expect(hello.style.top).toBe('45px');
    expect(hello.style.fontSize).toBe('10px');
    expect(hello.style.transform).toBe('scaleX(1.6)');
    expect(invoke).toHaveBeenCalledWith('pdf_page_text', { path: '/d/a.pdf', page: 0 });
  });

  it('turns words with a rotated page', async () => {
    invoke.mockImplementation((cmd: string) => {
      if (cmd === 'pdf_page_count') return Promise.resolve(1);
      if (cmd === 'pdf_page_image') return Promise.resolve(['data:image/png;base64,', 792, 612]);
      if (cmd === 'pdf_page_text') return Promise.resolve({ ...TEXT, w: 792, h: 612, rot: 90 });
      return Promise.resolve(null);
    });
    const { container } = view('/d/turned.pdf');
    await waitFor(() => expect(container.querySelector('.pdf-text > span')).not.toBeNull());
    expect((container.querySelector('.pdf-text > span') as HTMLElement).style.transform).toBe('rotate(90deg) scaleX(1.6)');
  });

  it('shows no layer for a page without text, and keeps working when asking fails', async () => {
    invoke.mockImplementation((cmd: string) => {
      if (cmd === 'pdf_page_count') return Promise.resolve(1);
      if (cmd === 'pdf_page_image') return Promise.resolve(['data:image/png;base64,', 612, 792]);
      if (cmd === 'pdf_page_text') return Promise.reject(new Error('no'));
      return Promise.resolve(null);
    });
    const { container } = view('/d/scan.pdf');
    await waitFor(() => expect(container.querySelector('.pdf-page img')).not.toBeNull());
    expect(container.querySelector('.pdf-text')).toBeNull();
  });
});

describe('selectedPdfText', () => {
  it('copies the selected words with the spaces and line breaks between them', async () => {
    const { container } = view('/d/copy.pdf');
    await waitFor(() => expect(container.querySelectorAll('.pdf-text > span')).toHaveLength(3));
    const [hello, world, next] = [...container.querySelectorAll('.pdf-text > span')].map(s => s.firstChild!);
    const root = container.querySelector<HTMLElement>('.pdf-pages')!;
    const select = (a: Node, ao: number, b: Node, bo: number) => {
      const r = document.createRange();
      r.setStart(a, ao);
      r.setEnd(b, bo);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(r);
    };

    select(hello, 0, next, 4);
    expect(selectedPdfText(root)).toBe('Hello world\nNext');
    // Part of a word at each end.
    select(hello, 2, world, 3);
    expect(selectedPdfText(root)).toBe('llo wor');
    // A whole line copies without the break after it.
    select(hello, 0, world, 5);
    expect(selectedPdfText(root)).toBe('Hello world');
    // Nothing selected, or a selection elsewhere: not ours to copy.
    window.getSelection()!.removeAllRanges();
    expect(selectedPdfText(root)).toBeNull();
    const outside = document.createElement('p');
    outside.textContent = 'elsewhere';
    document.body.appendChild(outside);
    select(outside.firstChild!, 0, outside.firstChild!, 4);
    expect(selectedPdfText(root)).toBeNull();
    outside.remove();
  });
});
