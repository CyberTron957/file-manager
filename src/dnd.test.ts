import { describe, it, expect } from 'vitest';
import { dropPointToClient } from './dnd';

const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';
const WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/120.0';
const LINUX = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15';

describe('dropPointToClient', () => {
  it('leaves macOS positions unscaled on Retina (they are already logical points)', () => {
    expect(dropPointToClient({ x: 300, y: 120 }, { userAgent: MAC, ratio: 2, insetTop: 0 }))
      .toEqual({ x: 300, y: 120 });
  });

  it('takes the title-bar inset off y (spawned windows report 28px low)', () => {
    // Measured: cursor at client y=280 arrived as y=308 in a win-N window.
    expect(dropPointToClient({ x: 400, y: 308 }, { userAgent: MAC, ratio: 2, insetTop: 28 }))
      .toEqual({ x: 400, y: 280 });
  });

  it('undoes the interface size, which zooms the page (Settings → Appearance)', () => {
    // At 125%, a point 250pt across and 128pt down (28pt title bar) is CSS (200, 80).
    expect(dropPointToClient({ x: 250, y: 128 }, { userAgent: MAC, ratio: 2.5, insetTop: 28, zoom: 1.25 }))
      .toEqual({ x: 200, y: 80 });
  });

  it('leaves Linux positions unscaled', () => {
    expect(dropPointToClient({ x: 300, y: 120 }, { userAgent: LINUX, ratio: 2, insetTop: 0 }))
      .toEqual({ x: 300, y: 120 });
  });

  it('scales Windows physical pixels down to CSS pixels', () => {
    expect(dropPointToClient({ x: 300, y: 120 }, { userAgent: WIN, ratio: 1.5, insetTop: 0 }))
      .toEqual({ x: 200, y: 80 });
  });
});
