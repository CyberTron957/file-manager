import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../../store';
import { Field, Modal, basename, dirname, extOf } from './Modal';

/** Shape of `media_probe` (snake_case from Rust). */
export interface ProbeInfo { duration_secs: number; width: number; height: number; audio_codec: string; video_codec: string }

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

const fmt = (s: number) => {
  const m = Math.floor(s / 60), sec = s - m * 60;
  return `${m}:${sec.toFixed(1).padStart(4, '0')}`;
};

/** "Under 25 MB" — the email/Discord/WhatsApp limit case. */
export function SizePanel({ path, info, onDone }: { path: string; info: ProbeInfo | null; onDone: () => void }) {
  const { busy, run } = useTool(onDone);
  const [mb, setMb] = useState(25);
  const PRESETS: [string, number][] = [['Email (25 MB)', 25], ['Discord (10 MB)', 10], ['WhatsApp (16 MB)', 16], ['Slack/Teams (100 MB)', 100]];
  return (
    <>
      <div className="chip-row">
        {PRESETS.map(([label, v]) => (
          <button key={v} className={`chip${mb === v ? ' active' : ''}`} onClick={() => setMb(v)}>{label}</button>
        ))}
      </div>
      <div className="tool-fields">
        <Field label="Target size" hint="MB">
          <input className="modal-input tool-num" type="number" min={1} step={1} value={mb} onChange={e => setMb(Math.max(1, Number(e.target.value) || 1))} />
        </Field>
        {info && info.duration_secs > 0 && info.width > 0 && (
          <span className="tool-hint">≈ {Math.round(mb * 8 * 1024 * 0.96 / info.duration_secs)} kbps for {fmt(info.duration_secs)}</span>
        )}
        <button className="btn btn-primary" disabled={busy} onClick={() => void run('media_compress_to_size', { path, targetMb: mb }, 'Shrank')}>
          {busy ? 'Encoding (two passes)…' : 'Make it fit'}
        </button>
      </div>
    </>
  );
}

/** Rotate, flip, resize, crop and speed. */
export function EditPanel({ path, info, onDone }: { path: string; info: ProbeInfo | null; onDone: () => void }) {
  const { busy, run } = useTool(onDone);
  const [height, setHeight] = useState(720);
  const [speed, setSpeed] = useState(2);
  const [crop, setCrop] = useState({ x: 0, y: 0, w: 0, h: 0 });
  useEffect(() => { if (info) setCrop({ x: 0, y: 0, w: info.width, h: info.height }); }, [info]);
  const video = !!info && info.width > 0;
  const op = (o: Record<string, unknown>, verb: string) => void run('media_transform', { path, op: o }, verb);
  return (
    <>
      {video && (
        <div className="tool-grid-buttons">
          <button className="btn btn-ghost" disabled={busy} onClick={() => op({ op: 'rotate', degrees: 270 }, 'Rotated')}>Rotate left</button>
          <button className="btn btn-ghost" disabled={busy} onClick={() => op({ op: 'rotate', degrees: 90 }, 'Rotated')}>Rotate right</button>
          <button className="btn btn-ghost" disabled={busy} onClick={() => op({ op: 'rotate', degrees: 180 }, 'Rotated')}>Rotate 180°</button>
          <button className="btn btn-ghost" disabled={busy} onClick={() => op({ op: 'flip', vertical: false }, 'Flipped')}>Flip horizontal</button>
          <button className="btn btn-ghost" disabled={busy} onClick={() => op({ op: 'flip', vertical: true }, 'Flipped')}>Flip vertical</button>
        </div>
      )}
      {video && (
        <div className="tool-fields">
          <Field label="Resize to">
            <select className="profile-terminal" value={height} onChange={e => setHeight(Number(e.target.value))}>
              {[2160, 1440, 1080, 720, 540, 480, 360].filter(h => !info || h < info.height).map(h => <option key={h} value={h}>{h}p</option>)}
            </select>
          </Field>
          <button className="btn btn-ghost" disabled={busy || !info || height >= info.height} onClick={() => op({ op: 'resize', height }, 'Resized')}>Resize</button>
        </div>
      )}
      {video && info && (
        <div className="tool-fields">
          <span className="tool-field-label">Crop</span>
          {(['x', 'y', 'w', 'h'] as const).map(k => (
            <Field key={k} label={k === 'w' ? 'Width' : k === 'h' ? 'Height' : k.toUpperCase()}>
              <input className="modal-input tool-num" type="number" min={0} value={crop[k]} onChange={e => setCrop({ ...crop, [k]: Math.max(0, Number(e.target.value) || 0) })} />
            </Field>
          ))}
          <button className="btn btn-ghost" disabled={busy || (crop.w === info.width && crop.h === info.height)} onClick={() => op({ op: 'crop', ...crop }, 'Cropped')}>Crop</button>
        </div>
      )}
      <div className="tool-fields">
        <Field label="Speed">
          <select className="profile-terminal" value={speed} onChange={e => setSpeed(Number(e.target.value))}>
            {[0.25, 0.5, 0.75, 1.25, 1.5, 2, 3, 4].map(s => <option key={s} value={s}>{s}×{s < 1 ? ' (slow motion)' : ''}</option>)}
          </select>
        </Field>
        <button className="btn btn-ghost" disabled={busy} onClick={() => op({ op: 'speed', factor: speed }, 'Changed speed of')}>Change speed</button>
      </div>
      {busy && <div className="tool-hint">Encoding…</div>}
    </>
  );
}

/** Mute and loudness normalization. */
export function SoundPanel({ path, info, onDone }: { path: string; info: ProbeInfo | null; onDone: () => void }) {
  const { busy, run } = useTool(onDone);
  const video = !!info && info.width > 0;
  return (
    <div className="tool-grid-buttons">
      {video && <button className="btn btn-ghost" disabled={busy} onClick={() => void run('media_transform', { path, op: { op: 'mute' } }, 'Removed sound from')}>Remove sound</button>}
      <button className="btn btn-ghost" disabled={busy || (!!info && !info.audio_codec)} onClick={() => void run('media_transform', { path, op: { op: 'normalize' } }, 'Evened out volume of')}>Even out volume</button>
    </div>
  );
}

/** Burn subtitles from a .srt/.vtt/.ass in the same folder. */
export function SubsPanel({ path, onDone }: { path: string; onDone: () => void }) {
  const { busy, run } = useTool(onDone);
  const entries = useAppStore(s => s.entries);
  const subs = entries.filter(e => !e.is_dir && ['srt', 'vtt', 'ass', 'ssa'].includes(e.ext) && dirname(e.path) === dirname(path));
  const stem = basename(path).replace(/\.[^.]+$/, '');
  const [pick, setPick] = useState(subs.find(s => s.name.startsWith(stem))?.path ?? subs[0]?.path ?? '');
  if (!subs.length) {
    return <div className="modal-text">Put a subtitle file (.srt, .vtt or .ass) in this folder — or make one with Transcribe Speech → Save Subtitles.</div>;
  }
  return (
    <div className="tool-fields">
      <Field label="Subtitles">
        <select className="profile-terminal" value={pick} onChange={e => setPick(e.target.value)}>
          {subs.map(s => <option key={s.path} value={s.path}>{s.name}</option>)}
        </select>
      </Field>
      <button className="btn btn-primary" disabled={busy || !pick} onClick={() => void run('media_burn_subtitles', { path, subtitles: pick }, 'Added subtitles to')}>
        {busy ? 'Encoding…' : 'Burn in'}
      </button>
    </div>
  );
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

/** iPhone ringtone: up to 40 s, chosen on the waveform. */
export function RingtonePanel({ path, info, onDone }: { path: string; info: ProbeInfo | null; onDone: () => void }) {
  const { busy, run } = useTool(onDone);
  const dur = info?.duration_secs ?? 0;
  const [range, setRange] = useState<[number, number]>([0, Math.min(30, dur || 30)]);
  useEffect(() => { if (dur) setRange([0, Math.min(30, dur)]); }, [dur]);
  const len = range[1] - range[0];
  return (
    <>
      {dur > 0 && <Waveform path={path} duration={dur} start={range[0]} end={range[1]}
        onChange={(s, e) => setRange([s, Math.min(e, s + 40)])} />}
      <div className="tool-fields">
        <span className="tool-hint">{fmt(range[0])} – {fmt(range[1])} ({len.toFixed(1)} s, max 40)</span>
        <button className="btn btn-primary" disabled={busy || len < 1} onClick={() =>
          void run('media_ringtone', { path, start: range[0], duration: len }, 'Made ringtone from')}>
          {busy ? 'Making…' : 'Make .m4r ringtone'}
        </button>
      </div>
      <div className="tool-hint">Drag the ringtone onto your iPhone in Finder to add it.</div>
    </>
  );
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
    <Modal title={`Join ${paths.length} files`} onClose={onClose}>
      <ol className="stitch-order join-order" aria-label="Order">
        {order.map((p, i) => (
          <li key={p}>
            <span className="stitch-name" title={p}>{i + 1}. {basename(p)}</span>
            <button className="btn btn-ghost btn-sm" aria-label={`Move ${basename(p)} up`} disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
            <button className="btn btn-ghost btn-sm" aria-label={`Move ${basename(p)} down`} disabled={i === order.length - 1} onClick={() => move(i, 1)}>↓</button>
          </li>
        ))}
      </ol>
      <div className="tool-hint">{mixed ? 'Different formats are re-encoded to match the first file.' : 'Files in the same format are joined without re-encoding.'}</div>
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy} onClick={() => void run('media_join', { paths: order }, 'Joined')}>{busy ? 'Joining…' : 'Join'}</button>
      </div>
    </Modal>
  );
}
