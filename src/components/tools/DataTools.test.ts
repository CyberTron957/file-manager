import { describe, expect, it } from 'vitest';
import { lineDiff } from './DataTools';

describe('replace preview diff', () => {
  it('isolates the changed part', () => {
    expect(lineDiff('color: red;', 'color: blue;')).toEqual(['color: ', 'red', 'blue', ';']);
    expect(lineDiff('foo bar', 'foo')).toEqual(['foo', ' bar', '', '']);
    expect(lineDiff('same', 'same')).toEqual(['same', '', '', '']);
  });
  it('trims long context', () => {
    const [pre] = lineDiff(`${'x'.repeat(80)}A`, `${'x'.repeat(80)}B`);
    expect(pre.startsWith('…')).toBe(true);
    expect(pre.length).toBe(51);
  });
});
