import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { FileEntry } from './types';

/**
 * The Tauri bridge is unavailable under jsdom, so `invoke` is mocked and each
 * test steers the thumbnail backend's responses directly.
 */
const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

import { thumbable, useThumb, __resetThumbs, MAX_IN_FLIGHT, LRU_MAX } from './thumbs';

function entry(over: Partial<FileEntry> = {}): FileEntry {
  return {
    name: 'a.jpg',
    path: '/dir/a.jpg',
    is_dir: false,
    size: 1,
    modified: 1,
    ext: 'jpg',
    is_hidden: false,
    is_symlink: false,
    ...over,
  };
}

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).buffer;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).buffer;

interface Call {
  args: { path: string; size: number };
  resolve: (v: ArrayBuffer) => void;
  reject: (e: unknown) => void;
}

/** invoke() returns a promise per call, parked in `calls` for manual resolution. */
function queuedInvokes(): Call[] {
  const calls: Call[] = [];
  invoke.mockImplementation((_cmd: string, args: { path: string; size: number }) => {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      calls.push({ args, resolve, reject });
    });
  });
  return calls;
}

let urlSeq = 0;
let createUrl: ReturnType<typeof vi.fn>;
let revokeUrl: ReturnType<typeof vi.fn>;

beforeEach(() => {
  invoke.mockReset();
  urlSeq = 0;
  createUrl = vi.fn(() => `blob:mock-${++urlSeq}`);
  revokeUrl = vi.fn();
  // jsdom lacks object-URL support — stub it per test.
  Object.defineProperty(URL, 'createObjectURL', { value: createUrl, configurable: true });
  Object.defineProperty(URL, 'revokeObjectURL', { value: revokeUrl, configurable: true });
  Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true });
  __resetThumbs();
  // The reset revokes URLs cached by the previous test — don't count them.
  revokeUrl.mockClear();
});

describe('thumbable', () => {
  it('accepts image and document types', () => {
    for (const ext of ['jpg', 'png', 'heic', 'svg', 'pdf', 'docx', 'mov', 'key']) {
      expect(thumbable(entry({ ext })), ext).toBe(true);
    }
  });

  it('rejects dirs, archives, members and plain files', () => {
    expect(thumbable(entry({ is_dir: true, ext: '' }))).toBe(false);
    expect(thumbable(entry({ path: '/x/y.zip', name: 'y.zip', ext: 'zip' }))).toBe(false);
    expect(thumbable(entry({ path: '/x/y.zip/pic.png', name: 'pic.png', ext: 'png' }))).toBe(false);
    expect(thumbable(entry({ ext: 'txt' }))).toBe(false);
    expect(thumbable(entry({ ext: 'rs' }))).toBe(false);
  });
});

describe('useThumb', () => {
  it('requests a retina-snapped pixel size', async () => {
    const calls = queuedInvokes();
    renderHook(() => useThumb(entry(), 32));
    // 32 CSS px at 1x rounds up to the 64 bucket.
    expect(calls[0].args).toEqual({ path: '/dir/a.jpg', size: 64 });
  });

  it('snaps up past the next bucket on high-dpi displays', () => {
    Object.defineProperty(window, 'devicePixelRatio', { value: 3, configurable: true });
    const calls = queuedInvokes();
    renderHook(() => useThumb(entry(), 40));
    // 40 * 3 = 120 → 128 bucket.
    expect(calls[0].args.size).toBe(128);
  });

  it('returns the object URL once the bytes arrive', async () => {
    const calls = queuedInvokes();
    const { result, unmount } = renderHook(() => useThumb(entry(), 32));
    expect(result.current).toBeNull();
    await act(async () => { calls[0].resolve(JPEG); });
    expect(result.current).toBe('blob:mock-1');
    // JPEG magic → image/jpeg blob type.
    const blob = createUrl.mock.calls[0][0] as Blob;
    expect(blob.type).toBe('image/jpeg');
    unmount();
  });

  it('caps concurrent invokes at MAX_IN_FLIGHT', () => {
    const calls = queuedInvokes();
    const hooks = Array.from({ length: MAX_IN_FLIGHT + 2 }, (_, i) =>
      renderHook(() => useThumb(entry({ path: `/d/f${i}.jpg`, name: `f${i}.jpg` }), 32)));
    expect(calls).toHaveLength(MAX_IN_FLIGHT);
    hooks.forEach(h => h.unmount());
  });

  it('serves the queue LIFO so newest-mounted cells load first', async () => {
    const calls = queuedInvokes();
    const hooks = Array.from({ length: MAX_IN_FLIGHT + 2 }, (_, i) =>
      renderHook(() => useThumb(entry({ path: `/d/f${i}.jpg`, name: `f${i}.jpg` }), 32)));
    // f0..f3 are in flight; f4 then f5 are queued. Freeing a slot pops f5.
    await act(async () => { calls[0].resolve(JPEG); });
    expect(calls[4].args.path).toBe('/d/f5.jpg');
    await act(async () => { calls[1].resolve(JPEG); });
    expect(calls[5].args.path).toBe('/d/f4.jpg');
    hooks.forEach(h => h.unmount());
  });

  it('dedupes identical keys onto one invoke', async () => {
    const calls = queuedInvokes();
    const a = renderHook(() => useThumb(entry(), 32));
    const b = renderHook(() => useThumb(entry(), 32));
    expect(calls).toHaveLength(1);
    await act(async () => { calls[0].resolve(PNG); });
    expect(a.result.current).toBe('blob:mock-1');
    expect(b.result.current).toBe('blob:mock-1');
    a.unmount();
    b.unmount();
  });

  it('serves repeats from memory without a second invoke', async () => {
    const calls = queuedInvokes();
    const first = renderHook(() => useThumb(entry(), 32));
    await act(async () => { calls[0].resolve(JPEG); });
    first.unmount();
    const second = renderHook(() => useThumb(entry(), 32));
    expect(second.result.current).toBe('blob:mock-1');
    expect(calls).toHaveLength(1);
    second.unmount();
  });

  it('cancels a queued request when its last waiter unmounts', async () => {
    const calls = queuedInvokes();
    const hooks = Array.from({ length: MAX_IN_FLIGHT }, (_, i) =>
      renderHook(() => useThumb(entry({ path: `/d/f${i}.jpg`, name: `f${i}.jpg` }), 32)));
    const queued1 = renderHook(() => useThumb(entry({ path: '/d/q1.jpg', name: 'q1.jpg' }), 32));
    renderHook(() => useThumb(entry({ path: '/d/q2.jpg', name: 'q2.jpg' }), 32));
    // q1 unmounts while still queued — its request is dropped entirely.
    queued1.unmount();
    await act(async () => { calls[0].resolve(JPEG); });
    expect(calls).toHaveLength(MAX_IN_FLIGHT + 1);
    expect(calls[MAX_IN_FLIGHT].args.path).toBe('/d/q2.jpg');
    expect(calls.every(c => c.args.path !== '/d/q1.jpg')).toBe(true);
    hooks.forEach(h => h.unmount());
  });

  it('keeps an in-flight request and caches it after unmount', async () => {
    const calls = queuedInvokes();
    const h = renderHook(() => useThumb(entry(), 32));
    expect(calls).toHaveLength(1);
    h.unmount();
    await act(async () => { calls[0].resolve(JPEG); });
    const again = renderHook(() => useThumb(entry(), 32));
    expect(again.result.current).toBe('blob:mock-1');
    expect(calls).toHaveLength(1);
    again.unmount();
  });

  it('evicts least-recently-used URLs past LRU_MAX, skipping mounted cells', async () => {
    const calls = queuedInvokes();
    // The first entry stays mounted → refcounted → eviction must skip it.
    const held = renderHook(() => useThumb(entry({ path: '/d/f0.jpg', name: 'f0.jpg' }), 32));
    await act(async () => { calls[0].resolve(JPEG); });
    for (let i = 1; i <= LRU_MAX; i++) {
      const h = renderHook(() => useThumb(entry({ path: `/d/f${i}.jpg`, name: `f${i}.jpg` }), 32));
      await act(async () => { calls[i].resolve(JPEG); });
      h.unmount();
    }
    // 501 entries > 500 cap: f0 skipped (mounted), f1's URL revoked.
    expect(revokeUrl).not.toHaveBeenCalledWith('blob:mock-1');
    expect(revokeUrl).toHaveBeenCalledWith('blob:mock-2');
    held.unmount();
  });

  it('negative-caches failures but retries timeouts on remount', async () => {
    const calls = queuedInvokes();
    const bad = renderHook(() => useThumb(entry({ path: '/d/bad.jpg', name: 'bad.jpg' }), 32));
    await act(async () => { calls[0].reject('corrupt'); });
    bad.unmount();
    // Cached failure: a remount does not re-invoke.
    const bad2 = renderHook(() => useThumb(entry({ path: '/d/bad.jpg', name: 'bad.jpg' }), 32));
    expect(bad2.result.current).toBeNull();
    expect(calls).toHaveLength(1);
    bad2.unmount();

    const slow = renderHook(() => useThumb(entry({ path: '/d/slow.pdf', name: 'slow.pdf', ext: 'pdf' }), 32));
    await act(async () => { calls[1].reject('timeout'); });
    slow.unmount();
    // "timeout" is not cached: the remount issues a fresh invoke.
    renderHook(() => useThumb(entry({ path: '/d/slow.pdf', name: 'slow.pdf', ext: 'pdf' }), 32));
    expect(calls).toHaveLength(3);
    expect(calls[2].args.path).toBe('/d/slow.pdf');
  });
});
