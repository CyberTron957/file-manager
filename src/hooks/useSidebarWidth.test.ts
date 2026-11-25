import { beforeEach, describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useSidebarWidth } from './useSidebarWidth';

beforeEach(() => localStorage.clear());

describe('useSidebarWidth', () => {
  it('starts at the layout default, then remembers a committed width', () => {
    const a = renderHook(() => useSidebarWidth('comfortable', 220, 140, 380));
    expect(a.result.current[0]).toBe(220);
    act(() => { a.result.current[1](300); a.result.current[2](300); });
    expect(a.result.current[0]).toBe(300);
    a.unmount();

    // A new window (or the next launch) opens at the saved width.
    const b = renderHook(() => useSidebarWidth('comfortable', 220, 140, 380));
    expect(b.result.current[0]).toBe(300);
  });

  it('keeps a width per layout', () => {
    const { result, rerender } = renderHook(({ l, d }) => useSidebarWidth(l, d, 140, 380), {
      initialProps: { l: 'comfortable', d: 220 },
    });
    act(() => result.current[2](260));
    rerender({ l: 'compact', d: 200 });
    expect(result.current[0]).toBe(200);
    act(() => result.current[2](180));
    rerender({ l: 'comfortable', d: 220 });
    expect(result.current[0]).toBe(260);
  });

  it('clamps a stored width that is out of range or corrupt', () => {
    localStorage.setItem('fm.sidebarWidth.v1', JSON.stringify({ comfortable: 9999 }));
    expect(renderHook(() => useSidebarWidth('comfortable', 220, 140, 380)).result.current[0]).toBe(380);
    localStorage.setItem('fm.sidebarWidth.v1', 'not json');
    expect(renderHook(() => useSidebarWidth('comfortable', 220, 140, 380)).result.current[0]).toBe(220);
  });
});
