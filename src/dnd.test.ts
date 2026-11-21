import { describe, it, expect } from 'vitest';
import { dropPointToClient } from './dnd';

const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';
const WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/120.0';
const LINUX = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15';

describe('dropPointToClient', () => {
  it('leaves macOS positions alone on Retina (they are already logical points)', () => {
    expect(dropPointToClient({ x: 300, y: 120 }, MAC, 2)).toEqual({ x: 300, y: 120 });
  });

  it('leaves Linux positions alone', () => {
    expect(dropPointToClient({ x: 300, y: 120 }, LINUX, 2)).toEqual({ x: 300, y: 120 });
  });

  it('scales Windows physical pixels down to CSS pixels', () => {
    expect(dropPointToClient({ x: 300, y: 120 }, WIN, 1.5)).toEqual({ x: 200, y: 80 });
  });
});
