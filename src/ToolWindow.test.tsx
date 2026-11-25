import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import type { FileEntry } from './types';
import type { ToolShow } from './toolWindows';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke, convertFileSrc: (p: string) => p }));

// Events to and from the tool window: what it sends is recorded, what it
// listens for can be fired.
const emitTo = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const { handlers, listen } = vi.hoisted(() => {
  const handlers = new Map<string, (e: { payload: unknown }) => void>();
  const listen = (event: string, cb: (e: { payload: unknown }) => void) => {
    handlers.set(event, cb);
    return Promise.resolve(() => {});
  };
  return { handlers, listen };
});
vi.mock('@tauri-apps/api/event', () => ({ emitTo, listen }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ label: 'tool-1', listen, startDragging: () => Promise.resolve() }),
}));

import { useAppStore } from './store';
import { startToolWindow, ToolWindow } from './ToolWindow';
import { modalPaths, toolShowFor } from './toolWindows';

const file = (path: string, size = 10): FileEntry => ({
  name: path.split('/').pop()!, path, is_dir: false, size, modified: 0, ext: 'png', is_hidden: false, is_symlink: false,
});

const fire = (event: string, payload?: unknown) => act(() => { handlers.get(event)?.({ payload }); });
const sent = (event: string) => emitTo.mock.calls.filter(c => (c as unknown[])[1] === event).map(c => (c as unknown[])[2]);
const called = (cmd: string) => invoke.mock.calls.filter(c => c[0] === cmd);

function showMessage(over: Partial<ToolShow> = {}): string {
  return JSON.stringify({
    modal: { kind: 'ocrText', path: '/d/scan.png', text: 'hello there' },
    parent: 'win-1',
    currentPath: '/d',
    showHidden: false,
    entries: [file('/d/scan.png')],
    selected: ['/d/scan.png'],
    cursorPath: '/d/scan.png',
    ...over,
  } satisfies ToolShow);
}

beforeAll(() => {
  invoke.mockImplementation((cmd: string) => {
    if (cmd === 'tool_window_ready') return Promise.resolve(null);
    if (cmd === 'list_directory') return Promise.resolve({ path: '/d', entries: [file('/d/scan.png'), file('/d/scan ocr.txt')] });
    if (cmd === 'free_names') return Promise.resolve(['scan ocr.txt']);
    return Promise.resolve(null);
  });
  startToolWindow();
});

beforeEach(() => {
  vi.useRealTimers();
  emitTo.mockClear();
  invoke.mockClear();
});

describe('a tool window', () => {
  it('asks for its dialog once it listens, and shows the one it is sent', async () => {
    expect(document.documentElement.classList.contains('tool-window')).toBe(true);
    expect(handlers.has('tool:show')).toBe(true);

    vi.useFakeTimers();
    render(<ToolWindow />);
    fire('tool:show', showMessage());
    const s = useAppStore.getState();
    expect(s.toolModal).toEqual({ kind: 'ocrText', path: '/d/scan.png', text: 'hello there' });
    expect(s.currentPath).toBe('/d');
    expect([...s.selected]).toEqual(['/d/scan.png']);
    expect(screen.getByRole('dialog', { name: 'Text Found in Image' })).toBeInTheDocument();
    // Setting up from the file window's state isn't echoed back to it.
    expect(sent('tool:select')).toEqual([]);

    // Laid out, it asks to be fitted and shown.
    await act(async () => { vi.advanceTimersByTime(40); });
    expect(called('tool_window_reveal')).toEqual([
      ['tool_window_reveal', expect.objectContaining({ title: 'Text Found in Image', large: false })],
    ]);
  });

  it('sends the file window what the dialog changes, and its messages after it closes', async () => {
    render(<ToolWindow />); // still showing the dialog from the last test
    // A tool wrote a file: the file window refreshes and selects it.
    await act(async () => { await useAppStore.getState().refresh(); });
    await act(async () => { await new Promise(r => setTimeout(r, 5)); });
    expect(sent('tool:refresh')).toHaveLength(1);
    act(() => useAppStore.setState({ selected: new Set(['/d/scan ocr.txt']), cursorPath: '/d/scan ocr.txt' }));
    expect(sent('tool:select')).toEqual([{ dir: '/d', paths: ['/d/scan ocr.txt'], cursor: '/d/scan ocr.txt' }]);
    // A file merely going away isn't a selection to send.
    act(() => useAppStore.setState({ selected: new Set() }));
    expect(sent('tool:select')).toHaveLength(1);

    // Messages show here while the dialog is open…
    act(() => useAppStore.getState().addToast('Saved “scan ocr.txt”', 'success'));
    expect(screen.getByText('Saved “scan ocr.txt”')).toBeInTheDocument();
    expect(sent('tool:toasts')).toEqual([]);

    // …and move to the file window when it closes, which hides this window.
    act(() => useAppStore.getState().closeToolModal());
    expect(sent('tool:toasts')).toEqual([[{ message: 'Saved “scan ocr.txt”', type: 'success' }]]);
    expect(called('tool_window_close')).toHaveLength(1);
    expect(screen.queryByRole('dialog')).toBeNull();

    // Anything said after closing goes straight there.
    act(() => useAppStore.getState().addToast('Finished', 'info'));
    expect(sent('tool:toasts')[1]).toEqual([{ message: 'Finished', type: 'info' }]);

    // Hidden: nothing of the last dialog is kept.
    fire('tool:hidden');
    expect(useAppStore.getState().entries).toEqual([]);
    expect(useAppStore.getState().currentPath).toBe('/d');
  });

  it('closes through the dialog when the window is closed', () => {
    render(<ToolWindow />);
    fire('tool:show', showMessage());
    expect(useAppStore.getState().toolModal).not.toBeNull();
    fire('tool:close-request');
    expect(useAppStore.getState().toolModal).toBeNull();
    expect(called('tool_window_close')).toHaveLength(1);
  });

  it('takes the file window to a folder a dialog goes to', async () => {
    render(<ToolWindow />);
    fire('tool:show', showMessage());
    await act(async () => { await useAppStore.getState().revealPath('/e/found.txt'); });
    const last = sent('tool:select').pop();
    expect(last).toEqual({ dir: '/e', paths: ['/e/found.txt'], cursor: '/e/found.txt' });
    act(() => useAppStore.getState().closeToolModal());
  });
});

describe('the message that opens a tool window', () => {
  it('carries only the listing entries of the dialog\'s own files', () => {
    useAppStore.setState({
      currentPath: '/d',
      entries: [file('/d/a.png', 1), file('/d/b.png', 2), file('/d/c.png', 3)],
      selected: new Set(['/d/a.png', '/d/b.png']),
      cursorPath: '/d/b.png',
    });
    const show = toolShowFor({ kind: 'image', paths: ['/d/a.png', '/d/b.png'] }, 'win-2');
    expect(show.entries.map(e => e.path)).toEqual(['/d/a.png', '/d/b.png']);
    expect(show.selected).toEqual(['/d/a.png', '/d/b.png']);
    expect(show.parent).toBe('win-2');
    expect(modalPaths({ kind: 'compareFolders', left: '/x', right: '/y' })).toEqual(['/x', '/y']);
    expect(modalPaths({ kind: 'find', dir: '/z' })).toEqual(['/z']);
  });
});
