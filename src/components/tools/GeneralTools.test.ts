import { describe, expect, it } from 'vitest';
import { foldDiff, nameDiff, wordMarks } from './GeneralTools';

describe('rename preview', () => {
  it('highlights whole words, not single letters', () => {
    expect(nameDiff('Lecture 5 slides p1.pdf', 'L5-p1.pdf')).toEqual(['', 'L5-', 'p1.pdf']);
    expect(nameDiff('IMG_0001.jpg', 'photo_0001.jpg')).toEqual(['', 'photo', '_0001.jpg']);
    expect(nameDiff('Lecture 5 slides p1.pdf', 'Photo 001.pdf')).toEqual(['', 'Photo 001', '.pdf']);
  });
  it('marks added text at the end of the name', () => {
    expect(nameDiff('photo.jpg', 'photo 1.jpg')).toEqual(['photo', ' 1', '.jpg']);
  });
  it('leaves nothing highlighted when text was only removed', () => {
    const [pre, mid, post] = nameDiff('report copy.pdf', 'report.pdf');
    expect(pre + mid + post).toBe('report.pdf');
    expect(mid).toBe('');
  });
});

describe('document diff folding', () => {
  const same = (n: number) => Array.from({ length: n }, (_, i) => ({ tag: 'same' as const, text: `s${i}` }));
  const lines = [...same(10), { tag: 'added' as const, text: 'new' }, ...same(10)];

  it('folds long unchanged runs around a change', () => {
    const chunks = foldDiff(lines, false);
    expect(chunks.map(c => c.kind)).toEqual(['gap', 'lines', 'gap']);
    expect(chunks[0]).toMatchObject({ kind: 'gap', count: 8, start: 0 });
  });
  it('opens one gap without opening the others', () => {
    const chunks = foldDiff(lines, false, new Set([0]));
    expect(chunks.map(c => c.kind)).toEqual(['lines', 'gap']);
    expect(foldDiff(lines, true)).toHaveLength(1);
  });
});

describe('changed-word marks', () => {
  const marked = (segs: { text: string; changed: boolean }[]) => segs.filter(s => s.changed).map(s => s.text);
  it('marks only the words that changed', () => {
    const m = wordMarks('The meeting is on Monday at noon.', 'The meeting is on Tuesday at 3 pm.');
    expect(m).not.toBeNull();
    expect(marked(m![0])).toEqual(['Monday', 'noon']);
    expect(marked(m![1])).toEqual(['Tuesday', '3 pm']);
  });
  it('gives up on lines that have little in common', () => {
    expect(wordMarks('Completely different words here', 'Nothing alike at all, really')).toBeNull();
  });
});
