import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import '../../styles/tools.css';

export const basename = (p: string) => p.split('/').filter(Boolean).pop() ?? p;
export const dirname = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';
/** A folder path short enough for one line: "~" for home, then "…/" and the last two folders. */
export function shortDir(p: string): string {
  const home = p.replace(/^\/Users\/[^/]+/, '~');
  const parts = home.split('/').filter(Boolean);
  if (home.length <= 44 || parts.length <= 3) return home;
  return `…/${parts.slice(-2).join('/')}`;
}

export const extOf = (p: string) => {
  const b = basename(p);
  const i = b.lastIndexOf('.');
  return i > 0 ? b.slice(i + 1).toLowerCase() : '';
};

/** Open dialogs: each one's close action and its element. */
const closers: { close: { current: () => void }; el: React.RefObject<HTMLElement | null> }[] = [];

/**
 * Lets the window close this dialog (`el` is its element): a tool window's
 * red button and ⌘W go through the dialog's own `onClose`, so one that asks
 * before discarding edits still asks.
 */
export function useWindowClose(onClose: () => void, el: React.RefObject<HTMLElement | null>) {
  const close = useRef(onClose);
  useEffect(() => { close.current = onClose; });
  useEffect(() => {
    const me = { close, el };
    closers.push(me);
    return () => {
      const i = closers.indexOf(me);
      if (i >= 0) closers.splice(i, 1);
    };
  }, [el]);
}

/** Closes the innermost open dialog as its × would; false when none is open. */
export function closeTopDialog(): boolean {
  // Innermost: holds no other open dialog (effects run children first, so
  // the order they registered in says nothing about nesting).
  const inner = closers.filter(c => !closers.some(o => o !== c && o.el.current && c.el.current?.contains(o.el.current)));
  const top = inner[inner.length - 1];
  if (!top) return false;
  top.close.current();
  return true;
}

/**
 * The shared tool dialog frame: title (+ optional subtitle, usually the
 * file), Escape / click-out / × to close. With `footer`, the body scrolls
 * and the footer (buttons, plus an optional `note` on the left saying what
 * gets written where) stays pinned at the bottom.
 */
export function Modal({ title, subtitle, children, onClose, wide, size, className, footer, note }: {
  title: string;
  subtitle?: React.ReactNode;
  children: React.ReactNode;
  onClose: () => void;
  wide?: boolean;
  /** sm 440px · md 560px · lg 780px · xl near full window. */
  size?: 'sm' | 'md' | 'lg' | 'xl';
  className?: string;
  footer?: React.ReactNode;
  note?: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // A nested layer (page zoom) handles its own Escape.
        if (e.defaultPrevented || ref.current?.querySelector('[data-esc-layer]')) return;
        e.stopPropagation(); onClose(); return;
      }
      // Keys aimed outside the dialog (focus on the page behind it) must not
      // reach the file list: Delete would trash the selection, ⌘Z undo a move.
      const t = e.target as Node | null;
      if (!t || !ref.current?.contains(t)) e.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  useWindowClose(onClose, ref);
  const sized = size ? ` tool-modal-${size}` : wide ? ' tool-modal-wide' : '';
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        ref={ref}
        className={`modal tool-modal${sized}${footer !== undefined ? ' tool-modal-framed' : ''}${className ? ` ${className}` : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={e => e.stopPropagation()}
        onKeyDown={e => e.stopPropagation()}
      >
        <div className="tool-head">
          <div className="tool-head-text">
            <div className="modal-title">{title}</div>
            {subtitle && <div className="tool-subtitle">{subtitle}</div>}
          </div>
          <button className="tool-x" aria-label="Close" title="Close (Esc)" onClick={onClose}>
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M1 1l8 8M9 1l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
          </button>
        </div>
        {footer !== undefined ? (
          <>
            <div className="tool-body">{children}</div>
            <div className="tool-foot">
              <div className="tool-note">{note}</div>
              <div className="tool-foot-actions">{footer}</div>
            </div>
          </>
        ) : children}
      </div>
    </div>
  );
}

/** Cancel + primary button pair for a dialog footer. */
export function Buttons({ onClose, busy, disabled, label, busyLabel, onRun, danger, extra }: {
  onClose: () => void;
  busy?: boolean;
  disabled?: boolean;
  label: string;
  busyLabel?: string;
  onRun: () => void;
  danger?: boolean;
  extra?: React.ReactNode;
}) {
  return (
    <>
      {extra}
      <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
      <button className={`btn btn-primary${danger ? ' danger' : ''}`} disabled={busy || disabled} onClick={onRun}>
        {busy ? (busyLabel ?? 'Working…') : label}
      </button>
    </>
  );
}

/** "Saves “X.pdf” next to the original" footer note. */
export function SavesNote({ name, count, verb = 'Saves', src }: { name?: string; count?: number; verb?: string; src?: string }) {
  if (count !== undefined && count !== 1) return <>{verb} {count} new files next to the original</>;
  return <>{verb} {name ? (src ? <OutName dir={dirname(src)} name={name} /> : <b>“{name}”</b>) : 'a new copy'} next to the original</>;
}

/**
 * The name a tool will really write into `dir`: `name`, or "name copy.ext" /
 * "name copy 2.ext" when that's taken (the backend's `unique_dest`). Shows
 * `name` until the check answers, which takes a few milliseconds.
 */
export function useFreeName(dir: string | undefined, name: string): string {
  const key = `${dir ?? ''}\0${name}`;
  const [free, setFree] = useState<{ key: string; name: string } | null>(null);
  useEffect(() => {
    if (!dir || !name) return;
    let live = true;
    invoke<string[]>('free_names', { dir, names: [name] })
      .then(r => { if (live) setFree({ key, name: r[0] || name }); })
      .catch(() => {});
    return () => { live = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return free?.key === key ? free.name : name;
}

/** A bold, quoted output name, corrected for a name that's already taken in `dir`. */
export function OutName({ dir, name }: { dir: string; name: string }) {
  const free = useFreeName(dir, name);
  return <b title={free !== name ? `“${name}” already exists, so this name is used instead` : undefined}>“{free}”</b>;
}

/** "<stem> <suffix>.<ext>" — the name a backend `dest_for` will pick. */
export function outName(path: string, suffix: string, ext?: string): string {
  const b = basename(path);
  const i = b.lastIndexOf('.');
  const stem = i > 0 ? b.slice(0, i) : b;
  return `${stem} ${suffix}.${ext ?? (i > 0 ? b.slice(i + 1) : '')}`;
}

/** − [n] + number box. */
export function Stepper({ value, onChange, min = 1, max = 9999, label, step = 1 }: {
  value: number; onChange: (n: number) => void; min?: number; max?: number; label?: string;
  /** How far − and + move; they snap to multiples of it (typing any number still works). */
  step?: number;
}) {
  const clamp = (n: number) => Math.max(min, Math.min(max, n));
  const down = () => clamp(step === 1 ? value - 1 : Math.ceil(value / step) * step - step);
  const up = () => clamp(step === 1 ? value + 1 : Math.floor(value / step) * step + step);
  return (
    <span className="stepper">
      <button type="button" aria-label="Fewer" disabled={value <= min} onClick={() => onChange(down())}>−</button>
      <input type="number" aria-label={label} value={value} min={min} max={max} step={step}
        onChange={e => { const n = Number(e.target.value); if (Number.isFinite(n) && e.target.value !== '') onChange(clamp(Math.round(n))); }} />
      <button type="button" aria-label="More" disabled={value >= max} onClick={() => onChange(up())}>+</button>
    </span>
  );
}

/** Password box with Show/Hide. */
export function PasswordInput({ value, onChange, autoFocus, onEnter, label, placeholder }: {
  value: string; onChange: (v: string) => void; autoFocus?: boolean; onEnter?: () => void; label?: string; placeholder?: string;
}) {
  const [show, setShow] = useState(false);
  return (
    <span className="pw-wrap">
      <input className="modal-input" type={show ? 'text' : 'password'} value={value} autoFocus={autoFocus}
        aria-label={label} placeholder={placeholder} spellCheck={false} autoComplete="new-password"
        onChange={e => onChange(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && onEnter) onEnter(); }} />
      <button type="button" className="pw-eye" tabIndex={-1} aria-label={show ? 'Hide password' : 'Show password'} onClick={() => setShow(!show)}>{show ? 'Hide' : 'Show'}</button>
    </span>
  );
}

/** 0 (empty) … 4 (strong): a rough guess from length and character mix. */
export function pwStrength(pw: string): number {
  if (!pw) return 0;
  let s = 0;
  if (pw.length >= 8) s++;
  if (pw.length >= 12) s++;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) s++;
  if (/\d/.test(pw) && /[^A-Za-z0-9]/.test(pw)) s++;
  return Math.max(1, s);
}

/** Four bars + Weak / Fair / Good / Strong under a new password. */
export function PasswordMeter({ pw }: { pw: string }) {
  if (!pw) return null;
  const st = pwStrength(pw);
  const meter = ['', '#ff453a', '#ff9f0a', '#30d158', '#30d158'][st];
  return (
    <div className="pw-meter" style={{ ['--meter' as string]: meter }} aria-live="polite">
      {[1, 2, 3, 4].map(k => <i key={k} className={k <= st ? 'on' : ''} />)}
      <span>{['', 'Weak', 'Fair', 'Good', 'Strong'][st]}</span>
    </div>
  );
}

/** A row of mutually exclusive mode buttons. */
export function ModeTabs<T extends string>({ modes, value, onChange, columns }: {
  modes: readonly (readonly [T, string])[];
  value: T;
  onChange: (m: T) => void;
  columns?: number;
}) {
  return (
    <div
      className={`tool-modes${columns ? ' tool-modes-grid' : ''}`}
      role="tablist"
      style={columns ? { gridTemplateColumns: `repeat(${columns}, 1fr)` } : undefined}
    >
      {modes.map(([k, label]) => (
        <button
          key={k}
          role="tab"
          aria-selected={value === k}
          className={`btn btn-ghost tool-mode${value === k ? ' active' : ''}`}
          onClick={() => onChange(k)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/** A labelled field: visible label text + control, for dialogs. */
export function Field({ label, children, hint, stack }: { label: string; children: React.ReactNode; hint?: string; stack?: boolean }) {
  return (
    <label className={`tool-field${stack ? ' tool-field-stack' : ''}`}>
      <span className="tool-field-label">{label}</span>
      {children}
      {hint && <span className="tool-hint">{hint}</span>}
    </label>
  );
}

export function Loading({ text }: { text: string }) {
  return <div className="ft-loading"><div className="spinner" />{text}</div>;
}

export function ErrorCard({ title = 'Something went wrong', text }: { title?: string; text: string }) {
  return (
    <div className="validate-card bad">
      <span className="validate-icon" aria-hidden="true">!</span>
      <div><b>{title}</b><div className="tool-hint">{text}</div></div>
    </div>
  );
}
