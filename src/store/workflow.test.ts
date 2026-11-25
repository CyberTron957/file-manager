import { describe, expect, it } from 'vitest';
import { wfOrder, wfPassThrough, wfStepName, wfZipName } from './workflow';

describe('workflow pipeline', () => {
  it('keeps ZIP last whatever order it was ticked in', () => {
    expect(wfOrder(['zip', 'toJpg', 'stripMeta'])).toEqual(['toJpg', 'stripMeta', 'zip']);
    expect(wfOrder(['toJpg'])).toEqual(['toJpg']);
  });
  it('skips a conversion the file is already in', () => {
    expect(wfPassThrough('toJpg', '/a/photo.JPEG')).toBe(true);
    expect(wfPassThrough('toJpg', '/a/photo.png')).toBe(false);
    expect(wfStepName('toJpg', '/a/photo.jpg')).toBe('photo.jpg');
  });
  it('names each step like the backend does', () => {
    expect(wfStepName('toJpg', '/a/photo.png')).toBe('photo.jpg');
    expect(wfStepName('stripMeta', '/a/photo.jpg')).toBe('photo clean.jpg');
    expect(wfStepName('pdfCompress', '/a/scan searchable.pdf')).toBe('scan searchable compressed.pdf');
    expect(wfZipName(['/a/photo clean.jpg'])).toBe('photo clean.zip');
    expect(wfZipName(['/a/x.jpg', '/a/y.jpg'])).toBe('Archive.zip');
  });
});
