import { languages } from '@codemirror/language-data';
import { LanguageDescription } from '@codemirror/language';
import type { LanguageSupport } from '@codemirror/language';

/**
 * Extension-less filenames with a well-known grammar. `language-data` matches
 * on extension only, so without this table developers' most-opened files
 * (Dockerfile, Gemfile, dotfiles) all fall back to plain text.
 *
 * Values are resolved through `language-data`'s names and aliases, so every
 * entry here must correspond to a grammar that actually ships — there is no
 * Makefile, Svelte, or Terraform grammar in the package, and pretending
 * otherwise would just add dead lookups.
 */
const FILENAME_LANGUAGES: Record<string, string> = {
  dockerfile: 'dockerfile',
  containerfile: 'dockerfile',
  cmakelists: 'cmake',
  gemfile: 'ruby',
  rakefile: 'ruby',
  podfile: 'ruby',
  vagrantfile: 'ruby',
  brewfile: 'ruby',
  '.babelrc': 'json',
  '.eslintrc': 'json',
  '.prettierrc': 'json',
  '.bashrc': 'shell',
  '.bash_profile': 'shell',
  '.zshrc': 'shell',
  '.zprofile': 'shell',
  '.profile': 'shell',
  '.gitconfig': 'ini',
  '.env': 'ini',
  '.editorconfig': 'ini',
};

/**
 * Extensions `language-data` does not map, or maps differently than a
 * developer would expect. Keyed by lowercase extension without the dot.
 */
const EXT_OVERRIDES: Record<string, string> = {
  // `language-data` maps bare `h` to C; C++ headers are far more common in
  // mixed projects and the C++ grammar parses C fine.
  h: 'cpp',
  // Shell dialects it doesn't list.
  zsh: 'shell',
  fish: 'shell',
  // Config formats that are close enough to INI to read well.
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  env: 'ini',
  lock: 'toml',
  // Apple property lists are XML.
  plist: 'xml',
  // MDX is Markdown with JSX islands; Markdown is the better of the two.
  mdx: 'markdown',
  // Astro files are HTML-shaped enough to be useful.
  astro: 'html',
  mm: 'objective-c++',
  kt: 'kotlin',
  kts: 'kotlin',
  ps1: 'powershell',
  gql: 'graphql',
};

function findByName(name: string): LanguageDescription | null {
  const lower = name.toLowerCase();
  return (
    languages.find(l => l.name.toLowerCase() === lower) ??
    languages.find(l => l.alias.some(a => a.toLowerCase() === lower)) ??
    null
  );
}

/**
 * Resolves a filename to a CodeMirror language description without loading the
 * grammar, so callers can label a file cheaply.
 *
 * Order matters: exact filename first (`Dockerfile`), then the filename stem
 * (`Dockerfile.dev`), then our extension overrides, then `language-data`'s own
 * matching as the fallback.
 */
export function describeLanguage(filename: string): LanguageDescription | null {
  const base = filename.split('/').pop() ?? filename;
  const lower = base.toLowerCase();

  const exact = FILENAME_LANGUAGES[lower];
  if (exact) {
    const found = findByName(exact);
    if (found) return found;
  }

  const stem = lower.split('.')[0];
  if (stem && FILENAME_LANGUAGES[stem]) {
    const found = findByName(FILENAME_LANGUAGES[stem]);
    if (found) return found;
  }

  const dot = lower.lastIndexOf('.');
  const ext = dot > 0 ? lower.slice(dot + 1) : '';
  if (ext && EXT_OVERRIDES[ext]) {
    const found = findByName(EXT_OVERRIDES[ext]);
    if (found) return found;
  }

  // `matchFilename` needs a real extension; give it a synthetic name when the
  // original had one so dotfiles like `.gitignore` don't match as "gitignore".
  return (
    LanguageDescription.matchFilename(languages, base) ??
    (ext ? LanguageDescription.matchFilename(languages, `x.${ext}`) : null)
  );
}

/** Human-readable language name for the footer, without loading the grammar. */
export function languageLabel(filename: string): string {
  return describeLanguage(filename)?.name ?? 'Plain Text';
}

/**
 * Dynamically imports the grammar for a filename.
 *
 * Each grammar in `language-data` sits behind its own dynamic import, so Vite
 * emits them as separate chunks: the main bundle carries none of them, and only
 * the languages a user actually opens are ever fetched.
 *
 * Returns `null` for unknown types and for a grammar that fails to load — an
 * unhighlighted preview is much better than a blank one.
 */
export async function loadLanguage(filename: string): Promise<LanguageSupport | null> {
  const desc = describeLanguage(filename);
  if (!desc) return null;
  try {
    return await desc.load();
  } catch {
    return null;
  }
}
