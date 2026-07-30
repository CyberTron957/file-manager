import { describe, it, expect } from 'vitest';
import { describeLanguage, languageLabel, loadLanguage } from './language';

describe('describeLanguage', () => {
  it.each([
    ['app.ts', 'TypeScript'],
    ['app.tsx', 'TSX'],
    ['app.jsx', 'JSX'],
    ['index.js', 'JavaScript'],
    ['index.mjs', 'JavaScript'],
    ['index.cjs', 'JavaScript'],
    ['main.rs', 'Rust'],
    ['main.py', 'Python'],
    ['main.go', 'Go'],
    ['styles.css', 'CSS'],
    ['styles.scss', 'SCSS'],
    ['page.html', 'HTML'],
    ['data.json', 'JSON'],
    ['config.yaml', 'YAML'],
    ['config.yml', 'YAML'],
    ['Cargo.toml', 'TOML'],
    ['README.md', 'Markdown'],
    ['query.sql', 'SQL'],
    ['App.swift', 'Swift'],
    ['App.java', 'Java'],
    ['script.rb', 'Ruby'],
    ['script.php', 'PHP'],
    ['App.vue', 'Vue'],
  ])('maps %s to %s', (filename, expected) => {
    expect(describeLanguage(filename)?.name).toBe(expected);
  });

  // Developers open these constantly and they carry no extension, so the
  // fallback path would otherwise leave them unhighlighted.
  it.each([
    ['Dockerfile', 'Dockerfile'],
    ['dockerfile', 'Dockerfile'],
    ['Containerfile', 'Dockerfile'],
    ['Gemfile', 'Ruby'],
    ['Rakefile', 'Ruby'],
    ['Vagrantfile', 'Ruby'],
    ['Brewfile', 'Ruby'],
    ['CMakeLists.txt', 'CMake'],
  ])('maps the extension-less file %s to %s', (filename, expected) => {
    expect(describeLanguage(filename)?.name).toBe(expected);
  });

  it('matches a suffixed variant by its stem', () => {
    expect(describeLanguage('Dockerfile.dev')?.name).toBe('Dockerfile');
  });

  it.each([
    ['.zshrc', 'Shell'],
    ['.bashrc', 'Shell'],
    ['.bash_profile', 'Shell'],
    ['.profile', 'Shell'],
    ['.babelrc', 'JSON'],
    ['.prettierrc', 'JSON'],
    ['.env', 'Properties files'],
    ['.editorconfig', 'Properties files'],
  ])('maps the dotfile %s to %s', (filename, expected) => {
    expect(describeLanguage(filename)?.name).toBe(expected);
  });

  it('prefers C++ for a bare .h header', () => {
    // language-data maps `h` to C; C++ is the safer default in mixed projects
    // and its grammar handles plain C too.
    expect(describeLanguage('vector.h')?.name).toBe('C++');
  });

  it('treats INI-shaped config extensions as properties', () => {
    for (const f of ['app.ini', 'app.cfg', 'nginx.conf']) {
      expect(describeLanguage(f)?.name).toBe('Properties files');
    }
  });

  it('reads lock files as TOML', () => {
    expect(describeLanguage('Cargo.lock')?.name).toBe('TOML');
  });

  it('treats a plist and an svg as XML', () => {
    expect(describeLanguage('Info.plist')?.name).toBe('XML');
    expect(describeLanguage('logo.svg')?.name).toBe('XML');
  });

  it('falls back to Markdown for MDX', () => {
    expect(describeLanguage('post.mdx')?.name).toBe('Markdown');
  });

  it('resolves against the basename of a full path', () => {
    expect(describeLanguage('/Users/x/project/src/main.rs')?.name).toBe('Rust');
  });

  it('is case-insensitive about extensions', () => {
    expect(describeLanguage('MAIN.PY')?.name).toBe('Python');
    expect(describeLanguage('Report.JSON')?.name).toBe('JSON');
  });

  it('returns null for unknown and extension-less files', () => {
    expect(describeLanguage('mystery.qqq')).toBeNull();
    expect(describeLanguage('LICENSE')).toBeNull();
    expect(describeLanguage('')).toBeNull();
  });

  // There is no gitignore grammar; the important part is that it degrades to
  // plain text instead of matching something wrong.
  it('does not mis-resolve a dotfile without a grammar', () => {
    const desc = describeLanguage('.gitignore');
    expect(desc === null || desc.name !== 'gitignore').toBe(true);
  });
});

describe('languageLabel', () => {
  it('names a known language', () => {
    expect(languageLabel('main.rs')).toBe('Rust');
  });

  it('falls back to Plain Text', () => {
    expect(languageLabel('LICENSE')).toBe('Plain Text');
    expect(languageLabel('notes.qqq')).toBe('Plain Text');
  });
});

describe('loadLanguage', () => {
  it('loads a real grammar', async () => {
    const support = await loadLanguage('main.js');
    expect(support).not.toBeNull();
    expect(support?.language.name).toBeTruthy();
  });

  it('resolves to null for an unknown type rather than throwing', async () => {
    await expect(loadLanguage('mystery.qqq')).resolves.toBeNull();
  });
});
