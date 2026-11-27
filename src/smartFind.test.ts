import { describe, expect, it } from 'vitest';
import { looksLikeDescription, parseQuery } from './smartFind';

// Thursday 26 November 2026, 3 pm local time.
const now = new Date(2026, 10, 26, 15, 0, 0);
const at = (y: number, m: number, d: number, h = 0) => Math.floor(new Date(y, m, d, h).getTime() / 1000);
const parse = (q: string, off?: string[]) => parseQuery(q, { now, here: '/Users/u/Work', off: off ? new Set(off) : undefined });
const labels = (q: string) => parse(q).parts.map(p => p.label);

describe('parseQuery', () => {
  it('reads a course PDF downloaded last month', () => {
    const { filter, parts } = parse('my course pdf i downloaded last month');
    expect(filter.kinds).toEqual(['pdf']);
    expect(filter.downloaded).toBe(true);
    expect(filter.date).toMatchObject({ field: 'downloaded', from: at(2026, 9, 1), to: at(2026, 10, 1) });
    expect(filter.words).toEqual(['course']);
    expect(parts.map(p => p.label)).toEqual(['PDFs', 'Downloaded', 'Last month', 'course']);
    expect(parts.find(p => p.id === 'time')?.detail).toMatch(/Oct 1/);
  });

  it('reads an image from last week', () => {
    const { filter } = parse('image file from last week');
    expect(filter.kinds).toEqual(['image']);
    expect(filter.words).toEqual([]);
    expect(filter.date?.field).toBe('any');
    expect(filter.date!.to - filter.date!.from).toBe(7 * 86400);
    expect(filter.date!.to).toBeLessThanOrEqual(at(2026, 10, 26));
  });

  it('reads screenshots from yesterday', () => {
    const { filter, parts } = parse('screenshots from yesterday');
    expect(filter.screenshot).toBe(true);
    expect(filter.kinds).toEqual(['image']);
    expect(filter.date).toMatchObject({ from: at(2026, 10, 25), to: at(2026, 10, 26) });
    expect(parts.map(p => p.label)).toEqual(['Screenshots', 'Yesterday']);
  });

  it('reads sizes, by kind', () => {
    const big = parse('big videos').filter;
    expect(big.kinds).toEqual(['video']);
    expect(big.sizeMin).toBe(100 * 1024 * 1024);
    expect(big.sort).toBe('largest');
    expect(parse('photos over 10mb').filter.sizeMin).toBe(10 * 1024 * 1024);
    expect(parse('zip under 2 gb').filter.sizeMax).toBe(2 * 1024 ** 3);
  });

  it('knows which date a verb means', () => {
    const { filter, parts } = parse('the presentation i edited on monday');
    expect(filter.kinds).toEqual(['slides']);
    expect(filter.date).toMatchObject({ field: 'modified', from: at(2026, 10, 23), to: at(2026, 10, 24) });
    expect(parts.find(p => p.id === 'time')?.label).toBe('Edited on Monday');
  });

  it('reads "ago" and vague times', () => {
    const three = parse('notes from class 3 days ago').filter;
    expect(three.words).toEqual(['notes', 'class']);
    expect(three.date).toMatchObject({ from: at(2026, 10, 23), to: at(2026, 10, 24) });
    const few = parse('a pdf from a few days ago').filter.date!;
    expect(few.from).toBeLessThan(at(2026, 10, 24));
    expect(few.to).toBeLessThanOrEqual(at(2026, 10, 25, 15));
    expect(parse('photos from the past 2 weeks').filter.date!.from).toBe(at(2026, 10, 12, 15));
  });

  it('reads months, and leaves "may" alone unless it is one', () => {
    expect(parse('slides from march').filter.date).toMatchObject({ from: at(2026, 2, 1), to: at(2026, 3, 1) });
    expect(parse('report in december').filter.date).toMatchObject({ from: at(2025, 11, 1), to: at(2026, 0, 1) });
    expect(parse('photos from may 2025').filter.date).toMatchObject({ from: at(2025, 4, 1) });
    const may = parse('files i may need');
    expect(may.filter.date).toBeUndefined();
    expect(may.ready).toBe(false);
    expect(parse('invoice nov 18').filter.date).toMatchObject({ from: at(2026, 10, 18) });
  });

  it('takes "last" as newest when no time follows', () => {
    const { filter } = parse('the last pdf i downloaded');
    expect(filter.sort).toBe('newest');
    expect(filter.downloaded).toBe(true);
    expect(filter.date).toBeUndefined();
  });

  it('reads places', () => {
    expect(parse('photos in my downloads folder').filter.places).toEqual(['~/Downloads']);
    expect(parse('screenshot on the desktop').filter.places).toEqual(['~/Desktop']);
    expect(parse('pdf in this folder').filter.places).toEqual(['/Users/u/Work']);
    expect(parse('lab report in the physics folder').filter.folderWords).toEqual(['physics']);
    const del = parse('pdf i deleted yesterday').filter;
    expect(del.places).toEqual(['~/.Trash']);
    expect(del.date?.field).toBe('added');
    // "documents" alone is a kind, not the folder.
    expect(parse('documents about rent').filter.places).toEqual([]);
  });

  it('reads sources', () => {
    const yt = parse('song i downloaded from youtube').filter;
    expect(yt.kinds).toEqual(['audio']);
    expect(yt.sources[0].needles).toContain('youtube.com');
    expect(labels('photo from whatsapp')).toEqual(['Images', 'From WhatsApp']);
    // A shop's name alone is what it's about, not where it came from.
    expect(parse('receipt from amazon').filter.words).toEqual(['receipt', 'amazon']);
    expect(parse('pdf from the internet').filter.downloaded).toBe(true);
  });

  it('reads extensions without mistaking words for them', () => {
    expect(parse('psd file').filter.exts).toEqual(['psd']);
    expect(parse('.blend from last week').filter.exts).toEqual(['blend']);
    expect(parse('jpg photos').filter.exts).toEqual(['jpg', 'jpeg']);
    const tax = parse('tax file').filter;
    expect(tax.exts).toEqual([]);
    expect(tax.words).toEqual(['tax']);
  });

  it('drops parts the user turned off', () => {
    const { filter, parts } = parse('course pdf from last week', ['time', 'kind:pdf']);
    expect(filter.date).toBeUndefined();
    expect(filter.kinds).toEqual([]);
    expect(filter.words).toEqual(['course']);
    // The chips stay, to turn back on.
    expect(parts.map(p => p.id)).toEqual(['kind:pdf', 'time', 'word:course']);
  });

  it('is not ready with nothing to go on', () => {
    expect(parse('').ready).toBe(false);
    expect(parse('the files').ready).toBe(false);
    expect(parse('lease').ready).toBe(true);
  });
});

describe('looksLikeDescription', () => {
  it('spots descriptions, not plain name filters', () => {
    expect(looksLikeDescription('pdf from last week')).toBe(true);
    expect(looksLikeDescription('screenshots')).toBe(true);
    expect(looksLikeDescription('invoice')).toBe(false);
    expect(looksLikeDescription('report')).toBe(false);
  });
});
