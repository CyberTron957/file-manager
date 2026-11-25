import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../../store';
import { Buttons, Modal, OutName, basename, dirname, extOf } from './Modal';


function useTool(onDone: () => void) {
  const toolRun = useAppStore(s => s.toolRun);
  const [busy, setBusy] = useState(false);
  const run = async (cmd: string, args: Record<string, unknown>, verb: string) => {
    setBusy(true);
    const out = await toolRun(cmd, args, verb);
    setBusy(false);
    if (out) onDone();
  };
  return { busy, run };
}


/** Peak waveform with a draggable [start, end] selection. */
export function Waveform({ path, duration, start, end, onChange }: {
  path: string; duration: number; start: number; end: number; onChange: (s: number, e: number) => void;
}) {
  const [peaks, setPeaks] = useState<number[] | null>(null);
  const ref = useRef<HTMLCanvasElement>(null);
  const drag = useRef<'start' | 'end' | null>(null);
  useEffect(() => { invoke<number[]>('media_waveform', { path, buckets: 600 }).then(setPeaks).catch(() => setPeaks([])); }, [path]);
  useEffect(() => {
    const c = ref.current;
    if (!c || !peaks?.length) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = c.clientWidth * dpr; c.height = c.clientHeight * dpr;
    const x = c.getContext('2d')!;
    const accent = getComputedStyle(c).getPropertyValue('--accent').trim() || '#0a84ff';
    const muted = getComputedStyle(c).getPropertyValue('--text-muted').trim() || '#888';
    const w = c.width, h = c.height;
    peaks.forEach((p, i) => {
      const t = (i / peaks.length) * duration;
      x.fillStyle = t >= start && t <= end ? accent : muted;
      const bh = Math.max(1, p * h * 0.95);
      x.fillRect((i / peaks.length) * w, (h - bh) / 2, Math.max(1, w / peaks.length - 0.5), bh);
    });
    for (const t of [start, end]) {
      x.fillStyle = '#fff';
      x.fillRect((t / duration) * w - dpr, 0, 2 * dpr, h);
    }
  });
  if (!peaks) return <div className="waveform-empty tool-hint">Reading audio…</div>;
  if (!peaks.length) return null;
  const at = (e: React.PointerEvent) => {
    const r = ref.current!.getBoundingClientRect();
    return Math.max(0, Math.min(duration, ((e.clientX - r.left) / r.width) * duration));
  };
  return (
    <canvas ref={ref} className="waveform" aria-label="Waveform — drag to choose the part to keep"
      onPointerDown={e => {
        const t = at(e);
        drag.current = Math.abs(t - start) < Math.abs(t - end) ? 'start' : 'end';
        try { (e.target as Element).setPointerCapture(e.pointerId); } catch { /* synthetic */ }
        if (drag.current === 'start') onChange(Math.min(t, end - 0.1), end); else onChange(start, Math.max(t, start + 0.1));
      }}
      onPointerMove={e => {
        if (!drag.current) return;
        const t = at(e);
        if (drag.current === 'start') onChange(Math.min(t, end - 0.1), end); else onChange(start, Math.max(t, start + 0.1));
      }}
      onPointerUp={() => { drag.current = null; }} />
  );
}

/** The file media_join writes: named after the first clip, in a format it can join into. */
function joinedName(first: string): string {
  const ext = extOf(first);
  const video = ['mp4', 'mov', 'm4v', 'mkv', 'avi', 'webm', 'mts', 'm2ts', '3gp', 'mpg', 'mpeg', 'wmv', 'flv'].includes(ext);
  const out = video ? (['mp4', 'mov', 'm4v', 'mkv'].includes(ext) ? ext : 'mp4')
    : ['mp3', 'm4a', 'wav', 'flac', 'aac', 'ogg', 'aiff'].includes(ext) ? ext : 'm4a';
  return `${basename(first).replace(/\.[^.]+$/, '')} joined.${out}`;
}

/** Join clips or tracks in order. */
export function JoinModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const { busy, run } = useTool(onClose);
  const [order, setOrder] = useState(paths);
  const move = (i: number, d: number) => {
    const j = i + d;
    if (j < 0 || j >= order.length) return;
    const n = [...order];
    [n[i], n[j]] = [n[j], n[i]];
    setOrder(n);
  };
  const mixed = new Set(order.map(extOf)).size > 1;
  return (
    <Modal title={`Join ${paths.length} Files`} subtitle="Plays one after another in this order" onClose={onClose} size="md"
      note={<>Saves <OutName dir={dirname(order[0])} name={joinedName(order[0])} />. {mixed ? 'Different formats are re-encoded to match the first file.' : 'Same-format files are joined without re-encoding, so it\'s quick.'}</>}
      footer={<Buttons onClose={onClose} busy={busy} busyLabel="Joining…" label="Join" onRun={() => void run('media_join', { paths: order }, 'Joined')} />}>
      <ol className="stitch-order join-order" aria-label="Order">
        {order.map((p, i) => (
          <li key={p}>
            <span className="stitch-name" title={p}>{i + 1}. {basename(p)}</span>
            <button className="btn btn-ghost btn-sm" aria-label={`Move ${basename(p)} up`} disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
            <button className="btn btn-ghost btn-sm" aria-label={`Move ${basename(p)} down`} disabled={i === order.length - 1} onClick={() => move(i, 1)}>↓</button>
          </li>
        ))}
      </ol>
    </Modal>
  );
}
