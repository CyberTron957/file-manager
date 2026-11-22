import { describe, it, expect } from 'vitest';
import { previewKind, isMediaKind, needsTextRead } from './kind';

const file = (ext: string) => ({ ext, is_dir: false });

describe('previewKind', () => {
  it.each([
    'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico',
    'avif', 'heic', 'heif', 'tif', 'tiff',
  ])('treats .%s as an image', ext => {
    expect(previewKind(file(ext))).toBe('image');
  });

  it.each(['mp4', 'm4v', 'mov', 'webm'])('treats .%s as video', ext => {
    expect(previewKind(file(ext))).toBe('video');
  });

  it.each(['mp3', 'm4a', 'aac', 'wav', 'aiff', 'flac', 'opus', 'ogg'])(
    'treats .%s as audio', ext => {
      expect(previewKind(file(ext))).toBe('audio');
    }
  );

  it('treats .pdf as a pdf', () => {
    expect(previewKind(file('pdf'))).toBe('pdf');
  });

  it.each(['md', 'markdown', 'mdown', 'mkd', 'mdx'])(
    'treats .%s as markdown', ext => {
      expect(previewKind(file(ext))).toBe('markdown');
    }
  );

  it.each(['ts', 'rs', 'json', 'txt', 'yaml', 'sh'])(
    'falls back to text for .%s', ext => {
      expect(previewKind(file(ext))).toBe('text');
    }
  );

  // The text reader owns the "cannot display this" message, so unknown and
  // undisplayable formats deliberately route there rather than to a media view.
  it.each(['docx', 'pptx', 'xlsx', 'key', 'pages', 'numbers', 'rtf', 'odp'])(
    'sends the document .%s to Quick Look', ext => {
      expect(previewKind(file(ext))).toBe('document');
    }
  );

  it.each(['zip', 'dmg', 'psd', 'qqq', ''])(
    'routes the undisplayable .%s to the text reader', ext => {
      expect(previewKind(file(ext))).toBe('text');
    }
  );

  it('is case-insensitive', () => {
    expect(previewKind(file('PNG'))).toBe('image');
    expect(previewKind(file('MP4'))).toBe('video');
  });

  it('never treats a directory as media', () => {
    // A folder named "photos.png" must not try to render as an image.
    expect(previewKind({ ext: 'png', is_dir: true })).toBe('text');
  });
});

describe('isMediaKind', () => {
  it('covers exactly the URL-rendered kinds', () => {
    expect(isMediaKind('image')).toBe(true);
    expect(isMediaKind('video')).toBe(true);
    expect(isMediaKind('audio')).toBe(true);
    expect(isMediaKind('pdf')).toBe(true);
    expect(isMediaKind('markdown')).toBe(false);
    expect(isMediaKind('document')).toBe(false);
    expect(isMediaKind('text')).toBe(false);
  });
});

describe('needsTextRead', () => {
  it('is true only where content is read as text', () => {
    expect(needsTextRead('text')).toBe(true);
    // Markdown needs the source both to render and to edit.
    expect(needsTextRead('markdown')).toBe(true);
    expect(needsTextRead('image')).toBe(false);
    expect(needsTextRead('video')).toBe(false);
    expect(needsTextRead('audio')).toBe(false);
    expect(needsTextRead('pdf')).toBe(false);
  });
});
