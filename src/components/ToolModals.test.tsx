import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke, convertFileSrc: (p: string) => p }));
vi.mock('@tauri-apps/api/event', () => ({ listen: () => Promise.resolve(() => {}), emitTo: () => Promise.resolve() }));

import { useAppStore } from '../store';
import { ToolModals } from './ToolModals';
import { closeTopDialog, Modal } from './tools/Modal';

beforeEach(() => {
  invoke.mockReset();
  useAppStore.setState({ toolModal: null, dupesOpen: false, dupeGroups: [], dupeChecked: new Set() });
});

describe('ToolModals without tool windows (tests, the browser shim)', () => {
  it('shows Find Duplicates in the page, scanning the folder, and closes with it', async () => {
    invoke.mockImplementation((cmd: string) =>
      Promise.resolve(cmd === 'find_duplicates' ? [{ size: 5, paths: ['/d/a.txt', '/d/b.txt'] }] : null));
    render(<ToolModals />);
    act(() => useAppStore.getState().openToolModal({ kind: 'dupes', dir: '/d' }));
    expect(screen.getByRole('dialog', { name: 'Duplicate Files' })).toBeInTheDocument();
    await waitFor(() => expect(useAppStore.getState().dupesScanning).toBe(false));
    expect(invoke.mock.calls.filter(c => c[0] === 'find_duplicates')).toEqual([['find_duplicates', { path: '/d' }]]);

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(useAppStore.getState().dupesOpen).toBe(false);
    expect(useAppStore.getState().toolModal).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('closeTopDialog', () => {
  it('closes the innermost open dialog through its own onClose', () => {
    const outer = vi.fn();
    const inner = vi.fn();
    const { rerender } = render(
      <Modal title="Outer" onClose={outer}>
        <Modal title="Inner" onClose={inner}>x</Modal>
      </Modal>,
    );
    expect(closeTopDialog()).toBe(true);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();

    rerender(<Modal title="Outer" onClose={outer}>y</Modal>);
    closeTopDialog();
    expect(outer).toHaveBeenCalledTimes(1);

    rerender(<div />);
    expect(closeTopDialog()).toBe(false);
  });
});
