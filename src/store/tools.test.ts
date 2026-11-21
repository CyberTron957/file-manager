import { describe, expect, it } from 'vitest';
import { pdfCompressMessage } from './slices/tools';

describe('pdfCompressMessage', () => {
  it('reports the real saving when the file shrank', () => {
    expect(pdfCompressMessage({ path: '/a c.pdf', before: 200 * 1024, after: 50 * 1024, settings: '' }))
      .toBe('Compressed 200.0 KB → 50.0 KB (75% smaller)');
  });

  it('never prints a negative "smaller" when nothing was kept', () => {
    const msg = pdfCompressMessage({ path: '', before: 2048, after: 23 * 1024, settings: '' });
    expect(msg).toMatch(/^Not saved: compressing would make this PDF larger \(2\.0 KB → 23\.0 KB\)/);
    expect(msg).not.toMatch(/%/);
  });

  it('is honest about a kept target-mode result that did not shrink', () => {
    const msg = pdfCompressMessage({ path: '/a c.pdf', before: 2048, after: 4096, settings: '' }, 1);
    expect(msg).toBe("Couldn't shrink this PDF: best result is 4.0 KB (original 2.0 KB), above the 1.0 KB target");
  });

  it('flags a shrunk result that still misses the target', () => {
    expect(pdfCompressMessage({ path: '/x.pdf', before: 4096, after: 3072, settings: '' }, 1))
      .toBe('Compressed 4.0 KB → 3.0 KB (25% smaller) (target not reachable)');
  });
});
