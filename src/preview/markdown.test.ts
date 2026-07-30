import { describe, it, expect } from 'vitest';
import { renderMarkdown, resolveRelative } from './markdown';

const opts = {
  baseDir: '/repo/docs',
  toAssetUrl: (p: string) => `asset://localhost${p}`,
};

const render = (src: string) => renderMarkdown(src, opts);

describe('resolveRelative', () => {
  it('resolves a plain relative path against the base directory', () => {
    expect(resolveRelative('/repo/docs', 'img/logo.png')).toBe('/repo/docs/img/logo.png');
  });

  it('handles a leading ./', () => {
    expect(resolveRelative('/repo/docs', './logo.png')).toBe('/repo/docs/logo.png');
  });

  it('walks up with ..', () => {
    expect(resolveRelative('/repo/docs', '../assets/logo.png')).toBe('/repo/assets/logo.png');
    expect(resolveRelative('/repo/a/b', '../../logo.png')).toBe('/repo/logo.png');
  });

  it('treats an absolute reference as absolute', () => {
    expect(resolveRelative('/repo/docs', '/etc/hosts')).toBe('/etc/hosts');
  });

  it('collapses redundant separators', () => {
    expect(resolveRelative('/repo/docs', 'img//logo.png')).toBe('/repo/docs/img/logo.png');
  });

  it('cannot walk above the root', () => {
    expect(resolveRelative('/repo', '../../../../etc/passwd')).toBe('/etc/passwd');
  });
});

describe('renderMarkdown', () => {
  it('renders headings, emphasis and lists', () => {
    const html = render('# Title\n\nSome **bold** and *italic*.\n\n- one\n- two\n');
    expect(html).toContain('<h1>Title</h1>');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('<em>italic</em>');
    expect(html).toContain('<li>one</li>');
  });

  it('renders fenced code blocks', () => {
    const html = render('```js\nconst x = 1;\n```\n');
    expect(html).toContain('<pre>');
    expect(html).toContain('const x = 1;');
  });

  it('renders GFM tables and strikethrough', () => {
    const html = render('| a | b |\n| - | - |\n| 1 | 2 |\n\n~~gone~~\n');
    expect(html).toContain('<table>');
    expect(html).toContain('<th>a</th>');
    expect(html).toContain('<del>gone</del>');
  });

  it('handles empty input', () => {
    expect(render('')).toBe('');
  });

  describe('sanitizing', () => {
    it('strips script tags and their contents', () => {
      const html = render('Hi\n\n<script>alert(1)</script>\n');
      expect(html).not.toContain('<script');
      expect(html).not.toContain('alert(1)');
    });

    it('strips inline event handlers', () => {
      const html = render('<p onclick="steal()">click me</p>\n');
      expect(html).not.toContain('onclick');
      expect(html).toContain('click me');
    });

    it('strips img error handlers, a classic XSS vector', () => {
      const html = render('<img src=x onerror="alert(1)">\n');
      expect(html).not.toContain('onerror');
    });

    it.each(['iframe', 'object', 'embed', 'form', 'input', 'style', 'base', 'meta'])(
      'strips <%s>', tag => {
        const html = render(`<${tag}></${tag}>\n`);
        expect(html).not.toContain(`<${tag}`);
      }
    );

    it('strips svg script payloads', () => {
      const html = render('<svg><script>alert(1)</script></svg>\n');
      expect(html).not.toContain('alert(1)');
    });

    it('drops style attributes so file content cannot restyle the app', () => {
      const html = render('<p style="position:fixed;inset:0">x</p>\n');
      expect(html).not.toContain('style=');
    });
  });

  describe('links', () => {
    it('moves a web link onto data-external and removes href', () => {
      const html = render('[site](https://example.com)\n');
      expect(html).toContain('data-external="https://example.com"');
      expect(html).not.toContain('href=');
    });

    // Any surviving href could navigate the app away on a middle- or ⌘-click.
    it.each([
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,<script>alert(1)</script>',
      './other.md',
      '/absolute/path.md',
      'mailto:a@b.co',
    ])('leaves %s inert, with no href and no data-external', href => {
      const html = render(`[x](${href})\n`);
      expect(html).not.toContain('href=');
      expect(html).not.toContain('data-external');
    });

    it('strips target so nothing can open a new window', () => {
      const html = render('<a href="https://example.com" target="_blank">x</a>\n');
      expect(html).not.toContain('target=');
    });
  });

  describe('images', () => {
    it('rewrites a relative image to an asset URL', () => {
      const html = render('![logo](img/logo.png)\n');
      expect(html).toContain('src="asset://localhost/repo/docs/img/logo.png"');
    });

    it('resolves an image above the markdown file', () => {
      const html = render('![logo](../assets/logo.png)\n');
      expect(html).toContain('src="asset://localhost/repo/assets/logo.png"');
    });

    // Badges and hosted screenshots are ubiquitous in real READMEs.
    it('leaves a remote image untouched', () => {
      const html = render('![badge](https://img.shields.io/badge/x-y-green)\n');
      expect(html).toContain('src="https://img.shields.io/badge/x-y-green"');
    });

    it('drops a data: image', () => {
      const html = render('![x](data:image/png;base64,AAAA)\n');
      expect(html).toContain('<img');
      expect(html).not.toContain('src=');
    });

    it('drops the src when the asset converter is unavailable', () => {
      const html = renderMarkdown('![logo](logo.png)\n', {
        baseDir: '/repo',
        toAssetUrl: () => null,
      });
      expect(html).toContain('<img');
      expect(html).not.toContain('src=');
    });

    it('keeps alt text for accessibility', () => {
      const html = render('![a helpful description](img/x.png)\n');
      expect(html).toContain('alt="a helpful description"');
    });
  });
});
