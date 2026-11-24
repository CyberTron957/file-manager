import { useEffect, useRef } from 'react';
import '../../styles/tools.css';

export const basename = (p: string) => p.split('/').filter(Boolean).pop() ?? p;
export const dirname = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';
export const extOf = (p: string) => {
  const b = basename(p);
  const i = b.lastIndexOf('.');
  return i > 0 ? b.slice(i + 1).toLowerCase() : '';
};

/** The shared tool dialog frame: title, Escape to close, click-out to close. */
export function Modal({ title, children, onClose, wide, className }: {
  title: string;
  children: React.ReactNode;
  onClose: () => void;
  wide?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); return; }
      // Keys aimed outside the dialog (focus on the page behind it) must not
      // reach the file list: Delete would trash the selection, ⌘Z undo a move.
      const t = e.target as Node | null;
      if (!t || !ref.current?.contains(t)) e.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        ref={ref}
        className={`modal tool-modal${wide ? ' tool-modal-wide' : ''}${className ? ` ${className}` : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={e => e.stopPropagation()}
        onKeyDown={e => e.stopPropagation()}
      >
        <div className="modal-title">{title}</div>
        {children}
      </div>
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
export function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <label className="tool-field">
      <span className="tool-field-label">{label}</span>
      {children}
      {hint && <span className="tool-hint">{hint}</span>}
    </label>
  );
}
