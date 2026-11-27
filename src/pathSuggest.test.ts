import { describe, expect, it } from 'vitest';
import { expandHome, matchRank, splitTyped, suggestChildren, suggestPlaces } from './pathSuggest';

const HOME = '/Users/me';

describe('path suggestions', () => {
  it('expands ~ only at the start', () => {
    expect(expandHome('~', HOME)).toBe(HOME);
    expect(expandHome('~/Movies', HOME)).toBe('/Users/me/Movies');
    expect(expandHome('/tmp/~x', HOME)).toBe('/tmp/~x');
  });

  it('splits typed paths into the folder to list and the partial name', () => {
    expect(splitTyped('/', HOME)).toEqual({ dir: '/', partial: '', shownDir: '' });
    expect(splitTyped('/Us', HOME)).toEqual({ dir: '/', partial: 'Us', shownDir: '' });
    expect(splitTyped('/Users/me/Do', HOME)).toEqual({ dir: '/Users/me', partial: 'Do', shownDir: '/Users/me' });
    expect(splitTyped('/Users/me/', HOME)).toEqual({ dir: '/Users/me', partial: '', shownDir: '/Users/me' });
    expect(splitTyped('~', HOME)).toEqual({ dir: HOME, partial: '', shownDir: '~' });
    expect(splitTyped('~/Mov', HOME)).toEqual({ dir: HOME, partial: 'Mov', shownDir: '~' });
    expect(splitTyped('~/Movies/fi', HOME)).toEqual({ dir: '/Users/me/Movies', partial: 'fi', shownDir: '~/Movies' });
    expect(splitTyped('downloads', HOME)).toBeNull();
  });

  it('ranks prefix matches before word and substring matches', () => {
    expect(matchRank('Downloads', 'down')).toEqual({ rank: 0, at: 0 });
    expect(matchRank('ai-video-gen', 'video')).toEqual({ rank: 1, at: 3 });
    expect(matchRank('myenv', 'env')).toEqual({ rank: 2, at: 2 });
    expect(matchRank('Music', 'zz')).toBeNull();
  });

  it('suggests matching subfolders, keeping ~ in what the field shows', () => {
    const s = suggestChildren(['Movies', 'Music', 'Documents', '.config', 'my-movies'], splitTyped('~/mo', HOME)!);
    expect(s.map(x => x.display)).toEqual(['~/Movies', '~/my-movies']);
    expect(s[0]).toMatchObject({ path: '/Users/me/Movies', name: 'Movies', match: [0, 2] });
  });

  it('hides dotfolders unless the partial starts with a dot', () => {
    const folders = ['.config', '.cache', 'code'];
    expect(suggestChildren(folders, splitTyped('/Users/me/c', HOME)!).map(x => x.name)).toEqual(['code']);
    expect(suggestChildren(folders, splitTyped('/Users/me/.c', HOME)!).map(x => x.name)).toEqual(['.cache', '.config']);
  });

  it('offers files after folders, once a name is typed', () => {
    const split = splitTyped('~/Downloads/re', HOME)!;
    const s = suggestChildren(['Reports', 'old'], split, ['report.pdf', 'Resume.docx', 'notes.txt', '.recent']);
    expect(s.map(x => [x.name, !!x.file])).toEqual([['Reports', false], ['report.pdf', true], ['Resume.docx', true]]);
    expect(s[1]).toMatchObject({ path: '/Users/me/Downloads/report.pdf', display: '~/Downloads/report.pdf' });
    // A folder alone lists where to go next, not every file in it.
    expect(suggestChildren(['a'], splitTyped('~/Downloads/', HOME)!, ['x.pdf']).map(x => x.name)).toEqual(['a']);
    // A file typed in full is still offered, to open.
    expect(suggestChildren([], splitTyped('~/Downloads/notes.txt', HOME)!, ['notes.txt'])[0].file).toBe(true);
  });

  it('lists children at the root without a double slash', () => {
    expect(suggestChildren(['Users', 'tmp'], splitTyped('/', HOME)!).map(x => x.path)).toEqual(['/tmp', '/Users']);
  });

  it('matches bare words against places, home shown as ~', () => {
    const places = [HOME, '/Users/me/Downloads', '/Users/me/Movies/ai-video-gen', '/Volumes/Backup', '/Users/me/Downloads'];
    const s = suggestPlaces('down', places, HOME);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ path: '/Users/me/Downloads', display: '~/Downloads', hint: '~' });
    expect(suggestPlaces('video', places, HOME)[0].display).toBe('~/Movies/ai-video-gen');
    expect(suggestPlaces('', places, HOME)).toEqual([]);
  });
});
