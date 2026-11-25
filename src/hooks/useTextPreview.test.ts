import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { TextPreview } from '../types';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

import { useTextPreview } from './useTextPreview';

function textPreview(over: Partial<TextPreview> = {}): TextPreview {
  return {
    content: 'hi\n',
    truncated: false,
    is_binary: false,
    line_count: 1,
    total_size: 3,
    modified: 1_700_000_000,
    ...over,
  };
}

beforeEach(() => {
  invoke.mockReset();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

async function settle() {
  await act(async () => {
    vi.advanceTimersByTime(150);
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('useTextPreview', () => {
  it('stays idle for a null path and makes no request', () => {
    const { result } = renderHook(() => useTextPreview(null));
    expect(result.current.status).toBe('idle');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('moves to loading immediately, then ready once debounced', async () => {
    invoke.mockResolvedValue(textPreview());
    const { result } = renderHook(() => useTextPreview('/a.txt'));

    expect(result.current.status).toBe('loading');
    expect(invoke).not.toHaveBeenCalled(); // debounced

    await settle();
    expect(invoke).toHaveBeenCalledWith('read_text_preview', { path: '/a.txt' });
    expect(result.current.status).toBe('ready');
    expect(result.current.data?.content).toBe('hi\n');
  });

  it('does not fire the request until the debounce elapses', () => {
    invoke.mockResolvedValue(textPreview());
    renderHook(() => useTextPreview('/a.txt'));
    act(() => { vi.advanceTimersByTime(50); });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('cancels a pending request when the path changes before the debounce fires', async () => {
    invoke.mockResolvedValue(textPreview());
    const { rerender } = renderHook(({ path }) => useTextPreview(path), {
      initialProps: { path: '/a.txt' as string | null },
    });

    act(() => { vi.advanceTimersByTime(50); });
    rerender({ path: '/b.txt' });
    await settle();

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('read_text_preview', { path: '/b.txt' });
  });

  it('discards a stale response that resolves after a newer request started', async () => {
    let resolveFirst!: (v: TextPreview) => void;
    invoke.mockReturnValueOnce(new Promise(r => { resolveFirst = r; }));

    const { result, rerender } = renderHook(({ path }) => useTextPreview(path), {
      initialProps: { path: '/a.txt' as string | null },
    });
    await settle();

    invoke.mockResolvedValueOnce(textPreview({ content: 'second' }));
    rerender({ path: '/b.txt' });
    await settle();
    expect(result.current.data?.content).toBe('second');

    await act(async () => {
      resolveFirst(textPreview({ content: 'first' }));
      await Promise.resolve();
    });
    expect(result.current.data?.content).toBe('second');
  });

  it('resets to idle when the path becomes null', async () => {
    invoke.mockResolvedValue(textPreview());
    const { result, rerender } = renderHook(({ path }) => useTextPreview(path), {
      initialProps: { path: '/a.txt' as string | null },
    });
    await settle();
    expect(result.current.status).toBe('ready');

    rerender({ path: null });
    expect(result.current.status).toBe('idle');
    expect(result.current.data).toBeNull();
  });

  it('reports an error status with the message on failure', async () => {
    invoke.mockRejectedValue('boom');
    const { result } = renderHook(() => useTextPreview('/a.txt'));
    await settle();

    expect(result.current.status).toBe('error');
    expect(result.current.error).toBe('boom');
    expect(result.current.data).toBeNull();
  });

  it('clears a previous error when a later request succeeds', async () => {
    invoke.mockRejectedValueOnce('boom');
    const { result, rerender } = renderHook(({ path }) => useTextPreview(path), {
      initialProps: { path: '/a.txt' as string | null },
    });
    await settle();
    expect(result.current.status).toBe('error');

    invoke.mockResolvedValueOnce(textPreview());
    rerender({ path: '/b.txt' });
    await settle();

    expect(result.current.status).toBe('ready');
    expect(result.current.error).toBeNull();
  });

  it('re-reads the same file when it changes on disk, keeping the old text up meanwhile', async () => {
    invoke.mockResolvedValueOnce(textPreview({ content: 'old\n' }));
    const { result, rerender } = renderHook(({ v }) => useTextPreview('/a.txt', v), {
      initialProps: { v: '1-4' },
    });
    await settle();
    expect(result.current.data?.content).toBe('old\n');

    invoke.mockResolvedValueOnce(textPreview({ content: 'new\n' }));
    rerender({ v: '2-4' });
    // No "Loading…" flash while the fresh read is in flight.
    expect(result.current.status).toBe('ready');
    expect(result.current.data?.content).toBe('old\n');

    await settle();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(result.current.data?.content).toBe('new\n');
  });
});
