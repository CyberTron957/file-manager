import { describe, it, expect } from 'vitest';
import {
  formatSize, formatDate, joinPath, pathParts, sortEntries, getFileType, uniqueName,
  isArchiveName, archiveSplit, groupEntries, gitBadge, iconCellGeometry, friendlyOpenError, middleEllipsis, iconLabelBudget,
  dateFieldFor, entryDate,
} from './utils';
import type { FileEntry } from './types';

/** Minimal FileEntry factory — only the fields under test need to vary. */
function entry(over: Partial<FileEntry> = {}): FileEntry {
  return {
    name: 'file.txt',
    path: '/tmp/file.txt',
    is_dir: false,
    size: 0,
    modified: 0,
    ext: 'txt',
    is_hidden: false,
    is_symlink: false,
    ...over,
  };
}

describe('formatSize', () => {
  it('renders a dash for directories regardless of byte count', () => {
    expect(formatSize(0, true)).toBe('—');
    expect(formatSize(999999, true)).toBe('—');
  });

  it('formats bytes below 1 KiB without a decimal', () => {
    expect(formatSize(0, false)).toBe('0 B');
    expect(formatSize(1, false)).toBe('1 B');
    expect(formatSize(1023, false)).toBe('1023 B');
  });

  it('switches unit exactly at each 1024 boundary', () => {
    expect(formatSize(1024, false)).toBe('1.0 KB');
    expect(formatSize(1048575, false)).toBe('1024.0 KB');
    expect(formatSize(1048576, false)).toBe('1.0 MB');
    expect(formatSize(1073741823, false)).toBe('1024.0 MB');
    expect(formatSize(1073741824, false)).toBe('1.00 GB');
  });

  it('keeps two decimals in the gigabyte range', () => {
    expect(formatSize(1610612736, false)).toBe('1.50 GB');
  });
});

describe('formatDate', () => {
  it('renders a dash for a zero timestamp', () => {
    // The Rust layer uses 0 as "unknown mtime", so this must not become 1970.
    expect(formatDate(0)).toBe('—');
  });

  it('prefixes today with "Today,"', () => {
    const now = Math.floor(Date.now() / 1000);
    expect(formatDate(now)).toMatch(/^Today, /);
  });

  it('omits the year for dates in the current year', () => {
    const d = new Date();
    // Mid-year date in the current year, avoiding today so it isn't "Today".
    const sameYear = new Date(d.getFullYear(), 5, 15, 12, 0, 0);
    const out = formatDate(Math.floor(sameYear.getTime() / 1000));
    expect(out).not.toMatch(/\b\d{4}\b/);
    expect(out).toMatch(/Jun 15/);
  });

  it('includes the year for dates outside the current year', () => {
    const old = new Date(2019, 0, 2, 9, 30, 0);
    const out = formatDate(Math.floor(old.getTime() / 1000));
    expect(out).toMatch(/2019/);
  });
});

describe('joinPath', () => {
  it('does not double the separator at filesystem root', () => {
    expect(joinPath('/', 'Users')).toBe('/Users');
  });

  it('joins a normal directory to a name', () => {
    expect(joinPath('/Users/me', 'file.txt')).toBe('/Users/me/file.txt');
  });

  it('tolerates a trailing slash on the base', () => {
    expect(joinPath('/Users/me/', 'file.txt')).toBe('/Users/me/file.txt');
  });
});

describe('pathParts', () => {
  it('returns an empty array for root', () => {
    expect(pathParts('/')).toEqual([]);
  });

  it('splits a path and drops empty segments', () => {
    expect(pathParts('/Users/me/Documents')).toEqual(['Users', 'me', 'Documents']);
    expect(pathParts('//Users//me//')).toEqual(['Users', 'me']);
  });
});

describe('getFileType', () => {
  it('classifies directories as folder before consulting the extension', () => {
    expect(getFileType(entry({ is_dir: true, ext: 'zip' }))).toBe('folder');
  });

  it('maps known extensions to their class', () => {
    expect(getFileType(entry({ ext: 'ts' }))).toBe('code');
    expect(getFileType(entry({ ext: 'png' }))).toBe('image');
    expect(getFileType(entry({ ext: 'mp3' }))).toBe('audio');
    expect(getFileType(entry({ ext: 'pdf' }))).toBe('pdf');
    expect(getFileType(entry({ ext: 'yaml' }))).toBe('config');
  });

  it('falls back to file for unknown extensions', () => {
    expect(getFileType(entry({ ext: 'xyzzy' }))).toBe('file');
    expect(getFileType(entry({ ext: '' }))).toBe('file');
  });
});

describe('sortEntries', () => {
  const dirA = entry({ name: 'alpha', is_dir: true, ext: '', size: 0, modified: 300 });
  const dirZ = entry({ name: 'zeta', is_dir: true, ext: '', size: 0, modified: 100 });
  const fileB = entry({ name: 'beta.txt', size: 500, modified: 200 });
  const fileY = entry({ name: 'yankee.txt', size: 100, modified: 400 });

  it('does not mutate the input array', () => {
    const input = [fileY, dirA];
    const copy = [...input];
    sortEntries(input, 'name', 'asc', true);
    expect(input).toEqual(copy);
  });

  it('keeps folders on top when foldersFirst is set, in both directions', () => {
    const asc = sortEntries([fileB, dirZ, fileY, dirA], 'name', 'asc', true);
    expect(asc.map(e => e.name)).toEqual(['alpha', 'zeta', 'beta.txt', 'yankee.txt']);

    // Folders must stay on top even when the sort direction flips.
    const desc = sortEntries([fileB, dirZ, fileY, dirA], 'name', 'desc', true);
    expect(desc.slice(0, 2).every(e => e.is_dir)).toBe(true);
    expect(desc.map(e => e.name)).toEqual(['zeta', 'alpha', 'yankee.txt', 'beta.txt']);
  });

  it('interleaves folders and files when foldersFirst is off', () => {
    const out = sortEntries([fileB, dirZ, fileY, dirA], 'name', 'asc', false);
    expect(out.map(e => e.name)).toEqual(['alpha', 'beta.txt', 'yankee.txt', 'zeta']);
  });

  it('sorts numeric filenames naturally, not lexicographically', () => {
    const files = [
      entry({ name: 'file10.txt' }),
      entry({ name: 'file9.txt' }),
      entry({ name: 'file1.txt' }),
    ];
    const out = sortEntries(files, 'name', 'asc', true);
    // Lexicographic order would wrongly place file10 before file9.
    expect(out.map(e => e.name)).toEqual(['file1.txt', 'file9.txt', 'file10.txt']);
  });

  it('sorts by size and by modified time', () => {
    const bySize = sortEntries([fileB, fileY], 'size', 'asc', true);
    expect(bySize.map(e => e.name)).toEqual(['yankee.txt', 'beta.txt']);

    const byModified = sortEntries([fileY, fileB], 'modified', 'asc', true);
    expect(byModified.map(e => e.name)).toEqual(['beta.txt', 'yankee.txt']);
  });

  it('groups by kind and falls back to name within a kind', () => {
    const files = [
      entry({ name: 'b.png', ext: 'png' }),
      entry({ name: 'a.ts', ext: 'ts' }),
      entry({ name: 'a.png', ext: 'png' }),
    ];
    const out = sortEntries(files, 'kind', 'asc', true);
    // 'code' sorts before 'image'; within image, name breaks the tie.
    expect(out.map(e => e.name)).toEqual(['a.ts', 'a.png', 'b.png']);
  });

  it('breaks ties by name so equal keys produce a stable order', () => {
    const same = [
      entry({ name: 'ccc.txt', size: 10 }),
      entry({ name: 'aaa.txt', size: 10 }),
      entry({ name: 'bbb.txt', size: 10 }),
    ];
    const out = sortEntries(same, 'size', 'asc', true);
    expect(out.map(e => e.name)).toEqual(['aaa.txt', 'bbb.txt', 'ccc.txt']);
  });

  it('is case-insensitive when ordering names', () => {
    const files = [entry({ name: 'Zebra' }), entry({ name: 'apple' })];
    const out = sortEntries(files, 'name', 'asc', true);
    expect(out.map(e => e.name)).toEqual(['apple', 'Zebra']);
  });
});


describe('uniqueName', () => {
  const taken = (...names: string[]) => names.map(name => entry({ name }));

  it('returns the name unchanged when it is free', () => {
    expect(uniqueName('New Folder', [])).toBe('New Folder');
    expect(uniqueName('New Folder', taken('Other'))).toBe('New Folder');
  });

  it('starts numbering at 2 on the first collision', () => {
    expect(uniqueName('New Folder', taken('New Folder'))).toBe('New Folder 2');
  });

  it('skips past every existing numbered variant', () => {
    expect(uniqueName('New Folder', taken('New Folder', 'New Folder 2', 'New Folder 3')))
      .toBe('New Folder 4');
  });

  it('fills the first gap in the sequence', () => {
    expect(uniqueName('New Folder', taken('New Folder', 'New Folder 3'))).toBe('New Folder 2');
  });

  it('inserts the number before the extension', () => {
    expect(uniqueName('New File.txt', taken('New File.txt'))).toBe('New File 2.txt');
  });

  it('treats only the final segment as the extension', () => {
    expect(uniqueName('bundle.tar.gz', taken('bundle.tar.gz'))).toBe('bundle.tar 2.gz');
  });

  it('treats a leading dot as part of the name, not an extension', () => {
    // ".env 2" is right; "  2.env" would be wrong.
    expect(uniqueName('.env', taken('.env'))).toBe('.env 2');
  });

  it('handles names with no extension', () => {
    expect(uniqueName('Makefile', taken('Makefile'))).toBe('Makefile 2');
  });
});

describe('isArchiveName / archiveSplit', () => {
  it('recognises browsable archive extensions', () => {
    expect(isArchiveName('a.zip')).toBe(true);
    expect(isArchiveName('b.tar')).toBe(true);
    expect(isArchiveName('c.tar.gz')).toBe(true);
    expect(isArchiveName('d.tgz')).toBe(true);
    expect(isArchiveName('e.txt')).toBe(false);
    expect(isArchiveName('f.zipx')).toBe(false);
  });

  it('splits a virtual archive path into archive + member', () => {
    expect(archiveSplit('/x/a.zip/dir/f.txt')).toEqual({
      archive: '/x/a.zip', inner: 'dir/f.txt',
    });
    expect(archiveSplit('/x/a.zip')).toEqual({ archive: '/x/a.zip', inner: '' });
    expect(archiveSplit('/x/plain/f.txt')).toBeNull();
  });
});

describe('date sorts', () => {
  const mk = (name: string, over: Partial<FileEntry>): FileEntry => ({
    name, path: `/d/${name}`, is_dir: false, size: 1, modified: 100,
    ext: 'txt', is_hidden: false, is_symlink: false, ...over,
  });

  it('sorts by created and added, falling back when a date is missing', () => {
    const a = mk('a', { created: 300, added: 50 });
    const b = mk('b', { created: 200, added: 0 });   // no added → created (200)
    const c = mk('c', { modified: 250 });            // neither → modified (250)
    expect(sortEntries([a, b, c], 'created', 'asc').map(e => e.name)).toEqual(['b', 'c', 'a']);
    expect(sortEntries([a, b, c], 'added', 'asc').map(e => e.name)).toEqual(['a', 'b', 'c']);
  });

  it('groups by the date the folder is sorted by', () => {
    const now = new Date(2026, 10, 23, 12).getTime();
    const today = now / 1000;
    const e = mk('x', { modified: today - 40 * 86400, added: today });
    expect(groupEntries([e], 'date', now, 'modified')[0].label).not.toBe('Today');
    expect(groupEntries([e], 'date', now, 'added')[0].label).toBe('Today');
  });
});

describe('groupEntries', () => {
  const mk = (name: string, over: Partial<FileEntry> = {}): FileEntry => ({
    name, path: `/d/${name}`, is_dir: false, size: 10, modified: 0,
    ext: name.split('.').pop() ?? '', is_hidden: false, is_symlink: false,
    ...over,
  });

  it('returns a single unlabeled group when grouping is off', () => {
    const out = groupEntries([mk('a'), mk('b')], 'none');
    expect(out).toHaveLength(1);
    expect(out[0].label).toBe('');
    expect(out[0].entries).toHaveLength(2);
  });

  it('groups by kind with folders first', () => {
    const out = groupEntries([
      mk('z.txt'), mk('pics', { is_dir: true }), mk('p.png'),
    ], 'kind');
    expect(out[0].label).toBe('Folders');
    expect(out.map(g => g.label)).toContain('Images');
  });

  it('groups by first letter for name grouping', () => {
    const out = groupEntries([mk('apple'), mk('apricot'), mk('banana')], 'name');
    expect(out.map(g => g.label)).toEqual(['A', 'B']);
    expect(out[0].entries.map(e => e.name)).toEqual(['apple', 'apricot']);
  });

  it('groups folders separately under size grouping', () => {
    const out = groupEntries([
      mk('big.bin', { size: 2 * 1024 * 1024 * 1024 }),
      mk('dir', { is_dir: true }),
    ], 'size');
    expect(out[0].label).toBe('Folders');
    expect(out[1].label).toBe('Over 1 GB');
  });

  it('buckets dates by calendar day, not by the last 24 hours', () => {
    // 09:00 local; a file from 23:00 the night before is "Yesterday" even
    // though it is only ten hours old.
    const now = new Date(2026, 10, 23, 9, 0).getTime();
    const at = (y: number, m: number, d: number, h: number) => new Date(y, m, d, h).getTime() / 1000;
    const out = groupEntries([
      mk('early', { modified: at(2026, 10, 23, 0) }),
      mk('lastNight', { modified: at(2026, 10, 22, 23) }),
      mk('sixDays', { modified: at(2026, 10, 17, 12) }),
      mk('old', { modified: at(2026, 8, 1, 12) }),
    ], 'date', now);
    const label = (n: string) => out.find(g => g.entries.some(e => e.name === n))!.label;
    expect(label('early')).toBe('Today');
    expect(label('lastNight')).toBe('Yesterday');
    expect(label('sixDays')).toBe('Last 7 Days');
    expect(label('old')).toBe('September 2026');
    expect(out.map(g => g.label)).toEqual(['Today', 'Yesterday', 'Last 7 Days', 'September 2026']);
  });

  it('keeps the incoming order inside each bucket', () => {
    const out = groupEntries([mk('b.txt'), mk('a.txt'), mk('c.png')], 'kind');
    const docs = out.find(g => g.label === 'Documents')!;
    expect(docs.entries.map(e => e.name)).toEqual(['b.txt', 'a.txt']);
  });
});

describe('gitBadge', () => {
  it('prefers the worktree letter over the index letter', () => {
    expect(gitBadge(' M')).toMatchObject({ ch: 'M', cls: 'git-mod' });
    expect(gitBadge('M ')).toMatchObject({ ch: 'M', cls: 'git-mod' });
    expect(gitBadge('MM')).toMatchObject({ ch: 'M', cls: 'git-mod' });
  });

  it('maps added, deleted, renamed and untracked states', () => {
    expect(gitBadge('A ')).toMatchObject({ ch: 'A', cls: 'git-add' });
    expect(gitBadge('D ')).toMatchObject({ ch: 'D', cls: 'git-del' });
    expect(gitBadge('R ')).toMatchObject({ ch: 'R', cls: 'git-ren' });
    expect(gitBadge('??')).toMatchObject({ ch: '?', cls: 'git-untracked' });
  });

  it('collapses every unmerged combination to a conflict mark', () => {
    for (const xy of ['UU', 'AA', 'DU', 'UD', 'AU', 'UA', 'DD']) {
      expect(gitBadge(xy)).toMatchObject({ ch: 'U', cls: 'git-conflict' });
    }
  });

  it('returns null for clean or absent codes', () => {
    expect(gitBadge(undefined)).toBeNull();
    expect(gitBadge('  ')).toBeNull();
    expect(gitBadge('')).toBeNull();
  });
});

describe('iconCellGeometry', () => {
  it('maps icon size to cell dimensions, reproducing the old 32px cell', () => {
    expect(iconCellGeometry(32)).toEqual({ minW: 90, h: 92 });
    expect(iconCellGeometry(64)).toEqual({ minW: 100, h: 124 });
    expect(iconCellGeometry(256)).toEqual({ minW: 292, h: 316 });
  });
});

describe('friendlyOpenError', () => {
  it('names the folder and explains permission errors', () => {
    expect(friendlyOpenError('/a/Locked folder', 'Permission denied (os error 13)'))
      .toBe("Can't open “Locked folder”: you don't have permission to view it.");
  });
  it('distinguishes a dangling link from a missing folder', () => {
    expect(friendlyOpenError('/a/broken-link', 'Path does not exist: /a/broken-link', true))
      .toBe("Can't open “broken-link”: the item it links to no longer exists.");
    expect(friendlyOpenError('/a/old', 'Path does not exist: /a/old'))
      .toMatch(/^Can't open “old”: it no longer exists/);
  });
  it('handles non-folders and falls back to the raw message', () => {
    expect(friendlyOpenError('/a/n.txt', 'Path is not a directory: /a/n.txt'))
      .toBe("Can't open “n.txt”: it isn't a folder.");
    expect(friendlyOpenError('/a/x', 'disk on fire')).toBe("Can't open “x”: disk on fire");
  });
});

describe('middleEllipsis', () => {
  it('leaves names that fit alone', () => {
    expect(middleEllipsis('notes.txt', 20)).toBe('notes.txt');
  });
  it('keeps the start and the extension', () => {
    const out = middleEllipsis('Quarterly report FINAL (v3) - reviewed by legal.docx', 22);
    expect(out.length).toBe(22);
    expect(out.startsWith('Quarterly')).toBe(true);
    expect(out.endsWith('.docx')).toBe(true);
    expect(out).toContain('…');
  });
  it('treats a long suffix as part of the name, not an extension', () => {
    const out = middleEllipsis('archive.thisisnotanextension', 12);
    expect(out.length).toBe(12);
    expect(out).toContain('…');
  });
  it('budgets more characters for wider cells', () => {
    expect(iconLabelBudget(160)).toBeGreaterThan(iconLabelBudget(90));
  });
});

describe('date column field', () => {
  it('follows a date sort, else the chosen field', () => {
    expect(dateFieldFor('created', 'opened')).toBe('created');
    expect(dateFieldFor('opened')).toBe('opened');
    expect(dateFieldFor('name', 'opened')).toBe('opened');
    expect(dateFieldFor('size')).toBe('modified');
  });

  it('leaves never-opened files at 0 and sorts them oldest', () => {
    const a = entry({ name: 'a', modified: 50 });
    const b = entry({ name: 'b', modified: 10, opened: 300 });
    const c = entry({ name: 'c', modified: 20, opened: 100 });
    expect(entryDate(a, 'opened')).toBe(0);
    expect(sortEntries([a, b, c], 'opened', 'desc').map(e => e.name)).toEqual(['b', 'c', 'a']);
    expect(sortEntries([a, b, c], 'opened', 'asc').map(e => e.name)).toEqual(['a', 'c', 'b']);
  });
});

describe('formatting follows Settings', () => {
  it('counts 1 KB as 1,000 bytes when asked (as Finder does)', () => {
    expect(formatSize(1000, false, 'decimal')).toBe('1.0 KB');
    expect(formatSize(1_500_000, false, 'decimal')).toBe('1.5 MB');
    expect(formatSize(1000, false, 'binary')).toBe('1000 B');
    expect(formatSize(2 * 1024 ** 4, false, 'binary')).toBe('2.00 TB');
  });

  const at = (d: Date) => Math.floor(d.getTime() / 1000);
  const base = { relativeDates: true, dateFormat: 'short', clock24: false } as const;

  it('says Yesterday, or the date when relative dates are off', () => {
    const y = new Date();
    y.setDate(y.getDate() - 1);
    expect(formatDate(at(y), base)).toMatch(/^Yesterday, /);
    expect(formatDate(at(new Date()), { ...base, relativeDates: false })).not.toMatch(/Today/);
  });

  it('writes ISO dates and a 24-hour clock', () => {
    const d = new Date(2019, 0, 2, 15, 5, 0);
    expect(formatDate(at(d), { ...base, dateFormat: 'iso', clock24: true })).toBe('2019-01-02 15:05');
    const midnight = new Date(2019, 0, 2, 0, 30, 0);
    expect(formatDate(at(midnight), { ...base, dateFormat: 'iso', clock24: true })).toBe('2019-01-02 00:30');
  });
});
