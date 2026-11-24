import { describe, expect, it } from 'vitest';
import { clampRect, defaultFormatFor, dragCrop, fitAspect, isLight, rectOf } from './imageCanvas';

describe('crop math', () => {
  const start = { x: 10, y: 10, w: 100, h: 50 };
  it('moves inside the image', () => {
    expect(dragCrop(start, 'move', 1000, -1000, null, 200, 200)).toEqual({ x: 100, y: 0, w: 100, h: 50 });
  });
  it('resizes freely from a corner', () => {
    expect(dragCrop(start, 'se', 20, 10, null, 500, 500)).toEqual({ x: 10, y: 10, w: 120, h: 60 });
  });
  it('keeps the aspect from a corner', () => {
    const r = dragCrop(start, 'se', 40, 0, 1, 500, 500);
    expect(r.w).toBeCloseTo(140);
    expect(r.h).toBeCloseTo(140);
  });
  it('keeps the aspect and stays inside when it hits the edge', () => {
    const r = dragCrop(start, 'se', 1000, 0, 2, 300, 100);
    expect(r.x + r.w).toBeLessThanOrEqual(300.0001);
    expect(r.y + r.h).toBeLessThanOrEqual(100.0001);
    expect(r.w / r.h).toBeCloseTo(2);
  });
  it('draws a new rect in any direction', () => {
    expect(dragCrop({ x: 50, y: 50, w: 0, h: 0 }, 'new', -20, -30, null, 100, 100))
      .toEqual({ x: 30, y: 20, w: 20, h: 30 });
  });
  it('fits an aspect inside the image', () => {
    expect(fitAspect(200, 100, 1)).toEqual({ x: 50, y: 0, w: 100, h: 100 });
  });
});

describe('helpers', () => {
  it('normalizes and clamps rects', () => {
    expect(rectOf({ x: 5, y: 9 }, { x: 1, y: 2 })).toEqual({ x: 1, y: 2, w: 4, h: 7 });
    expect(clampRect({ x: -5, y: 2.4, w: 50, h: 500 }, 20, 20)).toEqual({ x: 0, y: 2, w: 20, h: 18 });
  });
  it('keeps the source format when writable', () => {
    expect(defaultFormatFor('jpg')).toBe('jpeg');
    expect(defaultFormatFor('heif')).toBe('heic');
    expect(defaultFormatFor('gif')).toBe('png');
  });
  it('tells light from dark', () => {
    expect(isLight('#ffffff')).toBe(true);
    expect(isLight('#101010')).toBe(false);
  });
});
