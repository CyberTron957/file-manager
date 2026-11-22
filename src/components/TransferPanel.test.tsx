import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useAppStore } from '../store';
import type { TransferJob } from '../types';
import { AUTO_DISMISS_MS, TransferPanel } from './TransferPanel';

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
    useAppStore.setState({ jobs: [job({ id: 'a' }), job({ id: 'b', label: 'other', phase: 'done', movedCount: 1 })] });
    render(<TransferPanel />);
    expect(screen.getByText('Copying')).toBeInTheDocument();
    expect(screen.getByText('Copied')).toBeInTheDocument();
    expect(screen.getByText('Done · 1 item')).toBeInTheDocument();
  });

  it('auto-dismisses a clean success but keeps failures and cancellations', () => {
    useAppStore.setState({ jobs: [
      job({ id: 'ok', phase: 'done', movedCount: 1 }),
      job({ id: 'bad', label: 'bad', phase: 'failed', failedCount: 1 }),
      job({ id: 'stop', label: 'stop', phase: 'cancelled' }),
    ] });
    render(<TransferPanel />);
    act(() => { vi.advanceTimersByTime(AUTO_DISMISS_MS + 10); });
    expect(useAppStore.getState().jobs.map(j => j.id)).toEqual(['bad', 'stop']);
  });

  it('holds the dismissal while the pointer is over the panel', () => {
    useAppStore.setState({ jobs: [job({ id: 'ok', phase: 'done', movedCount: 1 })] });
    const { container } = render(<TransferPanel />);
    fireEvent.mouseEnter(container.querySelector('.transfer-panel')!);
    act(() => { vi.advanceTimersByTime(AUTO_DISMISS_MS * 2); });
    expect(useAppStore.getState().jobs).toHaveLength(1);
    fireEvent.mouseLeave(container.querySelector('.transfer-panel')!);
    act(() => { vi.advanceTimersByTime(AUTO_DISMISS_MS + 10); });
    expect(useAppStore.getState().jobs).toHaveLength(0);
  });
});
