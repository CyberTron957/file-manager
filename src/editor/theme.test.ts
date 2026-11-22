import { afterEach, describe, expect, it, vi } from 'vitest';
import { darkTheme, lightTheme, systemTheme } from './theme';

describe('systemTheme', () => {
  const original = window.matchMedia;
  afterEach(() => { window.matchMedia = original; });

  const fake = (light: boolean) =>
    vi.fn((q: string) => ({ matches: light && q.includes('light') }) as MediaQueryList);

  it('follows a light OS appearance', () => {
    window.matchMedia = fake(true);
    expect(systemTheme()).toBe(lightTheme);
  });

  it('stays dark otherwise', () => {
    window.matchMedia = fake(false);
    expect(systemTheme()).toBe(darkTheme);
  });
});
