import { useEffect, useRef, useState } from 'react';
import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../../store';
import type { MediaInfo } from '../../types';
import { formatSize } from '../../utils';
import { Buttons, Field, Modal, ModeTabs, OutName, Stepper, basename, dirname, extOf } from './Modal';
import { Waveform } from './MediaExtras';

/**
 * Video & audio tools: a player to find the moment you mean, a sidebar of
 * tools, choose-then-Apply. Everything writes a new file next to the source.
 */

type Tool = 'convert' | 'shrink' | 'trim' | 'turn' | 'resize' | 'crop' | 'speed' | 'sound' | 'audio' | 'gif' | 'frames' | 'subs' | 'ringtone';

const ic = (d: string) => <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d={d} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>;
const TOOLS: [Tool, string, React.ReactNode, 'video' | 'any'][] = [
  ['convert', 'Convert', ic('M2.5 5.5h9l-2.5-2.5M13.5 10.5h-9l2.5 2.5'), 'any'],
  ['shrink', 'Make Smaller', ic('M8 2v5M5.5 4.5 8 7l2.5-2.5M8 14V9M5.5 11.5 8 9l2.5 2.5M2.5 8h11'), 'any'],
  ['trim', 'Trim', ic('M4 3a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM4 10a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM5.3 5.2 13 11M5.3 10.8 13 5'), 'any'],
  ['turn', 'Rotate & Flip', ic('M3.5 6.5A5 5 0 1 1 4 11M2.5 2.8v4h4'), 'video'],
  ['resize', 'Resize', ic('M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9'), 'video'],
  ['crop', 'Crop', ic('M4.5 1.5v10h10M1.5 4.5h10v10'), 'video'],
  ['speed', 'Speed', ic('M2.5 11a5.5 5.5 0 1 1 11 0M8 11l3-3.5'), 'any'],
  ['sound', 'Volume & Mute', ic('M2.5 6h2.5L8.5 3v10L5 10H2.5zM11 5.5a3.5 3.5 0 0 1 0 5'), 'any'],
  ['audio', 'Save Audio Only', ic('M6 12.5V3.5l7-1.5v9M6 12.5a1.8 1.8 0 1 1-3.6 0 1.8 1.8 0 0 1 3.6 0zM13 11a1.8 1.8 0 1 1-3.6 0 1.8 1.8 0 0 1 3.6 0z'), 'video'],
  ['gif', 'Make GIF', ic('M2.5 3.5h11v9h-11zM5.5 8h2M10 6.5V9.5M12 6.5h-1.2'), 'video'],
  ['frames', 'Save Frames', ic('M2.5 3.5h11v9h-11zM5.5 6.5l2 2 1.5-1.5 2.5 2.5'), 'video'],
  ['subs', 'Burn Subtitles', ic('M2.5 3.5h11v9h-11zM4.5 9.5h3M9 9.5h2.5M4.5 7h7'), 'video'],
  ['ringtone', 'iPhone Ringtone', ic('M5 1.5h6a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1zM7 12.5h2'), 'any'],
];

const VIDEO_FORMATS: [string, string, string][] = [
  ['mp4', 'MP4', 'Plays everywhere — phones, web, Windows.'],
  ['mp4-h265', 'MP4 (HEVC)', 'Half the size, newer devices.'],
  ['mov', 'MOV', 'Apple apps like iMovie and Final Cut.'],
  ['webm', 'WebM', 'For websites.'],
  ['mkv', 'MKV', 'Keeps every audio and subtitle track.'],
];
const AUDIO_FORMATS: [string, string][] = [['mp3', 'Works everywhere'], ['m4a', 'Apple, small'], ['wav', 'Uncompressed'], ['flac', 'Lossless, smaller than WAV'], ['ogg', 'Open format']];
const SIZE_LIMITS: [string, number][] = [['Discord', 10], ['WhatsApp', 16], ['Email', 25], ['Slack', 100]];
const CROPS: [string, string, number | null][] = [['Square', '1:1 — Instagram', 1], ['Vertical', '9:16 — Reels, TikTok, Shorts', 9 / 16], ['Portrait', '4:5 — Instagram feed', 4 / 5], ['Widescreen', '16:9 — YouTube', 16 / 9], ['Custom', 'Set the box yourself', null]];

/** "1:05.5" / "65.5" → seconds (NaN if unreadable). */
export function parseTime(t: string): number {
  const parts = t.trim().split(':').map(Number);
  if (!parts.length || parts.some(n => !Number.isFinite(n) || n < 0)) return NaN;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}
export function fmtTime(s: number, tenths = true): string {
  if (!Number.isFinite(s)) return '';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const ss = tenths ? sec.toFixed(1).padStart(4, '0') : String(Math.floor(sec)).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

function TimeBox({ label, value, onChange, onNow, max }: { label: string; value: number; onChange: (s: number) => void; onNow?: () => void; max: number }) {
  const [text, setText] = useState(fmtTime(value));
  const editing = useRef(false);
  useEffect(() => { if (!editing.current) setText(fmtTime(value)); }, [value]);
  const bad = !Number.isFinite(parseTime(text));
  return (
    <span className="mt-time">
      <span className="tool-field-label tool-hint">{label}</span>
      <input className={`modal-input${bad ? ' invalid' : ''}`} value={text} aria-label={label} spellCheck={false}
        onFocus={() => { editing.current = true; }}
        onBlur={() => { editing.current = false; setText(fmtTime(value)); }}
        onChange={e => { setText(e.target.value); const s = parseTime(e.target.value); if (Number.isFinite(s)) onChange(Math.min(max, s)); }} />
      {onNow && <button className="btn btn-ghost btn-sm" onClick={onNow} title="Use the player's current position">Use playhead</button>}
    </span>
  );
}

export function MediaToolsModal({ path, onClose }: { path: string; onClose: () => void }) {
  const store = useAppStore();
  const { mediaTools, ensureMediaTools, toolRun, entries } = store;
  const [info, setInfo] = useState<MediaInfo | null>(null);
  const [probeErr, setProbeErr] = useState(false);
  const [tool, setTool] = useState<Tool>('convert');
  const [busy, setBusy] = useState(false);
  const player = useRef<HTMLVideoElement>(null);
  const [now, setNow] = useState(0);

  // Options
  const [format, setFormat] = useState('mp4');
  const [shrinkBy, setShrinkBy] = useState<'size' | 'quality'>('size');
  const [mb, setMb] = useState(25);
  const [crf, setCrf] = useState(28);
  const [range, setRange] = useState<[number, number]>([0, 0]);
  const [turn, setTurn] = useState<'left' | 'right' | '180' | 'flipH' | 'flipV'>('right');
  const [height, setHeight] = useState(720);
  const [cropAspect, setCropAspect] = useState<number | null>(1);
  const [crop, setCrop] = useState({ x: 0, y: 0, w: 0, h: 0 });
  const [speed, setSpeed] = useState(2);
  const [sound, setSound] = useState<'normalize' | 'mute'>('normalize');
  const [audioFmt, setAudioFmt] = useState('mp3');
  const [gifFps, setGifFps] = useState(12);
  const [gifWidth, setGifWidth] = useState(480);
  const [frameMode, setFrameMode] = useState<'one' | 'every'>('one');
  const [frameEvery, setFrameEvery] = useState(5);
  const subsList = entries.filter(e => !e.is_dir && ['srt', 'vtt', 'ass', 'ssa'].includes(e.ext) && dirname(e.path) === dirname(path));
  const stem = basename(path).replace(/\.[^.]+$/, '');
  const [subs, setSubs] = useState(subsList.find(s => s.name.startsWith(stem))?.path ?? subsList[0]?.path ?? '');
  const [ring, setRing] = useState<[number, number]>([0, 30]);

  useEffect(() => {
    void ensureMediaTools();
    invoke<MediaInfo>('media_probe', { path })
      .then(i => {
        setInfo(i);
        setRange([0, i.duration_secs]);
        setRing([0, Math.min(30, i.duration_secs || 30)]);
        if (i.width) {
          setHeight([1080, 720, 480, 360].find(h => h < i.height) ?? 360);
          setCrop({ x: 0, y: 0, w: i.width, h: i.height });
        }
        if (!i.width) setFormat('mp3');
      })
      .catch(() => setProbeErr(true));
  }, [path]); // eslint-disable-line react-hooks/exhaustive-deps

  const video = !!info && info.width > 0;
  const dur = info?.duration_secs ?? 0;
  const tools = TOOLS.filter(([, , , kind]) => video || kind === 'any');

  // Centered crop for a preset aspect.
  useEffect(() => {
    if (!info?.width || cropAspect === null) return;
    const W = info.width, H = info.height;
    let w = W, h = Math.round(W / cropAspect);
    if (h > H) { h = H; w = Math.round(H * cropAspect); }
    w -= w % 2; h -= h % 2;
    setCrop({ x: Math.round((W - w) / 2), y: Math.round((H - h) / 2), w, h });
  }, [cropAspect, info]);

  const go = async (fn: () => Promise<boolean | string[] | null>) => {
    setBusy(true);
    const ok = await fn();
    setBusy(false);
    if (ok) onClose();
  };
  const tx = (op: Record<string, unknown>, verb: string) => go(() => toolRun('media_transform', { path, op }, verb));
  const playhead = () => player.current?.currentTime ?? now;
  const seek = (t: number) => { if (player.current) player.current.currentTime = t; };

  const TURN: Record<typeof turn, [string, string, Record<string, unknown>]> = {
    left: ['Rotate left', 'rotate(-90deg)', { op: 'rotate', degrees: 270 }],
    right: ['Rotate right', 'rotate(90deg)', { op: 'rotate', degrees: 90 }],
    '180': ['Rotate 180°', 'rotate(180deg)', { op: 'rotate', degrees: 180 }],
    flipH: ['Flip sideways', 'scaleX(-1)', { op: 'flip', vertical: false }],
    flipV: ['Flip vertically', 'scaleY(-1)', { op: 'flip', vertical: true }],
  };

  // The names the backend writes (media.rs dest_for), so the footer can say exactly what appears.
  const srcExt = extOf(path) || 'mp4';
  const vext = ['mp4', 'mov', 'm4v', 'mkv'].includes(srcExt) ? srcExt : 'mp4';
  const aext = ['mp3', 'm4a', 'wav', 'flac', 'aac', 'ogg', 'aiff'].includes(srcExt) ? srcExt : 'm4a';
  const saves = (name: string, after = ' next to the original') => <>Saves <OutName dir={dirname(path)} name={name} />{after}</>;
  let label = 'Apply', disabled = !info, note: React.ReactNode = 'Saves a new file next to the original — the original is untouched.';
  let action: () => void = () => {};
  const len = range[1] - range[0];
  switch (tool) {
    case 'convert':
      if (video) {
        label = `Convert to ${VIDEO_FORMATS.find(f => f[0] === format)?.[1] ?? format.toUpperCase()}`;
        {
          const ext = format.startsWith('mp4') ? 'mp4' : format;
          note = saves(`${stem}${ext === srcExt ? ' copy' : ''}.${ext}`);
        }
        action = () => void go(() => store.mediaConvert(path, format));
      } else {
        label = `Convert to ${audioFmt.toUpperCase()}`;
        note = saves(`${stem} audio.${audioFmt}`, ' next to the original');
        action = () => void go(() => store.mediaExtractAudio(path, audioFmt));
      }
      break;
    case 'shrink':
      if (shrinkBy === 'size') {
        label = `Fit Under ${mb} MB`;
        disabled ||= !!info && info.size <= mb * 1024 * 1024;
        note = info && info.size <= mb * 1024 * 1024 ? `It's already under ${mb} MB.` : saves(`${stem} ${mb}MB.${video ? 'mp4' : 'm4a'}`, '. Encodes twice to land just under the limit, so long videos take a while.');
        action = () => void go(() => toolRun('media_compress_to_size', { path, targetMb: mb }, 'Shrank'));
      } else {
        label = 'Compress';
        note = saves(`${stem} compressed.mp4`);
        action = () => void go(() => store.mediaCompress(path, crf));
      }
      break;
    case 'trim':
      label = `Keep ${fmtTime(len)}`;
      disabled ||= len < 0.2 || (range[0] <= 0.05 && range[1] >= dur - 0.05);
      note = saves(`${stem} trimmed.${srcExt}`, '. Instant when the cut lands on a keyframe; otherwise it re-encodes for an exact cut.');
      action = () => void go(() => store.mediaTrim(path, range[0], range[1]));
      break;
    case 'turn':
      label = TURN[turn][0];
      note = saves(`${stem} ${turn.startsWith('flip') ? 'flipped' : 'rotated'}.${vext}`);
      action = () => void tx(TURN[turn][2], turn.startsWith('flip') ? 'Flipped' : 'Rotated');
      break;
    case 'resize':
      label = `Resize to ${height}p`;
      disabled ||= !info || height >= info.height;
      note = saves(`${stem} ${height}p.${vext}`);
      action = () => void tx({ op: 'resize', height }, 'Resized');
      break;
    case 'crop':
      label = 'Crop';
      disabled ||= !info || crop.w <= 0 || crop.h <= 0 || (crop.w === info.width && crop.h === info.height);
      note = saves(`${stem} cropped.${vext}`);
      action = () => void tx({ op: 'crop', ...crop }, 'Cropped');
      break;
    case 'speed':
      label = speed < 1 ? `Slow Down to ${speed}×` : `Speed Up to ${speed}×`;
      note = saves(`${stem} ${Math.round(speed * 100) / 100}x.${video ? vext : aext}`, dur ? `. ${fmtTime(dur, false)} becomes ${fmtTime(dur / speed, false)}.` : ' next to the original');
      action = () => void tx({ op: 'speed', factor: speed }, 'Changed speed of');
      break;
    case 'sound':
      label = sound === 'mute' ? 'Remove Sound' : 'Even Out Volume';
      disabled ||= !!info && !info.audio_codec;
      note = saves(`${stem} ${sound === 'mute' ? 'muted' : 'normalized'}.${sound === 'mute' ? srcExt : video ? vext : aext}`);
      action = () => void tx({ op: sound }, sound === 'mute' ? 'Removed sound from' : 'Evened out volume of');
      break;
    case 'audio':
      label = `Save as ${audioFmt.toUpperCase()}`;
      disabled ||= !!info && !info.audio_codec;
      note = saves(`${stem} audio.${audioFmt}`, ' next to the video');
      action = () => void go(() => store.mediaExtractAudio(path, audioFmt));
      break;
    case 'gif':
      label = 'Make GIF';
      note = saves(`${stem}.gif`, dur > 20 ? '. Long clips make huge GIFs, so trim it first for a short loop.' : ' next to the video');
      action = () => void go(() => store.videoToGif(path, gifFps, gifWidth));
      break;
    case 'frames':
      label = frameMode === 'one' ? `Save Frame at ${fmtTime(now)}` : `Save a Frame Every ${frameEvery} s`;
      note = frameMode === 'one' ? saves(`${stem} ${playhead().toFixed(1)}s.png`, '. Pause the player on the moment you want.') : <>Saves about {dur ? Math.max(1, Math.floor(dur / frameEvery)) : '?'} pictures in a folder <OutName dir={dirname(path)} name={`${stem} frames`} /></>;
      action = () => void go(() => store.videoExtractFrames(path, frameMode === 'one' ? playhead() : 0, frameMode === 'every' ? frameEvery : 0));
      break;
    case 'subs':
      label = 'Burn In Subtitles';
      disabled ||= !subs;
      note = saves(`${stem} subtitled.${vext}`, '. The text becomes part of the picture, so every player shows it.');
      action = () => void go(() => toolRun('media_burn_subtitles', { path, subtitles: subs }, 'Added subtitles to'));
      break;
    case 'ringtone':
      label = 'Make Ringtone';
      disabled ||= ring[1] - ring[0] < 1;
      note = saves(`${stem} ringtone.m4r`, '. To add it, connect your iPhone and drag the file onto it in Finder.');
      action = () => void go(() => toolRun('media_ringtone', { path, start: ring[0], duration: ring[1] - ring[0] }, 'Made ringtone from'));
      break;
  }

  const sub = info
    ? [basename(path), dur ? fmtTime(dur, false) : '', video ? `${info.width} × ${info.height}` : '', formatSize(info.size, false)].filter(Boolean).join(' · ')
    : basename(path);

  if (mediaTools === false) {
    return (
      <Modal title="Video & Audio Tools" subtitle={basename(path)} onClose={onClose} size="sm" footer={<button className="btn btn-primary" onClick={onClose}>OK</button>}>
        <div className="modal-text">These tools use <b>ffmpeg</b>, which isn't installed. Install it with <code>brew install ffmpeg</code> in Terminal, then open this again.</div>
      </Modal>
    );
  }

  const showPlayer = video && ['trim', 'frames', 'turn', 'crop', 'speed', 'gif', 'convert', 'shrink', 'resize', 'sound', 'audio', 'subs'].includes(tool);

  return (
    <Modal title={video ? 'Video Tools' : 'Audio Tools'} subtitle={sub} onClose={onClose} size="lg" className="img-tools media-tools"
      note={note}
      footer={<Buttons onClose={onClose} busy={busy} busyLabel="Working…" disabled={disabled} label={label} onRun={action} />}>
      <div className="it-layout">
        <nav className="it-nav" role="tablist" aria-orientation="vertical" aria-label="Tools">
          {tools.map(([k, l, icon]) => (
            <button key={k} role="tab" aria-selected={tool === k} className={`it-nav-item${tool === k ? ' on' : ''}`} onClick={() => setTool(k)}>
              {icon}<span>{l}</span>
            </button>
          ))}
        </nav>
        <div className="it-main" role="tabpanel">
          {probeErr && <div className="modal-text">Couldn't read this file's details — it may not be a video or audio file ffmpeg understands.</div>}
          {showPlayer && (
            <div className="mt-player">
              <video ref={player} src={`${convertFileSrc(path)}#t=0.1`} controls preload="metadata"
                style={tool === 'turn' ? { transform: TURN[turn][1] } : undefined}
                onTimeUpdate={e => setNow((e.target as HTMLVideoElement).currentTime)} />
              {tool === 'crop' && info && (
                <div className="mt-crop" aria-hidden="true" style={{
                  left: `${(crop.x / info.width) * 100}%`, top: `${(crop.y / info.height) * 100}%`,
                  width: `${(crop.w / info.width) * 100}%`, height: `${(crop.h / info.height) * 100}%`,
                }} />
              )}
            </div>
          )}

          {tool === 'convert' && (video ? (
            <div className="opt-cards" role="radiogroup" aria-label="Format">
              {VIDEO_FORMATS.map(([k, l, why]) => (
                <button key={k} role="radio" aria-checked={format === k} className={`opt-card${format === k ? ' on' : ''}`} onClick={() => setFormat(k)}>
                  <b>{l}</b><span>{why}</span>
                </button>
              ))}
            </div>
          ) : (
            <AudioFormats value={audioFmt} onChange={setAudioFmt} />
          ))}

          {tool === 'shrink' && (
            <>
              <ModeTabs modes={[['size', 'Fit under a size'], ['quality', 'Choose quality']] as const} value={shrinkBy} onChange={setShrinkBy} />
              {shrinkBy === 'size' ? (
                <>
                  <div className="chip-row" style={{ margin: 0 }}>
                    {SIZE_LIMITS.map(([l, v]) => (
                      <button key={v} className={`chip${mb === v ? ' active' : ''}`} onClick={() => setMb(v)}>{l} · {v} MB</button>
                    ))}
                    <label className="tool-check">or <Stepper value={mb} onChange={setMb} min={1} max={4000} label="Target size in MB" /> MB</label>
                  </div>
                  {info && dur > 0 && (info.size <= mb * 1024 * 1024 ? (
                    <div className="it-result">{formatSize(info.size, false)} <span className="tool-hint">is already under {mb} MB. Pick a smaller size, or use Choose quality.</span></div>
                  ) : (
                    <div className="it-result">{formatSize(info.size, false)} <span>→</span> under {mb} MB
                      {video && <span className="tool-hint"> · about {Math.round((mb * 8 * 1024 * 0.96) / dur)} kbps</span>}</div>
                  ))}
                </>
              ) : (
                <>
                  <div className="st-row">
                    <span className="tool-hint">Smaller file</span>
                    <input type="range" className="it-range" min={18} max={40} value={58 - crf} onChange={e => setCrf(58 - Number(e.target.value))} aria-label="Quality" />
                    <span className="tool-hint">Better picture</span>
                  </div>
                  <div className="tool-hint">{crf <= 23 ? 'Looks the same as the original.' : crf <= 30 ? 'Good for sharing — small quality loss.' : 'Much smaller — noticeably softer.'} Saves an MP4.</div>
                </>
              )}
            </>
          )}

          {tool === 'trim' && dur > 0 && (
            <>
              {info?.audio_codec && (
                <Waveform path={path} duration={dur} start={range[0]} end={range[1]} onChange={(a, b) => { setRange([a, b]); seek(a); }} />
              )}
              <div className="st-row">
                <TimeBox label="From" value={range[0]} max={dur} onChange={s => setRange([Math.min(s, range[1] - 0.1), range[1]])} onNow={video ? () => setRange([Math.min(playhead(), range[1] - 0.1), range[1]]) : undefined} />
                <TimeBox label="To" value={range[1]} max={dur} onChange={s => setRange([range[0], Math.max(s, range[0] + 0.1)])} onNow={video ? () => setRange([range[0], Math.max(playhead(), range[0] + 0.1)]) : undefined} />
              </div>
              <div className="tool-hint">{info?.audio_codec ? 'Drag the edges on the waveform, ' : ''}{video ? 'or play to the spot and press “Use playhead”.' : 'or type the times.'}</div>
            </>
          )}

          {tool === 'turn' && (
            <div className="it-turns" role="radiogroup" aria-label="Rotate or flip">
              {(['left', 'right', '180', 'flipH', 'flipV'] as const).map(k => (
                <button key={k} role="radio" aria-checked={turn === k} className={`opt-card it-turn${turn === k ? ' on' : ''}`} onClick={() => setTurn(k)}>
                  <span className="it-turn-glyph" style={{ transform: TURN[k][1] }}>F</span>
                  <b>{TURN[k][0]}</b>
                </button>
              ))}
            </div>
          )}

          {tool === 'resize' && info && (
            <div className="chip-row" role="radiogroup" style={{ margin: 0 }}>
              {[2160, 1440, 1080, 720, 540, 480, 360].filter(h => h < info.height).map(h => (
                <button key={h} role="radio" aria-checked={height === h} className={`chip${height === h ? ' active' : ''}`} onClick={() => setHeight(h)}>
                  {h}p{h === 1080 ? ' · Full HD' : h === 720 ? ' · HD' : h === 2160 ? ' · 4K' : ''}
                </button>
              ))}
              {![2160, 1440, 1080, 720, 540, 480, 360].some(h => h < info.height) && <span className="tool-hint">This video is already very small.</span>}
            </div>
          )}

          {tool === 'crop' && info && (
            <>
              <div className="opt-cards" role="radiogroup" aria-label="Shape">
                {CROPS.map(([l, why, a]) => (
                  <button key={l} role="radio" aria-checked={cropAspect === a} className={`opt-card${cropAspect === a ? ' on' : ''}`} onClick={() => setCropAspect(a)}>
                    <b>{l}</b><span>{why}</span>
                  </button>
                ))}
              </div>
              {cropAspect !== null ? (
                <div className="st-row">
                  <label className="tool-check" style={{ flex: 1 }}>Position
                    <input type="range" className="it-range" min={0} max={Math.max(0, crop.w < info.width ? info.width - crop.w : info.height - crop.h)}
                      value={crop.w < info.width ? crop.x : crop.y}
                      onChange={e => { const v = Number(e.target.value); setCrop(c => (c.w < info.width ? { ...c, x: v } : { ...c, y: v })); }} />
                  </label>
                  <span className="tool-hint">{crop.w} × {crop.h}</span>
                </div>
              ) : (
                <div className="st-row">
                  {(['x', 'y', 'w', 'h'] as const).map(k => (
                    <Field key={k} label={k === 'w' ? 'Width' : k === 'h' ? 'Height' : k === 'x' ? 'Left' : 'Top'}>
                      <input className="modal-input tool-num" type="number" min={0} value={crop[k]} onChange={e => setCrop({ ...crop, [k]: Math.max(0, Number(e.target.value) || 0) })} />
                    </Field>
                  ))}
                </div>
              )}
            </>
          )}

          {tool === 'speed' && (
            <div className="chip-row" role="radiogroup" style={{ margin: 0 }}>
              {[0.25, 0.5, 0.75, 1.25, 1.5, 2, 3, 4].map(s => (
                <button key={s} role="radio" aria-checked={speed === s} className={`chip${speed === s ? ' active' : ''}`}
                  onClick={() => { setSpeed(s); if (player.current) player.current.playbackRate = s; }}>
                  {s}×{s === 0.25 || s === 0.5 ? ' slow-mo' : ''}
                </button>
              ))}
            </div>
          )}

          {tool === 'sound' && (
            <div className="opt-cards" role="radiogroup">
              <button role="radio" aria-checked={sound === 'normalize'} className={`opt-card${sound === 'normalize' ? ' on' : ''}`} onClick={() => setSound('normalize')}>
                <b>Even out volume</b><span>Quiet parts louder, loud parts calmer — good for lectures and voice memos.</span>
              </button>
              {video && (
                <button role="radio" aria-checked={sound === 'mute'} className={`opt-card${sound === 'mute' ? ' on' : ''}`} onClick={() => setSound('mute')}>
                  <b>Remove sound</b><span>Keeps the picture, drops all audio.</span>
                </button>
              )}
            </div>
          )}

          {tool === 'audio' && <AudioFormats value={audioFmt} onChange={setAudioFmt} />}

          {tool === 'gif' && (
            <>
              <Field label="Width" stack>
                <div className="chip-row" style={{ margin: 0 }}>
                  {[320, 480, 640, 960].map(w => <button key={w} className={`chip${gifWidth === w ? ' active' : ''}`} onClick={() => setGifWidth(w)}>{w} px{w === 480 ? ' · chat' : w === 960 ? ' · sharp' : ''}</button>)}
                </div>
              </Field>
              <label className="tool-check">Smoothness <input type="range" min={5} max={30} value={gifFps} onChange={e => setGifFps(Number(e.target.value))} /> {gifFps} frames/s</label>
            </>
          )}

          {tool === 'frames' && (
            <>
              <ModeTabs modes={[['one', 'This moment'], ['every', 'Every few seconds']] as const} value={frameMode} onChange={setFrameMode} />
              {frameMode === 'every' && (
                <label className="tool-field">Every <Stepper value={frameEvery} onChange={setFrameEvery} min={1} max={600} label="Seconds between frames" /> seconds</label>
              )}
            </>
          )}

          {tool === 'subs' && (subsList.length ? (
            <Field label="Subtitle file" stack>
              <select className="profile-terminal" value={subs} onChange={e => setSubs(e.target.value)}>
                {subsList.map(s => <option key={s.path} value={s.path}>{s.name}</option>)}
              </select>
            </Field>
          ) : (
            <div className="modal-text">No subtitle file in this folder. Put an .srt, .vtt or .ass next to the video — or make one with <b>Transcribe Speech → Save Subtitles</b>.</div>
          ))}

          {tool === 'ringtone' && dur > 0 && (
            <>
              {info?.audio_codec && <Waveform path={path} duration={dur} start={ring[0]} end={ring[1]} onChange={(s, e) => setRing([s, Math.min(e, s + 40)])} />}
              <div className="it-result">{fmtTime(ring[0])} – {fmtTime(ring[1])} <span>·</span> {(ring[1] - ring[0]).toFixed(1)} s <span className="tool-hint">(iPhone allows up to 40 s)</span></div>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}

function AudioFormats({ value, onChange }: { value: string; onChange: (f: string) => void }) {
  return (
    <div className="opt-cards" role="radiogroup" aria-label="Audio format">
      {AUDIO_FORMATS.map(([f, why]) => (
        <button key={f} role="radio" aria-checked={value === f} className={`opt-card${value === f ? ' on' : ''}`} onClick={() => onChange(f)}>
          <b>{f.toUpperCase()}</b><span>{why}</span>
        </button>
      ))}
    </div>
  );
}
