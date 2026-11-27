import { describe, expect, it } from 'vitest';
import { DEFAULT_PREFS, displayName, sanitizePrefs, stampSync } from './prefs';

describe('prefs', () => {
  it('fills missing or malformed values from the defaults', () => {
    expect(sanitizePrefs(null)).toEqual(DEFAULT_PREFS);
    const p = sanitizePrefs({ accent: 'teal', editorFontSize: 99, editorTabSize: 3, sidebarHidden: ['music', 4], clock24: 'yes' });
    expect(p.accent).toBe('system');
    expect(p.editorFontSize).toBe(22);
    expect(p.editorTabSize).toBe(2);
    expect(p.sidebarHidden).toEqual(['music']);
    expect(p.clock24).toBe(false);
  });

  it('keeps only the interface sizes, spacings and corners Settings offers', () => {
    expect(sanitizePrefs({ uiScale: 1.2, spacing: 'roomy', corners: 'square' }))
      .toMatchObject({ uiScale: 1.2, spacing: 'roomy', corners: 'square' });
    expect(sanitizePrefs({ uiScale: 3, spacing: 'huge', corners: 7 }))
      .toMatchObject({ uiScale: 1, spacing: 'standard', corners: 'standard' });
    expect(sanitizePrefs({ uiScale: '1.1' }).uiScale).toBe(1.1);
  });

  it('leaves out extensions only for files with a name before the dot', () => {
    expect(displayName('Report.pdf', false, false)).toBe('Report');
    expect(displayName('archive.tar.gz', false, false)).toBe('archive.tar');
    expect(displayName('.zshrc', false, false)).toBe('.zshrc');
    expect(displayName('Photos.app', true, false)).toBe('Photos.app');
    expect(displayName('Report.pdf', false, true)).toBe('Report.pdf');
  });
});

describe('stampSync', () => {
  it('drops a late, older change to a field but keeps other fields', () => {
    const here = stampSync<{ a: number; b: number }>();
    const mine = here.stamp({ a: 2 });
    expect(here.fresh({ patch: { a: 1, b: 5 }, at: mine.at - 1, from: 'win-9' })).toEqual({ b: 5 });
    expect(here.fresh({ patch: { a: 3 }, at: mine.at + 1, from: 'win-9' })).toEqual({ a: 3 });
    expect(here.fresh({ patch: { a: 4 }, at: mine.at + 2, from: mine.from })).toBeNull();
  });
});
