import { describe, expect, it } from 'vitest';
import { lineDiff, replaceOps } from './DataTools';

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

describe('replace preview', () => {
  it('shows two matches on one line as two changes', () => {
    const ops = replaceOps('the fox jumps over the dog', 'fox jumps over dog');
    expect(ops.filter(o => o.kind === 'del').map(o => o.text.trim())).toEqual(['the', 'the']);
    expect(ops.filter(o => o.kind === 'ins')).toEqual([]);
  });
  it('marks a replaced word as removed then added', () => {
    expect(replaceOps('color: red;', 'color: blue;')).toEqual([
      { text: 'color: ', kind: 'same' }, { text: 'red', kind: 'del' }, { text: 'blue', kind: 'ins' }, { text: ';', kind: 'same' },
    ]);
  });
});
