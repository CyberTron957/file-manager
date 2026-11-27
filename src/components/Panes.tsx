import { Fragment, useRef } from 'react';
import { closePane, commitPaneSizes, focusNextPane, PaneStoreContext, setActivePane, setPaneSizes, usePanes } from '../store';
import { FileList } from './FileList';
import { Breadcrumbs } from './PathBar';
import '../styles/panes.css';

/** A pane is never squeezed narrower than this while dragging the gap. */
const PANE_MIN_W = 220;

/** Put the keyboard in pane `id`'s file list. */
export function focusPaneList(id: number): void {
  // A timeout, not a frame: after React has drawn the pane, even in a window
  // that isn't being painted.
  setTimeout(() => {
    (document.querySelector(`[data-pane="${id}"] .file-list`) as HTMLElement | null)?.focus();
  }, 0);
}

/**
 * The window's file panes. One pane looks exactly as the window always did;
 * split view puts two to four side by side, each with its own path header.
 * Clicking or focusing anywhere in a pane makes it the active one — the
 * toolbar, sidebar and menus then act on it.
 */
export function Panes() {
  const order = usePanes(s => s.order);
  const stores = usePanes(s => s.stores);

  if (order.length === 1) {
    return (
      <PaneStoreContext.Provider value={stores[order[0]]}>
        <div className="content-pane" data-pane={order[0]}>
          <FileList />
        </div>
      </PaneStoreContext.Provider>
    );
  }

  return (
    <div className="panes">
      {order.map((id, i) => (
        <Fragment key={id}>
          {i > 0 && <PaneGap left={order[i - 1]} right={id} />}
          <PaneStoreContext.Provider value={stores[id]}>
            <Pane id={id} index={i} count={order.length} />
          </PaneStoreContext.Provider>
        </Fragment>
      ))}
    </div>
  );
}

function Pane({ id, index, count }: { id: number; index: number; count: number }) {
  const active = usePanes(s => s.active === id);
  const grow = usePanes(s => s.sizes[id] ?? 1);
  const activate = () => setActivePane(id);
  return (
    <section
      className={`content-pane pane${active ? ' active' : ''}`}
      data-pane={id}
      style={{ flexGrow: grow }}
      aria-label={`Pane ${index + 1} of ${count}${active ? ', active' : ''}`}
      onPointerDownCapture={activate}
      onFocusCapture={activate}
      onKeyDown={e => {
        // Tab in a file list goes to the next pane (⇧Tab the one before), as
        // in other two-pane file managers.
        if (e.key !== 'Tab' || e.metaKey || e.ctrlKey || e.altKey) return;
        if (!(e.target as HTMLElement).closest('.file-list')) return;
        e.preventDefault();
        focusNextPane(e.shiftKey ? -1 : 1);
        focusPaneList(usePanes.getState().active);
      }}
    >
      <div className="pane-head">
        <nav className="pane-crumbs" aria-label="Path">
          <Breadcrumbs />
        </nav>
        <button
          type="button"
          className="pane-close"
          title="Close this pane"
          aria-label="Close this pane"
          // Don't let the click make the pane active first: it's going.
          onPointerDownCapture={e => e.stopPropagation()}
          onClick={() => closePane(id)}
        >
          <svg width="8" height="8" viewBox="0 0 10 10" aria-hidden="true"><path d="M1 1l8 8M9 1l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
        </button>
      </div>
      <FileList />
    </section>
  );
}

/** The space between two panes: drag to share the width, double-click to even it out. */
function PaneGap({ left, right }: { left: number; right: number }) {
  const ref = useRef<HTMLDivElement>(null);

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const gap = ref.current;
    const a = gap?.previousElementSibling as HTMLElement | null;
    const b = gap?.nextElementSibling as HTMLElement | null;
    if (!gap || !a || !b) return;
    e.preventDefault();
    gap.setPointerCapture(e.pointerId);
    const { sizes } = usePanes.getState();
    const total = (sizes[left] ?? 1) + (sizes[right] ?? 1);
    const wa = a.getBoundingClientRect().width;
    const wb = b.getBoundingClientRect().width;
    const startX = e.clientX;
    const move = (ev: PointerEvent) => {
      const na = Math.min(Math.max(wa + ev.clientX - startX, PANE_MIN_W), wa + wb - PANE_MIN_W);
      setPaneSizes({ [left]: (total * na) / (wa + wb), [right]: (total * (wa + wb - na)) / (wa + wb) });
    };
    const up = () => {
      gap.removeEventListener('pointermove', move);
      gap.removeEventListener('pointerup', up);
      gap.removeEventListener('pointercancel', up);
      commitPaneSizes();
    };
    gap.addEventListener('pointermove', move);
    gap.addEventListener('pointerup', up);
    gap.addEventListener('pointercancel', up);
  };

  const even = () => {
    const { sizes } = usePanes.getState();
    const half = ((sizes[left] ?? 1) + (sizes[right] ?? 1)) / 2;
    setPaneSizes({ [left]: half, [right]: half });
    commitPaneSizes();
  };

  return (
    <div
      ref={ref}
      className="pane-gap"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize panes"
      title="Drag to resize · double-click to make equal"
      onPointerDown={onPointerDown}
      onDoubleClick={even}
    />
  );
}
