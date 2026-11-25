import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { FileEntry, TextPreview } from '../types';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({
  invoke,
  // `MediaView` and `MarkdownView` need this; jsdom has no Tauri runtime.
  convertFileSrc: (p: string) => `asset://localhost${p}`,
}));

/**
 * CodeMirror needs real layout measurement, which jsdom does not provide, and
 * these tests are about the panel's own logic. A stub keeps them fast and lets
 * us assert exactly what the panel hands the editor; `CodeView` itself is
 * covered in `src/editor/CodeView.test.tsx`.
 */
vi.mock('../editor/CodeView', () => ({
  CodeView: ({ content, filename, editable }: {
    content: string; filename: string; editable?: boolean;
  }) => (
    <pre
      data-testid="code-view"
      data-filename={filename}
      data-editable={String(Boolean(editable))}
    >{content}</pre>
  ),
}));

/**
 * Likewise stubbed: these tests cover which renderer the panel picks, while the
 * Markdown pipeline itself — including its sanitizing — is covered by
 * `src/preview/markdown.test.ts`.
 */
vi.mock('./MarkdownView', () => ({
  MarkdownView: ({ content, path }: { content: string; path: string }) => (
    <div className="preview-markdown" data-testid="markdown-view" data-path={path}>
      {content}
    </div>
  ),
}));

import { useAppStore } from '../store';
import { PreviewPane } from './PreviewPane';

function entry(over: Partial<FileEntry> = {}): FileEntry {
  return {
    name: 'notes.txt',
    path: '/dir/notes.txt',
    is_dir: false,
    size: 2048,
    modified: 0,
    ext: 'txt',
    is_hidden: false,
    is_symlink: false,
    ...over,
  };
}

function textPreview(over: Partial<TextPreview> = {}): TextPreview {
  return {
    content: 'hello\nworld\n',
    truncated: false,
    is_binary: false,
    line_count: 2,
    total_size: 12,
    modified: 1_700_000_000,
    ...over,
  };
}

const pristine = useAppStore.getState();

beforeEach(() => {
  useAppStore.setState(pristine, true);
  invoke.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

/** Puts one entry under the cursor, the way clicking a row would. */
function focusEntry(e: FileEntry) {
  useAppStore.setState({
    entries: [e],
    selected: new Set([e.path]),
    cursorPath: e.path,
  });
}

/** Advances past the preview hook's debounce and flushes the invoke promise. */
async function settlePreview() {
  await act(async () => {
    vi.advanceTimersByTime(150);
    // The editor and Markdown renderer are lazy chunks, so Suspense needs
    // several microtask hops beyond the read itself to resolve and re-render.
    for (let i = 0; i < 12; i++) await Promise.resolve();
  });
}

/** The stubbed editor, once Suspense has resolved. */
const codeView = () => screen.getByTestId('code-view');

describe('PreviewPane', () => {
  it('prompts for a selection when there is none', () => {
    render(<PreviewPane />);
    expect(screen.getByText('Nothing selected')).toBeInTheDocument();
    expect(screen.getByText(/select a file to preview/i)).toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('shows the name and size of the focused file', () => {
    invoke.mockResolvedValue(textPreview());
    focusEntry(entry());
    render(<PreviewPane />);

    expect(screen.getByText('notes.txt')).toBeInTheDocument();
    expect(screen.getByText(/2\.0 KB/)).toBeInTheDocument();
  });

  it('labels a folder instead of sizing it and does not fetch content', () => {
    invoke.mockReturnValue(new Promise(() => {}));
    focusEntry(entry({ name: 'src', path: '/dir/src', is_dir: true, ext: '' }));
    render(<PreviewPane />);

    expect(screen.getAllByText('Folder').length).toBeGreaterThan(0);
    expect(screen.queryByText(/KB/)).not.toBeInTheDocument();
    // Only a shallow listing for the item count — never a content read.
    expect(invoke.mock.calls.map(c => c[0])).toEqual(['list_directory']);
  });

  it('summarizes a folder with its item count', async () => {
    invoke.mockResolvedValue({ path: '/dir/src', entries: [entry(), entry({ path: '/dir/src/b' })] });
    focusEntry(entry({ name: 'src', path: '/dir/src', is_dir: true, ext: '' }));
    render(<PreviewPane />);

    expect(await screen.findByText('2 items')).toBeInTheDocument();
  });

  it('exposes the full path as the title tooltip', () => {
    invoke.mockResolvedValue(textPreview());
    focusEntry(entry());
    render(<PreviewPane />);
    expect(screen.getByText('notes.txt')).toHaveAttribute('title', '/dir/notes.txt');
  });

  it('tracks the cursor when several rows are selected', () => {
    invoke.mockResolvedValue(textPreview());
    const a = entry({ name: 'a.txt', path: '/dir/a.txt' });
    const b = entry({ name: 'b.txt', path: '/dir/b.txt' });
    useAppStore.setState({
      entries: [a, b],
      selected: new Set([a.path, b.path]),
      cursorPath: b.path,
    });

    render(<PreviewPane />);
    expect(screen.getByText('b.txt')).toBeInTheDocument();
    expect(screen.queryByText('a.txt')).not.toBeInTheDocument();
  });

  it('closes the panel from the header button', async () => {
    useAppStore.setState({ previewOpen: true });
    render(<PreviewPane />);

    await userEvent.click(screen.getByRole('button', { name: 'Close preview' }));
    expect(useAppStore.getState().previewOpen).toBe(false);
  });

  describe('text content', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    it('shows a loading state before the read resolves', () => {
      invoke.mockReturnValue(new Promise(() => {})); // never resolves
      focusEntry(entry());
      render(<PreviewPane />);

      act(() => { vi.advanceTimersByTime(150); });
      expect(screen.getByText('Loading…')).toBeInTheDocument();
    });

    it('renders the file content in the editor once the read resolves', async () => {
      invoke.mockResolvedValue(textPreview({ content: 'a\nb\nc\n', line_count: 3 }));
      focusEntry(entry());
      render(<PreviewPane />);
      await settlePreview();

      expect(invoke).toHaveBeenCalledWith('read_text_preview', { path: '/dir/notes.txt' });
      expect(codeView()).toHaveTextContent('a b c');
      // The filename drives grammar selection, so it must be passed through.
      expect(codeView()).toHaveAttribute('data-filename', 'notes.txt');
      expect(document.querySelector('.preview-subtitle')?.textContent).toContain('3 lines');
    });

    it('opens read-only by default', async () => {
      invoke.mockResolvedValue(textPreview());
      focusEntry(entry());
      render(<PreviewPane />);
      await settlePreview();

      expect(codeView()).toHaveAttribute('data-editable', 'false');
    });

    it('uses singular line wording for a one-line file', async () => {
      invoke.mockResolvedValue(textPreview({ content: 'only\n', line_count: 1 }));
      focusEntry(entry());
      render(<PreviewPane />);
      await settlePreview();

      expect(document.querySelector('.preview-subtitle')?.textContent).toContain('1 line');
      expect(document.querySelector('.preview-subtitle')?.textContent).not.toContain('1 lines');
    });

    it('asks Quick Look about a binary file, then shows a placeholder', async () => {
      invoke.mockImplementation((cmd: string) => Promise.resolve(
        cmd === 'quicklook_preview' ? null : textPreview({ content: '', is_binary: true, line_count: 0 }),
      ));
      // A `.bin` rather than an image: media kinds have their own renderer and
      // never reach the text reader at all.
      focusEntry(entry({ name: 'data.bin', path: '/dir/data.bin', ext: 'bin' }));
      render(<PreviewPane />);
      await settlePreview();

      await settlePreview(); // the Quick Look lookup, after the text read
      expect(invoke).toHaveBeenCalledWith('quicklook_preview', { path: '/dir/data.bin' });
      expect(screen.getByText('No preview available')).toBeInTheDocument();
      expect(screen.getByText(/BIN/)).toBeInTheDocument();
    });

    it('renders an Office document through Quick Look without reading it as text', async () => {
      const file = '/cache/qlpreview/ab/Deck.pptx.qlpreview/Preview.html';
      invoke.mockImplementation((cmd: string) => Promise.resolve(
        cmd === 'quicklook_preview' ? { file, kind: 'html' } : { path: '/dir', entries: [] },
      ));
      focusEntry(entry({ name: 'Deck.pptx', path: '/dir/Deck.pptx', ext: 'pptx' }));
      render(<PreviewPane />);
      await settlePreview();

      expect(invoke).not.toHaveBeenCalledWith('read_text_preview', expect.anything());
      const frame = screen.getByTitle('Preview of Deck.pptx');
      // Sandboxed: the slides' script may run, but nothing in it reaches the app.
      expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    });

    it('shows the truncation note for a capped read', async () => {
      invoke.mockResolvedValue(textPreview({ truncated: true }));
      focusEntry(entry());
      render(<PreviewPane />);
      await settlePreview();

      expect(screen.getByText(/showing the first/i)).toBeInTheDocument();
    });

    it('surfaces a read error', async () => {
      invoke.mockRejectedValue('Permission denied');
      focusEntry(entry());
      render(<PreviewPane />);
      await settlePreview();

      expect(screen.getByText("Can't preview this file")).toBeInTheDocument();
      expect(screen.getByText('Permission denied')).toBeInTheDocument();
    });

    it('refetches when the target changes and drops a stale response', async () => {
      let resolveFirst!: (v: TextPreview) => void;
      invoke.mockReturnValueOnce(new Promise(r => { resolveFirst = r; }));

      const a = entry({ name: 'a.txt', path: '/dir/a.txt' });
      const b = entry({ name: 'b.txt', path: '/dir/b.txt' });
      focusEntry(a);
      const { rerender } = render(<PreviewPane />);
      act(() => { vi.advanceTimersByTime(150); });

      // Switch targets before the first request resolves.
      invoke.mockResolvedValueOnce(textPreview({ content: 'second\n', line_count: 1 }));
      act(() => {
        useAppStore.setState({
          entries: [a, b],
          selected: new Set([b.path]),
          cursorPath: b.path,
        });
      });
      rerender(<PreviewPane />);
      await settlePreview();

      // The stale first response arrives late and must be ignored.
      await act(async () => {
        resolveFirst(textPreview({ content: 'first\n', line_count: 1 }));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(codeView()).toHaveTextContent('second');
      expect(codeView()).not.toHaveTextContent('first');
    });
  });

  describe('editing', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      // Any invoke that is not the preview read resolves benignly.
      invoke.mockImplementation((cmd: string) => {
        if (cmd === 'read_text_preview') return Promise.resolve(textPreview());
        if (cmd === 'write_text_file') {
          return Promise.resolve({ status: 'saved', modified: 999, size: 4 });
        }
        return Promise.resolve({ path: '/dir', entries: [] });
      });
    });

    async function openEditableFile() {
      focusEntry(entry());
      const result = render(<PreviewPane />);
      await settlePreview();
      return result;
    }

    it('opens a buffer for an editable file', async () => {
      await openEditableFile();
      expect(useAppStore.getState().buffers['/dir/notes.txt']).toMatchObject({
        baseline: 'hello\nworld\n',
        text: 'hello\nworld\n',
        baselineModified: 1_700_000_000,
      });
    });

    it('offers an edit toggle that makes the editor editable', async () => {
      await openEditableFile();
      expect(codeView()).toHaveAttribute('data-editable', 'false');

      await act(async () => {
        screen.getByRole('button', { name: 'Edit file' }).click();
      });

      expect(useAppStore.getState().editing).toBe(true);
      expect(codeView()).toHaveAttribute('data-editable', 'true');
    });

    it('shows Save and Revert only once the buffer is dirty', async () => {
      await openEditableFile();
      expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();

      await act(async () => {
        useAppStore.getState().updateBuffer('/dir/notes.txt', 'edited');
      });

      expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Revert' })).toBeInTheDocument();
    });

    it('renders the buffer text rather than the last read content', async () => {
      await openEditableFile();
      await act(async () => {
        useAppStore.getState().updateBuffer('/dir/notes.txt', 'my edit');
      });
      expect(codeView()).toHaveTextContent('my edit');
    });

    it('writes the file through the Save button', async () => {
      await openEditableFile();
      await act(async () => {
        useAppStore.getState().updateBuffer('/dir/notes.txt', 'saved text');
      });

      await act(async () => {
        screen.getByRole('button', { name: 'Save' }).click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(invoke).toHaveBeenCalledWith('write_text_file', {
        path: '/dir/notes.txt',
        content: 'saved text',
        expectedModified: 1_700_000_000,
      });
    });

    it('discards edits through the Revert button', async () => {
      await openEditableFile();
      await act(async () => {
        useAppStore.getState().updateBuffer('/dir/notes.txt', 'oops');
      });

      await act(async () => {
        screen.getByRole('button', { name: 'Revert' }).click();
      });

      expect(useAppStore.getState().buffers['/dir/notes.txt'].text).toBe('hello\nworld\n');
      expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    });

    // Writing back a partial read would delete everything past the cap, so
    // truncated files must not even get a buffer.
    it('refuses to edit a truncated file', async () => {
      invoke.mockImplementation((cmd: string) => {
        if (cmd === 'read_text_preview') {
          return Promise.resolve(textPreview({ truncated: true, total_size: 9_000_000 }));
        }
        return Promise.resolve({ path: '/dir', entries: [] });
      });

      focusEntry(entry());
      render(<PreviewPane />);
      await settlePreview();

      expect(useAppStore.getState().buffers['/dir/notes.txt']).toBeUndefined();
      expect(screen.queryByRole('button', { name: 'Edit file' })).not.toBeInTheDocument();
      expect(screen.getByText(/read-only because saving it would discard/i)).toBeInTheDocument();
    });

    it('does not offer editing for a binary file', async () => {
      invoke.mockImplementation((cmd: string) => {
        if (cmd === 'read_text_preview') {
          return Promise.resolve(textPreview({ content: '', is_binary: true }));
        }
        return Promise.resolve({ path: '/dir', entries: [] });
      });

      focusEntry(entry());
      render(<PreviewPane />);
      await settlePreview();

      expect(screen.queryByRole('button', { name: 'Edit file' })).not.toBeInTheDocument();
      expect(useAppStore.getState().buffers['/dir/notes.txt']).toBeUndefined();
    });

    it('marks the title with a dot while unsaved', async () => {
      await openEditableFile();
      expect(document.querySelector('.preview-dirty-dot')).toBeNull();

      await act(async () => {
        useAppStore.getState().updateBuffer('/dir/notes.txt', 'x');
      });

      expect(document.querySelector('.preview-dirty-dot')).not.toBeNull();
    });

    describe('conflict banner', () => {
      async function provokeConflict() {
        invoke.mockImplementation((cmd: string) => {
          if (cmd === 'read_text_preview') return Promise.resolve(textPreview());
          if (cmd === 'write_text_file') {
            return Promise.resolve({ status: 'conflict', disk_modified: 1_700_009_999 });
          }
          return Promise.resolve({ path: '/dir', entries: [] });
        });

        focusEntry(entry());
        render(<PreviewPane />);
        await settlePreview();
        await act(async () => {
          useAppStore.getState().updateBuffer('/dir/notes.txt', 'mine');
        });
        await act(async () => {
          await useAppStore.getState().saveBuffer('/dir/notes.txt');
        });
      }

      it('warns instead of overwriting', async () => {
        await provokeConflict();

        expect(screen.getByRole('alert')).toHaveTextContent(/changed on disk/i);
        expect(screen.getByRole('button', { name: 'Overwrite' })).toBeInTheDocument();
        expect(useAppStore.getState().buffers['/dir/notes.txt'].text).toBe('mine');
      });

      it('forces the write when Overwrite is chosen', async () => {
        await provokeConflict();

        invoke.mockImplementation((cmd: string) => {
          if (cmd === 'write_text_file') {
            return Promise.resolve({ status: 'saved', modified: 1_700_010_000, size: 4 });
          }
          return Promise.resolve({ path: '/dir', entries: [] });
        });

        await act(async () => {
          screen.getByRole('button', { name: 'Overwrite' }).click();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(invoke).toHaveBeenCalledWith('write_text_file', {
          path: '/dir/notes.txt', content: 'mine', expectedModified: null,
        });
        expect(useAppStore.getState().conflict).toBeNull();
      });

      it('can be dismissed, keeping the edits', async () => {
        await provokeConflict();

        await act(async () => {
          screen.getByRole('button', { name: 'Cancel' }).click();
        });

        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(useAppStore.getState().buffers['/dir/notes.txt'].text).toBe('mine');
      });
    });
  });

  describe('media routing', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      invoke.mockResolvedValue(textPreview());
    });

    // Pulling a 40 MB video through IPC only to learn it is not text is waste.
    it.each([
      ['photo.png', 'png', 'img'],
      ['clip.mp4', 'mp4', 'video'],
      ['song.mp3', 'mp3', 'audio'],
      ['doc.pdf', 'pdf', 'embed'],
    ])('renders %s from the asset protocol without reading it as text', async (name, ext, tag) => {
      focusEntry(entry({ name, path: `/dir/${name}`, ext }));
      const { container } = render(<PreviewPane />);
      await settlePreview();

      // A PDF first asks PDFKit for its page count (stubbed to fail here, so
      // the system viewer stands in) — one more settle for that answer.
      await settlePreview();
      expect(container.querySelector(tag)).not.toBeNull();
      expect(invoke).not.toHaveBeenCalledWith('read_text_preview', expect.anything());
      expect(screen.queryByTestId('code-view')).not.toBeInTheDocument();
    });

    it('still shows name and size in the header for media', async () => {
      focusEntry(entry({ name: 'photo.png', path: '/dir/photo.png', ext: 'png', size: 2048 }));
      render(<PreviewPane />);
      await settlePreview();

      expect(screen.getByText('photo.png')).toBeInTheDocument();
      expect(screen.getByText(/2\.0 KB/)).toBeInTheDocument();
    });

    it('offers no editing for media', async () => {
      focusEntry(entry({ name: 'photo.png', path: '/dir/photo.png', ext: 'png' }));
      render(<PreviewPane />);
      await settlePreview();

      expect(screen.queryByRole('button', { name: 'Edit file' })).not.toBeInTheDocument();
    });

    it('reads a zip as text so the binary card explains it', async () => {
      invoke.mockImplementation((cmd: string) => Promise.resolve(
        cmd === 'quicklook_preview' ? null : textPreview({ content: '', is_binary: true }),
      ));
      focusEntry(entry({ name: 'a.zip', path: '/dir/a.zip', ext: 'zip' }));
      render(<PreviewPane />);
      await settlePreview();

      await settlePreview();
      expect(invoke).toHaveBeenCalledWith('read_text_preview', { path: '/dir/a.zip' });
      expect(screen.getByText('No preview available')).toBeInTheDocument();
    });
  });

  describe('markdown', () => {
    const md = () => entry({ name: 'README.md', path: '/dir/README.md', ext: 'md' });

    beforeEach(() => {
      vi.useFakeTimers();
      invoke.mockImplementation((cmd: string) => {
        if (cmd === 'read_text_preview') {
          return Promise.resolve(textPreview({ content: '# Hello\n\nSome text.\n' }));
        }
        return Promise.resolve({ path: '/dir', entries: [] });
      });
    });

    it('renders Markdown rather than showing source by default', async () => {
      focusEntry(md());
      render(<PreviewPane />);
      await settlePreview();

      const view = screen.getByTestId('markdown-view');
      expect(view).toHaveTextContent('# Hello');
      expect(view).toHaveAttribute('data-path', '/dir/README.md');
      expect(screen.queryByTestId('code-view')).not.toBeInTheDocument();
    });

    it('switches to source and back', async () => {
      focusEntry(md());
      render(<PreviewPane />);
      await settlePreview();

      await act(async () => { screen.getByRole('button', { name: 'Source' }).click(); });
      expect(screen.getByTestId('code-view')).toHaveTextContent('# Hello');
      expect(screen.queryByTestId('markdown-view')).not.toBeInTheDocument();

      await act(async () => { screen.getByRole('button', { name: 'Rendered' }).click(); });
      expect(screen.getByTestId('markdown-view')).toBeInTheDocument();
    });

    // Editing rendered HTML makes no sense, so edit mode implies source.
    it('shows source when edit mode is on', async () => {
      focusEntry(md());
      render(<PreviewPane />);
      await settlePreview();

      await act(async () => {
        screen.getByRole('button', { name: 'Edit file' }).click();
      });

      expect(screen.getByTestId('code-view')).toBeInTheDocument();
      expect(screen.getByTestId('code-view')).toHaveAttribute('data-editable', 'true');
    });

    it('is editable like any other text file', async () => {
      focusEntry(md());
      render(<PreviewPane />);
      await settlePreview();

      expect(useAppStore.getState().buffers['/dir/README.md']).toMatchObject({
        text: '# Hello\n\nSome text.\n',
      });
    });

    it('hides the footer in rendered mode and shows it in source mode', async () => {
      focusEntry(md());
      const { container } = render(<PreviewPane />);
      await settlePreview();
      expect(container.querySelector('.preview-footer')).toBeNull();

      await act(async () => { screen.getByRole('button', { name: 'Source' }).click(); });
      expect(container.querySelector('.preview-footer')).not.toBeNull();
    });
  });

  describe('footer', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      invoke.mockImplementation((cmd: string) => {
        if (cmd === 'read_text_preview') {
          return Promise.resolve(textPreview({ content: 'a\nb\nc\n', line_count: 3 }));
        }
        return Promise.resolve({ path: '/dir', entries: [] });
      });
    });

    it('reports the line count and encoding for a text file', async () => {
      focusEntry(entry({ name: 'main.rs', path: '/dir/main.rs', ext: 'rs' }));
      render(<PreviewPane />);
      await settlePreview();

      expect(screen.getByRole('button', { name: '3 lines' })).toBeInTheDocument();
      expect(screen.getByText('UTF-8')).toBeInTheDocument();
      // The language label is reported by the editor, which is stubbed here;
      // that wiring is covered in src/editor/CodeView.test.tsx.
    });

    it('badges an unsaved buffer', async () => {
      focusEntry(entry());
      render(<PreviewPane />);
      await settlePreview();
      expect(screen.queryByText('Modified')).not.toBeInTheDocument();

      await act(async () => {
        useAppStore.getState().updateBuffer('/dir/notes.txt', 'changed');
      });
      expect(screen.getByText('Modified')).toBeInTheDocument();
    });

    it('badges a partially loaded file', async () => {
      invoke.mockResolvedValue(textPreview({ truncated: true, total_size: 9_000_000 }));
      focusEntry(entry());
      render(<PreviewPane />);
      await settlePreview();

      expect(screen.getByText('Partial')).toBeInTheDocument();
    });

    it('is absent for media, which has no cursor or language', async () => {
      focusEntry(entry({ name: 'photo.png', path: '/dir/photo.png', ext: 'png' }));
      const { container } = render(<PreviewPane />);
      await settlePreview();

      expect(container.querySelector('.preview-footer')).toBeNull();
    });

    it('is absent when nothing is selected', () => {
      const { container } = render(<PreviewPane />);
      expect(container.querySelector('.preview-footer')).toBeNull();
    });
  });
});

describe('zoom', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    invoke.mockResolvedValue(textPreview());
  });

  const level = () => screen.getByRole('button', { name: /^Zoom \d+%/ });

  it('steps through zoom levels and back to fit', async () => {
    focusEntry(entry({ name: 'doc.pdf', path: '/dir/doc.pdf', ext: 'pdf' }));
    const { container } = render(<PreviewPane />);
    await settlePreview();

    expect(level()).toHaveTextContent('100%');
    act(() => { screen.getByRole('button', { name: 'Zoom in' }).click(); });
    act(() => { screen.getByRole('button', { name: 'Zoom in' }).click(); });
    expect(level()).toHaveTextContent('125%');
    const body = container.querySelector('.preview-body') as HTMLElement;
    expect(body).toHaveClass('is-zoomed');
    expect(body.style.getPropertyValue('--pz')).toBe('1.25');

    act(() => { level().click(); });
    expect(level()).toHaveTextContent('100%');
    expect(body).not.toHaveClass('is-zoomed');
  });

  it('opens each file fitted', async () => {
    const a = entry({ name: 'a.pdf', path: '/dir/a.pdf', ext: 'pdf' });
    const b = entry({ name: 'b.pdf', path: '/dir/b.pdf', ext: 'pdf' });
    useAppStore.setState({ entries: [a, b], selected: new Set([a.path]), cursorPath: a.path });
    render(<PreviewPane />);
    await settlePreview();
    act(() => { screen.getByRole('button', { name: 'Zoom in' }).click(); });
    expect(level()).toHaveTextContent('110%');

    act(() => { useAppStore.setState({ selected: new Set([b.path]), cursorPath: b.path }); });
    await settlePreview();
    expect(level()).toHaveTextContent('100%');
  });

  it('takes ⌘+ / ⌘− / ⌘0 only in its own window', async () => {
    focusEntry(entry({ name: 'doc.pdf', path: '/dir/doc.pdf', ext: 'pdf' }));
    const { unmount } = render(<PreviewPane />);
    await settlePreview();
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: '=', metaKey: true })); });
    expect(level()).toHaveTextContent('100%'); // ⌘+ sizes icons in a file window
    unmount();

    render(<PreviewPane standalone />);
    await settlePreview();
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: '=', metaKey: true })); });
    expect(level()).toHaveTextContent('110%');
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: '-', metaKey: true })); });
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: '-', metaKey: true })); });
    expect(level()).toHaveTextContent('90%');
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: '0', metaKey: true })); });
    expect(level()).toHaveTextContent('100%');
  });

  it('zooms video too', async () => {
    focusEntry(entry({ name: 'clip.mp4', path: '/dir/clip.mp4', ext: 'mp4' }));
    render(<PreviewPane />);
    await settlePreview();
    expect(level()).toHaveTextContent('100%');
  });

  it('offers no zoom for audio or folders', async () => {
    for (const e of [
      entry({ name: 'song.mp3', path: '/dir/song.mp3', ext: 'mp3' }),
      entry({ name: 'sub', path: '/dir/sub', ext: '', is_dir: true }),
    ]) {
      focusEntry(e);
      const { unmount } = render(<PreviewPane />);
      await settlePreview();
      expect(screen.queryByRole('group', { name: 'Zoom' })).toBeNull();
      unmount();
    }
  });
});
