import { describe, it, expect, vi } from 'vitest';
import { useState } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { useDragResize, type DragResizeOptions } from './useDragResize';

type HarnessProps = Omit<DragResizeOptions, 'value' | 'onChange'> & {
  initial: number;
  onChange?: (n: number) => void;
};

/**
 * Renders the handle against real state, so each test observes the same
 * value round-trip a real pane does rather than a mocked `value` prop.
 */
function Harness({ initial, onChange, ...rest }: HarnessProps) {
  const [width, setWidth] = useState(initial);
  const { handleProps } = useDragResize({
    ...rest,
    value: width,
    onChange: next => {
      setWidth(next);
      onChange?.(next);
    },
  });
  return (
    <>
      <div data-testid="handle" {...handleProps} />
      <output data-testid="width">{width}</output>
    </>
  );
}

const handle = () => screen.getByTestId('handle');
const width = () => Number(screen.getByTestId('width').textContent);

/** One complete drag gesture, in pixels moved along x. */
function drag(by: number, from = 0) {
  fireEvent.pointerDown(handle(), { button: 0, pointerId: 1, clientX: from });
  fireEvent.pointerMove(handle(), { pointerId: 1, clientX: from + by });
  fireEvent.pointerUp(handle(), { pointerId: 1, clientX: from + by });
}

describe('useDragResize', () => {
  it('grows by the distance dragged', () => {
    render(<Harness initial={200} min={100} max={400} />);
    drag(60);
    expect(width()).toBe(260);
  });

  it('clamps at both bounds', () => {
    render(<Harness initial={200} min={140} max={380} />);

    drag(-1000);
    expect(width()).toBe(140);

    drag(1000);
    expect(width()).toBe(380);
  });

  // The preview divider sits on the panel's left edge.
  it('grows on leftward drags when inverted', () => {
    render(<Harness initial={300} min={100} max={600} invert />);
    drag(-80);
    expect(width()).toBe(380);
  });

  it('rounds fractional positions to whole pixels', () => {
    render(<Harness initial={200} min={100} max={400} />);
    fireEvent.pointerDown(handle(), { button: 0, pointerId: 1, clientX: 0 });
    fireEvent.pointerMove(handle(), { pointerId: 1, clientX: 10.6 });
    expect(width()).toBe(211);
  });

  it('re-reads a functional max at drag time', () => {
    let ceiling = 300;
    render(<Harness initial={200} min={100} max={() => ceiling} />);

    drag(1000);
    expect(width()).toBe(300);

    ceiling = 500;
    drag(1000);
    expect(width()).toBe(500);
  });

  // A window narrow enough to invert the bounds must not produce a size below min.
  it('honours min when a dynamic max falls below it', () => {
    render(<Harness initial={200} min={260} max={() => 80} />);
    drag(-500);
    expect(width()).toBe(260);
  });

  it('commits once, with the final value', () => {
    const onCommit = vi.fn();
    render(<Harness initial={200} min={100} max={400} onCommit={onCommit} />);

    fireEvent.pointerDown(handle(), { button: 0, pointerId: 1, clientX: 0 });
    fireEvent.pointerMove(handle(), { pointerId: 1, clientX: 30 });
    fireEvent.pointerMove(handle(), { pointerId: 1, clientX: 90 });
    expect(onCommit).not.toHaveBeenCalled();

    fireEvent.pointerUp(handle(), { pointerId: 1, clientX: 90 });
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(290);
  });

  it('commits when the gesture is cancelled', () => {
    const onCommit = vi.fn();
    render(<Harness initial={200} min={100} max={400} onCommit={onCommit} />);

    fireEvent.pointerDown(handle(), { button: 0, pointerId: 1, clientX: 0 });
    fireEvent.pointerMove(handle(), { pointerId: 1, clientX: 40 });
    fireEvent.pointerCancel(handle(), { pointerId: 1, clientX: 40 });
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(240);
  });

  it('ignores movement outside a drag', () => {
    const onChange = vi.fn();
    render(<Harness initial={200} min={100} max={400} onChange={onChange} />);

    fireEvent.pointerMove(handle(), { pointerId: 1, clientX: 500 });
    expect(onChange).not.toHaveBeenCalled();
    expect(width()).toBe(200);
  });

  it('ignores non-primary buttons', () => {
    render(<Harness initial={200} min={100} max={400} />);
    fireEvent.pointerDown(handle(), { button: 2, pointerId: 1, clientX: 0 });
    fireEvent.pointerMove(handle(), { pointerId: 1, clientX: 100 });
    expect(width()).toBe(200);
  });

  it('does not commit a stray pointerup', () => {
    const onCommit = vi.fn();
    render(<Harness initial={200} min={100} max={400} onCommit={onCommit} />);
    fireEvent.pointerUp(handle(), { pointerId: 1, clientX: 0 });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('snaps to resetTo on double-click and commits', () => {
    const onCommit = vi.fn();
    render(<Harness initial={200} min={100} max={400} resetTo={220} onCommit={onCommit} />);

    fireEvent.doubleClick(handle());
    expect(width()).toBe(220);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(220);
  });

  it('leaves the size alone on double-click when resetTo is unset', () => {
    render(<Harness initial={200} min={100} max={400} />);
    fireEvent.doubleClick(handle());
    expect(width()).toBe(200);
  });

  describe('keyboard', () => {
    it('resizes with the arrow keys and commits each step', () => {
      const onCommit = vi.fn();
      render(<Harness initial={200} min={100} max={400} step={16} onCommit={onCommit} />);

      fireEvent.keyDown(handle(), { key: 'ArrowRight' });
      expect(width()).toBe(216);

      fireEvent.keyDown(handle(), { key: 'ArrowLeft' });
      expect(width()).toBe(200);

      expect(onCommit).toHaveBeenCalledTimes(2);
    });

    it('reverses arrow direction when inverted', () => {
      render(<Harness initial={200} min={100} max={400} step={10} invert />);
      fireEvent.keyDown(handle(), { key: 'ArrowLeft' });
      expect(width()).toBe(210);
    });

    it('resets with Home', () => {
      render(<Harness initial={350} min={100} max={400} resetTo={220} />);
      fireEvent.keyDown(handle(), { key: 'Home' });
      expect(width()).toBe(220);
    });

    // The file list also binds arrows, so a handled key must not bubble.
    it('stops handled keys from propagating but lets others through', () => {
      const onParentKeyDown = vi.fn();
      render(
        <div onKeyDown={onParentKeyDown}>
          <Harness initial={200} min={100} max={400} />
        </div>
      );

      fireEvent.keyDown(handle(), { key: 'ArrowRight' });
      expect(onParentKeyDown).not.toHaveBeenCalled();

      fireEvent.keyDown(handle(), { key: 'a' });
      expect(onParentKeyDown).toHaveBeenCalledOnce();
    });
  });

  describe('accessibility', () => {
    it('exposes the splitter role with current bounds', () => {
      render(<Harness initial={250} min={140} max={380} label="Resize sidebar" />);
      const separator = screen.getByRole('separator', { name: 'Resize sidebar' });

      expect(separator).toHaveAttribute('aria-orientation', 'vertical');
      expect(separator).toHaveAttribute('aria-valuenow', '250');
      expect(separator).toHaveAttribute('aria-valuemin', '140');
      expect(separator).toHaveAttribute('aria-valuemax', '380');
      expect(separator).toHaveAttribute('tabindex', '0');
    });

    it('keeps aria-valuenow in step with the size', () => {
      render(<Harness initial={200} min={100} max={400} />);
      drag(50);
      expect(handle()).toHaveAttribute('aria-valuenow', '250');
    });
  });

  describe('drag styling', () => {
    it('marks the handle while dragging', () => {
      render(<Harness initial={200} min={100} max={400} />);
      expect(handle().className).toBe('resize-handle');

      fireEvent.pointerDown(handle(), { button: 0, pointerId: 1, clientX: 0 });
      expect(handle().className).toBe('resize-handle dragging');

      fireEvent.pointerUp(handle(), { pointerId: 1, clientX: 0 });
      expect(handle().className).toBe('resize-handle');
    });

    it('holds the resize cursor for the gesture and restores it after', () => {
      document.body.style.cursor = 'default';
      render(<Harness initial={200} min={100} max={400} />);

      fireEvent.pointerDown(handle(), { button: 0, pointerId: 1, clientX: 0 });
      expect(document.body.style.cursor).toBe('col-resize');
      expect(document.body.style.userSelect).toBe('none');

      fireEvent.pointerUp(handle(), { pointerId: 1, clientX: 0 });
      expect(document.body.style.cursor).toBe('default');
      document.body.style.cursor = '';
    });

    it('restores the cursor if the handle unmounts mid-drag', () => {
      const { unmount } = render(<Harness initial={200} min={100} max={400} />);
      fireEvent.pointerDown(handle(), { button: 0, pointerId: 1, clientX: 0 });
      expect(document.body.style.cursor).toBe('col-resize');

      unmount();
      expect(document.body.style.cursor).toBe('');
    });
  });
});
