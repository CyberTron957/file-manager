import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useMouseHistory } from './useMouseHistory';

const { getState } = vi.hoisted(() => ({ getState: vi.fn() }));
vi.mock('../store', () => ({ useAppStore: { getState } }));

const goBack = vi.fn();
const goForward = vi.fn();
const click = (type: string, button: number, target: EventTarget = document.body) =>
  target.dispatchEvent(new MouseEvent(type, { button, bubbles: true, cancelable: true }));

beforeEach(() => {
  vi.clearAllMocks();
  getState.mockReturnValue({ goBack, goForward });
});

describe('mouse history buttons', () => {
  it.each([[3, 'back', goBack], [4, 'forward', goForward]] as const)(
    'navigates %s (%s) only on release and cancels browser history',
    (button, _direction, navigate) => {
      renderHook(useMouseHistory);
      expect(click('mousedown', button)).toBe(false);
      expect(navigate).not.toHaveBeenCalled();
      expect(click('mouseup', button)).toBe(false);
      expect(click('auxclick', button)).toBe(false);
      expect(navigate).toHaveBeenCalledTimes(1);
      expect(getState).toHaveBeenCalledTimes(1);
    },
  );

  it('leaves primary, middle, right, and unknown buttons alone', () => {
    renderHook(useMouseHistory);
    for (const button of [0, 1, 2, 5]) {
      expect(click('mousedown', button)).toBe(true);
      expect(click('mouseup', button)).toBe(true);
      expect(click('auxclick', button)).toBe(true);
    }
    expect(getState).not.toHaveBeenCalled();
  });

  it('does not navigate behind a modal or pass the side button to its controls', () => {
    renderHook(useMouseHistory);
    const modal = document.createElement('div');
    modal.className = 'modal-backdrop';
    document.body.append(modal);
    try {
      const onMouseUp = vi.fn();
      modal.addEventListener('mouseup', onMouseUp);
      expect(click('mouseup', 3, modal)).toBe(false);
      expect(onMouseUp).not.toHaveBeenCalled();
      expect(getState).not.toHaveBeenCalled();
    } finally {
      modal.remove();
    }
  });

  it('removes its listeners when the file window unmounts', () => {
    renderHook(useMouseHistory).unmount();
    expect(click('mouseup', 4)).toBe(true);
    expect(getState).not.toHaveBeenCalled();
  });
});
