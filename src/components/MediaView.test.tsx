import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { FileEntry } from '../types';

const convertFileSrc = vi.hoisted(() => vi.fn());
const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc, invoke }));

// jsdom has no layout: give the PDF column a width to fit pages to.
class FakeResizeObserver {
  constructor(private cb: ResizeObserverCallback) {}
  observe() { this.cb([{ contentRect: { width: 600, height: 800 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
  disconnect() {}
  unobserve() {}
}
vi.stubGlobal('ResizeObserver', FakeResizeObserver);

import { MediaView } from './MediaView';

function entry(over: Partial<FileEntry> = {}): FileEntry {
  return {
    name: 'photo.png',
    path: '/dir/photo.png',
    is_dir: false,
    size: 4096,
    modified: 0,
    ext: 'png',
    is_hidden: false,
    is_symlink: false,
    ...over,
  };
}

beforeEach(() => {
  invoke.mockReset();
  convertFileSrc.mockReset();
  convertFileSrc.mockImplementation((p: string) => `asset://localhost${p}`);
});

describe('MediaView', () => {
  it('loads a rewritten file fresh instead of from the cache', () => {
    const { container, rerender } = render(<MediaView entry={entry()} kind="image" />);
    const before = container.querySelector('img')!.getAttribute('src');
    rerender(<MediaView entry={entry({ modified: 5, size: 5000 })} kind="image" />);
    const after = container.querySelector('img')!.getAttribute('src');
    expect(after).not.toBe(before);
    expect(after).toBe('asset://localhost/dir/photo.png?v=5-5000');
  });

  it('renders an image straight from the asset protocol', () => {
    render(<MediaView entry={entry()} kind="image" />);

    const img = screen.getByAltText('photo.png');
    expect(img).toHaveAttribute('src', 'asset://localhost/dir/photo.png?v=0-4096');
    expect(convertFileSrc).toHaveBeenCalledWith('/dir/photo.png');
  });

  it('renders a video with controls', () => {
    const { container } = render(
      <MediaView entry={entry({ name: 'clip.mp4', path: '/dir/clip.mp4', ext: 'mp4' })} kind="video" />
    );

    const video = container.querySelector('video')!;
    expect(video).toHaveAttribute('src', 'asset://localhost/dir/clip.mp4?v=0-4096#t=0.1');
    expect(video).toHaveAttribute('controls');
    // Streaming metadata only keeps switching between large files responsive.
    expect(video).toHaveAttribute('preload', 'metadata');
  });

  it('renders audio with the filename', () => {
    const { container } = render(
      <MediaView entry={entry({ name: 'song.mp3', path: '/dir/song.mp3', ext: 'mp3' })} kind="audio" />
    );

    expect(container.querySelector('audio')).toHaveAttribute('src', 'asset://localhost/dir/song.mp3?v=0-4096');
    expect(screen.getByText('song.mp3')).toBeInTheDocument();
  });

  it('shows PDF pages rendered by PDFKit, so the preview zoom is the only zoom', async () => {
    invoke.mockImplementation(async (cmd: string, args: { page?: number }) => {
      if (cmd === 'pdf_page_count') return 2;
      if (cmd === 'pdf_page_image') return [`data:image/png;base64,P${args.page}`, 612, 792];
      throw new Error(cmd);
    });
    render(<MediaView entry={entry({ name: 'doc.pdf', path: '/dir/doc.pdf', ext: 'pdf' })} kind="pdf" />);
    const pages = await screen.findAllByAltText(/^Page \d$/);
    expect(pages.map(p => p.getAttribute('src'))).toEqual(['data:image/png;base64,P0', 'data:image/png;base64,P1']);
    expect(invoke).toHaveBeenCalledWith('pdf_page_image', expect.objectContaining({ path: '/dir/doc.pdf', page: 0 }));
    expect(screen.getByText('1 / 2')).toBeInTheDocument();
  });

  it('falls back to the built-in viewer for a PDF PDFKit can\'t open', async () => {
    invoke.mockRejectedValue('locked');
    const { container } = render(
      <MediaView entry={entry({ name: 'doc.pdf', path: '/dir/doc.pdf', ext: 'pdf' })} kind="pdf" />
    );
    await waitFor(() => expect(container.querySelector('embed')).not.toBeNull());
    const embed = container.querySelector('embed')!;
    expect(embed.getAttribute('src')).toMatch(/^asset:\/\/localhost\/dir\/doc\.pdf\?v=0-4096&n=\d+$/);
    expect(embed).toHaveAttribute('type', 'application/pdf');
  });

  it('gives every showing of a fallback PDF its own URL, so WebKit repaints it', async () => {
    invoke.mockRejectedValue('locked');
    const pdf = entry({ name: 'doc.pdf', path: '/dir/doc.pdf', ext: 'pdf' });
    const first = render(<MediaView entry={pdf} kind="pdf" />);
    await waitFor(() => expect(first.container.querySelector('embed')).not.toBeNull());
    const a = first.container.querySelector('embed')!.getAttribute('src');
    first.unmount();
    const second = render(<MediaView entry={pdf} kind="pdf" />);
    await waitFor(() => expect(second.container.querySelector('embed')).not.toBeNull());
    const b = second.container.querySelector('embed')!.getAttribute('src');
    expect(a).not.toBe(b);
  });

  it('falls back to a card when a decode fails', () => {
    render(<MediaView entry={entry()} kind="image" />);
    fireEvent.error(screen.getByAltText('photo.png'));

    expect(screen.getByText("Can't display this file")).toBeInTheDocument();
    expect(screen.getByText(/4\.0 KB/)).toBeInTheDocument();
    expect(screen.getByText(/PNG/)).toBeInTheDocument();
  });

  // Otherwise a broken file would poison the panel for every later selection.
  it('retries for the next file after a failure', () => {
    const { rerender } = render(<MediaView entry={entry()} kind="image" />);
    fireEvent.error(screen.getByAltText('photo.png'));
    expect(screen.getByText("Can't display this file")).toBeInTheDocument();

    rerender(
      <MediaView entry={entry({ name: 'other.png', path: '/dir/other.png' })} kind="image" />
    );
    expect(screen.getByAltText('other.png')).toBeInTheDocument();
  });

  // `convertFileSrc` throws outside the app shell; the panel must survive it.
  it('shows the fallback when the asset protocol is unavailable', () => {
    convertFileSrc.mockImplementation(() => { throw new Error('no tauri'); });
    render(<MediaView entry={entry()} kind="image" />);

    expect(screen.getByText("Can't display this file")).toBeInTheDocument();
  });

  it('gives a fresh element per file so the previous frame is not held', () => {
    const { container, rerender } = render(
      <MediaView entry={entry({ name: 'a.mp4', path: '/a.mp4', ext: 'mp4' })} kind="video" />
    );
    const first = container.querySelector('video');

    rerender(
      <MediaView entry={entry({ name: 'b.mp4', path: '/b.mp4', ext: 'mp4' })} kind="video" />
    );

    expect(container.querySelector('video')).not.toBe(first);
  });
});
