import { describe, expect, it } from 'vitest';
import { cutsEvery, formatPages, groupsFromCuts, groupsSpec, pagesLabel, parsePages } from './pages';

describe('page selection text', () => {
  it('formats runs as ranges', () => {
    expect(formatPages([0, 1, 2, 4, 7, 8])).toBe('1-3, 5, 8-9');
    expect(formatPages([3])).toBe('4');
    expect(formatPages([])).toBe('');
    expect(formatPages([2, 0, 1, 1])).toBe('1-3');
  });

  it('parses what people type', () => {
    expect(parsePages('1-3, 5', 10)).toEqual([0, 1, 2, 4]);
    expect(parsePages('1–3;5', 10)).toEqual([0, 1, 2, 4]);
    expect(parsePages('8-', 10)).toEqual([7, 8, 9]);
    expect(parsePages('-2', 10)).toEqual([0, 1]);
    expect(parsePages('last', 10)).toEqual([9]);
    expect(parsePages('odd', 5)).toEqual([0, 2, 4]);
    expect(parsePages('even', 5)).toEqual([1, 3]);
    expect(parsePages('all', 3)).toEqual([0, 1, 2]);
    expect(parsePages(' ', 3)).toEqual([]);
  });

  it('explains bad input', () => {
    expect(() => parsePages('12', 10)).toThrow(/no page 12/);
    expect(() => parsePages('5-2', 10)).toThrow(/backwards/);
    expect(() => parsePages('abc', 10)).toThrow(/isn't a page/);
  });

  it('round-trips', () => {
    const idx = [0, 2, 3, 4, 9];
    expect(parsePages(formatPages(idx), 10)).toEqual(idx);
  });
});

describe('split groups', () => {
  it('cuts into contiguous files', () => {
    expect(groupsFromCuts(5, [1, 3])).toEqual([[0, 1], [2, 3], [4]]);
    expect(groupsFromCuts(3, [])).toEqual([[0, 1, 2]]);
    expect(groupsFromCuts(3, [2])).toEqual([[0, 1, 2]]); // a cut after the last page is ignored
  });

  it('every n pages', () => {
    expect([...cutsEvery(7, 3)]).toEqual([2, 5]);
    expect([...cutsEvery(6, 3)]).toEqual([2]);
    expect([...cutsEvery(3, 1)]).toEqual([0, 1]);
  });

  it('spec and labels', () => {
    expect(groupsSpec([[0, 1], [2], [3, 4, 5]])).toBe('1-2, 3, 4-6');
    expect(pagesLabel([0, 1, 2])).toBe('pages 1–3');
    expect(pagesLabel([4])).toBe('page 5');
  });
});
