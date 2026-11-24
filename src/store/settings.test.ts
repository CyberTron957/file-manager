import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, SETTINGS_KEY, loadSettings, persistSettings } from './settings';

describe('density setting', () => {
  beforeEach(() => localStorage.clear());

  it('defaults to compact', () => {
    expect(loadSettings().density).toBe('compact');
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ viewMode: 'icons' }));
    expect(loadSettings().density).toBe('compact');
  });

  it('round-trips comfortable and rejects junk', () => {
    persistSettings({ ...DEFAULT_SETTINGS, density: 'comfortable' });
    expect(loadSettings().density).toBe('comfortable');
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ density: 'roomy' }));
    expect(loadSettings().density).toBe('compact');
  });
});

describe('date column setting', () => {
  beforeEach(() => localStorage.clear());

  it('defaults to Date Modified and round-trips the others', () => {
    expect(loadSettings().dateColumn).toBe('modified');
    persistSettings({ ...DEFAULT_SETTINGS, dateColumn: 'opened' });
    expect(loadSettings().dateColumn).toBe('opened');
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ dateColumn: 'birthday' }));
    expect(loadSettings().dateColumn).toBe('modified');
  });

  it('accepts Date Last Opened as a sort', () => {
    persistSettings({ ...DEFAULT_SETTINGS, defaultSortCol: 'opened' });
    expect(loadSettings().defaultSortCol).toBe('opened');
  });
});
