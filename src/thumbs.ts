/**
 * Thumbnail pipeline for the icon view.
 *
 * Each mounted cell calls `useThumb`; identical requests are deduped onto one
 * `invoke('thumbnail')`, at most MAX_IN_FLIGHT run concurrently, and the rest
 * sit on a LIFO stack so the most recently mounted (visible) cells load
 * first. Results are object URLs held in an LRU map; unmounting a queued
 * request with no other waiters drops it from the queue, while in-flight
 * requests always finish and get cached — the disk cache on the backend
 * makes a repeat visit cheap anyway.
 */
import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { archiveSplit } from './utils';
import type { FileEntry } from './types';

export const MAX_IN_FLIGHT = 4;
export const LRU_MAX = 500;

/** Extensions worth asking the backend to thumbnail; icons cover the rest. */
const THUMB_EXTS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif', 'heic', 'heif',
  'tif', 'tiff', 'dng', 'cr2', 'cr3', 'nef', 'arw', 'raf', 'orf', 'rw2', 'psd',
  'svg', 'pdf', 'mov', 'mp4', 'm4v', 'key', 'pages', 'numbers', 'docx', 'xlsx',
  'pptx', 'doc', 'xls', 'ppt', 'ai', 'eps',
]);

const PX_STEPS = [64, 128, 256, 512];

export function thumbable(entry: FileEntry): boolean {
  if (entry.is_dir) return false;
  // Archive members aren't real files — the backend can't stat them; nor
  // are server files (a thumbnail would mean downloading each one).
  const inside = archiveSplit(entry.path);
  if (inside?.inner || entry.path.startsWith('/@remote/')) return false;
  return THUMB_EXTS.has(entry.ext);
}

/** Retina-aware request size, snapped up to the next supported bucket. */
function pxFor(cssSize: number): number {
  const px = Math.ceil(cssSize * (window.devicePixelRatio || 1));
  return PX_STEPS.find(s => s >= px) ?? PX_STEPS[PX_STEPS.length - 1];
}

// ── Module-level cache & queue ────────────────────────────

interface CacheEntry {
  /** Object URL, or null for a negative-cached failure. */
  url: string | null;
  /** Mounted hooks currently displaying this entry — eviction skips them. */
  refs: number;
}

type Waiter = (url: string | null) => void;

interface Pending {
  waiters: Set<Waiter>;
  state: 'queued' | 'inflight';
}

const cache = new Map<string, CacheEntry>();
const pending = new Map<string, Pending>();
const args = new Map<string, { path: string; px: number }>();
/** LIFO: newest-mounted cells are served first. */
const queue: string[] = [];
let inFlight = 0;

/** LRU touch + read. `undefined` means "no entry — a request is needed". */
function cacheGet(key: string): CacheEntry | undefined {
  const e = cache.get(key);
  if (e) {
    cache.delete(key);
    cache.set(key, e);
  }
  return e;
}

function cacheSet(key: string, url: string | null) {
  const e = cache.get(key) ?? { url, refs: 0 };
  e.url = url;
  cache.delete(key);
  cache.set(key, e);
  evict();
}

function evict() {
  if (cache.size <= LRU_MAX) return;
  for (const [k, e] of [...cache]) {
    if (cache.size <= LRU_MAX) break;
    if (e.refs > 0) continue;
    cache.delete(k);
    if (e.url) URL.revokeObjectURL(e.url);
  }
}

function bufToUrl(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf);
  const type = b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg' : 'image/png';
  return URL.createObjectURL(new Blob([buf], { type }));
}

function finish(key: string, result: string | null | 'timeout') {
  const p = pending.get(key);
  pending.delete(key);
  args.delete(key);
  inFlight--;
  // "timeout" is deliberately not negative-cached: a later mount retries.
  if (result !== 'timeout') cacheSet(key, result);
  const url = result === 'timeout' ? null : result;
  for (const w of p?.waiters ?? []) w(url);
  pump();
}

function pump() {
  while (inFlight < MAX_IN_FLIGHT && queue.length) {
    const key = queue.pop()!;
    const p = pending.get(key);
    if (!p || p.state !== 'queued') continue;
    p.state = 'inflight';
    inFlight++;
    const { path, px } = args.get(key)!;
    invoke<ArrayBuffer>('thumbnail', { path, size: px })
      .then(buf => finish(key, bufToUrl(buf)))
      .catch(e => finish(key, String(e) === 'timeout' ? 'timeout' : null));
  }
}

function request(key: string, path: string, px: number, waiter: Waiter) {
  let p = pending.get(key);
  if (!p) {
    p = { waiters: new Set(), state: 'queued' };
    pending.set(key, p);
    args.set(key, { path, px });
    queue.push(key);
    pump();
  }
  p.waiters.add(waiter);
}

/** Drop a waiter; a queued request nobody is waiting on is cancelled. */
function unrequest(key: string, waiter: Waiter) {
  const p = pending.get(key);
  if (!p) return;
  p.waiters.delete(waiter);
  if (p.waiters.size === 0 && p.state === 'queued') {
    pending.delete(key);
    args.delete(key);
    const i = queue.indexOf(key);
    if (i >= 0) queue.splice(i, 1);
  }
}

/**
 * Object URL for `entry`'s thumbnail, or null (still loading, failed, or not
 * thumbable — the caller falls back to the file icon). The cache key mixes in
 * mtime and size so edited files re-thumbnail automatically.
 */
export function useThumb(entry: FileEntry, cssSize: number): string | null {
  const px = pxFor(cssSize);
  const key = `${entry.path}|${entry.modified}|${entry.size}|${px}`;
  const [src, setSrc] = useState<string | null>(() => cacheGet(key)?.url ?? null);

  useEffect(() => {
    let dead = false;
    let held = false;
    const hold = (url: string | null) => {
      const e = cache.get(key);
      if (e) {
        e.refs++;
        held = true;
      }
      setSrc(url);
    };
    const hit = cacheGet(key);
    let waiter: Waiter | undefined;
    if (hit) {
      hold(hit.url);
    } else {
      waiter = url => { if (!dead) hold(url); };
      request(key, entry.path, px, waiter);
    }
    return () => {
      dead = true;
      if (held) {
        held = false;
        const e = cache.get(key);
        if (e && e.refs > 0) e.refs--;
      }
      if (waiter) unrequest(key, waiter);
    };
    // key captures path, mtime, size and px — the full dependency set.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return src;
}

/** Test seam: drop all cache, queue and in-flight bookkeeping. */
export function __resetThumbs() {
  for (const e of cache.values()) {
    if (e.url) URL.revokeObjectURL(e.url);
  }
  cache.clear();
  pending.clear();
  args.clear();
  queue.length = 0;
  inFlight = 0;
}
