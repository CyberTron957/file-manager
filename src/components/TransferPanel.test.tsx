import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useAppStore } from '../store';
import type { TransferJob } from '../types';
import { AUTO_DISMISS_MS, SHOW_AFTER_MS, TransferPanel } from './TransferPanel';

function job(over: Partial<TransferJob>): TransferJob {
  return {
    id: 'j1', label: 'pile', copy: true, destDir: '/d', phase: 'running',
    totalItems: 1, totalBytes: 10, doneItems: 0, doneBytes: 0, current: '',
    bytesPerSec: 0, movedCount: 0, failedCount: 0, startedAt: 0,
    ...over,
  };
}

describe('TransferPanel', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); useAppStore.setState({ jobs: [] }); });

  it('uses past tense once a job is done, present while it runs', () => {
    useAppStore.setState({ jobs: [job({ id: 'a' }), job({ id: 'b', label: 'other' })] });
    render(<TransferPanel />);
    act(() => { useAppStore.setState({ jobs: [job({ id: 'a' }), job({ id: 'b', label: 'other', phase: 'done', movedCount: 1 })] }); });
    expect(screen.getByText('Copying')).toBeInTheDocument();
    expect(screen.getByText('Copied')).toBeInTheDocument();
    expect(screen.getByText('Done · 1 item')).toBeInTheDocument();
  });

  it('auto-dismisses a clean success but keeps failures and cancellations', () => {
    useAppStore.setState({ jobs: [job({ id: 'ok' })] });
    render(<TransferPanel />);
    act(() => { useAppStore.setState({ jobs: [
      job({ id: 'ok', phase: 'done', movedCount: 1 }),
      job({ id: 'bad', label: 'bad', phase: 'failed', failedCount: 1 }),
      job({ id: 'stop', label: 'stop', phase: 'cancelled' }),
    ] }); });
    expect(screen.getByText('Copied')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(AUTO_DISMISS_MS + 10); });
    expect(useAppStore.getState().jobs.map(j => j.id)).toEqual(['bad', 'stop']);
  });

  it('holds the dismissal while the pointer is over the panel', () => {
    useAppStore.setState({ jobs: [job({ id: 'ok' })] });
    const { container } = render(<TransferPanel />);
    act(() => { useAppStore.setState({ jobs: [job({ id: 'ok', phase: 'done', movedCount: 1 })] }); });
    fireEvent.mouseEnter(container.querySelector('.transfer-panel')!);
    act(() => { vi.advanceTimersByTime(AUTO_DISMISS_MS * 2); });
    expect(useAppStore.getState().jobs).toHaveLength(1);
    fireEvent.mouseLeave(container.querySelector('.transfer-panel')!);
    act(() => { vi.advanceTimersByTime(AUTO_DISMISS_MS + 10); });
    expect(useAppStore.getState().jobs).toHaveLength(0);
  });

  it('leaves quick copies to the toast, and shows ones that take a while', () => {
    const t0 = Date.now();
    useAppStore.setState({ jobs: [job({ id: 'q', startedAt: t0 })] });
    const { container } = render(<TransferPanel />);
    expect(container.querySelector('.transfer-panel')).toBeNull();
    // Over before it was due: never shown, and gone from the list.
    act(() => { useAppStore.setState({ jobs: [job({ id: 'q', startedAt: t0, phase: 'done', movedCount: 1 })] }); });
    expect(container.querySelector('.transfer-panel')).toBeNull();
    expect(useAppStore.getState().jobs).toHaveLength(0);

    act(() => { useAppStore.setState({ jobs: [job({ id: 'slow', startedAt: Date.now() })] }); });
    expect(container.querySelector('.transfer-panel')).toBeNull();
    act(() => { vi.advanceTimersByTime(SHOW_AFTER_MS + 20); });
    expect(container.querySelector('.transfer-panel')).not.toBeNull();
  });

  it.each(['verifying', 'finishing'] as const)('keeps %s active until the move is safe', phase => {
    useAppStore.setState({ jobs: [job({ phase, copy: false, doneBytes: 10 })] });
    render(<TransferPanel />);
    expect(screen.getByText('Keep both drives connected until done.')).toBeInTheDocument();
    expect(screen.getByTitle('Cancel')).toBeInTheDocument();
    expect(screen.queryByText(/100%/)).toBeNull();
  });

  it('shows a failure straight away', () => {
    useAppStore.setState({ jobs: [job({ id: 'bad', startedAt: Date.now(), phase: 'failed', failedCount: 2 })] });
    render(<TransferPanel />);
    expect(screen.getByText(/Failed — 2 errors/)).toBeInTheDocument();
  });

  it('starts as one line with a progress bar in a small window', () => {
    const mm = vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    vi.stubGlobal('matchMedia', mm);
    try {
      useAppStore.setState({ jobs: [job({ id: 'a', label: 'Photos', totalBytes: 100, doneBytes: 25 })] });
      const { container } = render(<TransferPanel />);
      expect(container.querySelector('.transfer-panel.collapsed')).not.toBeNull();
      expect(container.querySelector('.transfer-row')).toBeNull();
      expect(screen.getByText('Copying Photos')).toBeInTheDocument();
      expect(screen.getByText('· 25%', { exact: false })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /Copying Photos/ }));
      expect(container.querySelector('.transfer-row')).not.toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
