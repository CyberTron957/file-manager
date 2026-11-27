/**
 * Suggestions for the ⌘L "go to" field.
 *
 * Two kinds of input:
 * - a path (`/Users/me/Do`, `~/Mov`): the folder before the last `/` is
 *   listed and its subfolders and files that match the text after it are
 *   offered, folders first;
 * - a bare name (`down`): matched against the sidebar's places and the
 *   folders visited recently, by folder name.
 *
 * Pure functions only; Toolbar's PathInput does the listing and the keys.
 */

export interface PathSuggestion {
  /** Absolute path to go to (a folder) or open (a file). */
  path: string;
  /** What the field shows once the suggestion is completed (keeps `~`). */
  display: string;
  /** The folder's name, as shown in the list. */
  name: string;
  /** Where in `name` the typed text matched, for bolding: [start, end). */
  match: [number, number];
  /** Shown dimmed beside a name match, so two "src" folders can be told apart. */
  hint?: string;
  /** A file, opened rather than gone into. */
  file?: boolean;
}

export const MAX_SUGGESTIONS = 12;

/** `~` and `~/x` → the home folder; anything else unchanged. */
export function expandHome(input: string, home: string): string {
  if (!home) return input;
  if (input === '~') return home;
  if (input.startsWith('~/')) return home.replace(/\/$/, '') + input.slice(1);
  return input;
}

/**
 * Splits typed text into the folder to list and the partial name after it.
 * `null` when the text isn't a path (no leading `/` or `~`).
 */
export function splitTyped(input: string, home: string): { dir: string; partial: string; shownDir: string } | null {
  if (!(input.startsWith('/') || input === '~' || input.startsWith('~/'))) return null;
  if (input === '~') return { dir: home, partial: '', shownDir: '~' };
  const cut = input.lastIndexOf('/');
  const shownDir = input.slice(0, cut) || '/';
  const partial = input.slice(cut + 1);
  const dir = expandHome(shownDir === '~' ? '~/' : shownDir, home).replace(/(.)\/$/, '$1') || '/';
  return { dir, partial, shownDir: shownDir === '/' ? '' : shownDir };
}

/**
 * Where `query` matches `name` (case-insensitive): 0 = prefix, 1 = start of
 * a word inside it, 2 = anywhere; null = no match.
 */
export function matchRank(name: string, query: string): { rank: 0 | 1 | 2; at: number } | null {
  if (!query) return { rank: 0, at: 0 };
  const n = name.toLowerCase();
  const q = query.toLowerCase();
  if (n.startsWith(q)) return { rank: 0, at: 0 };
  const word = n.search(new RegExp(`[\\s_.\\-]${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  if (word >= 0) return { rank: 1, at: word + 1 };
  const at = n.indexOf(q);
  return at >= 0 ? { rank: 2, at } : null;
}

/**
 * Subfolders, then files, of the listed folder that match the partial name.
 * Files are only offered once something is typed after the `/`: a bare
 * folder lists where to go next, not everything in it.
 */
export function suggestChildren(
  folders: string[],
  split: { dir: string; partial: string; shownDir: string },
  files: string[] = [],
): PathSuggestion[] {
  const { dir, partial, shownDir } = split;
  // Dotfiles only when asked for, as in a shell.
  const wantHidden = partial.startsWith('.');
  const scored: { s: PathSuggestion; rank: number }[] = [];
  const add = (name: string, file: boolean) => {
    if (name.startsWith('.') && !wantHidden) return;
    const m = matchRank(name, partial);
    if (!m) return;
    // A folder typed exactly: nothing to suggest — Tab would only add a slash.
    if (!file && partial && name === partial) return;
    const path = (dir === '/' ? '' : dir) + '/' + name;
    scored.push({
      s: { path, display: `${shownDir}/${name}`, name, match: [m.at, m.at + partial.length], ...(file ? { file } : {}) },
      rank: m.rank * 2 + (file ? 1 : 0),
    });
  };
  for (const name of folders) add(name, false);
  if (partial) for (const name of files) add(name, true);
  scored.sort((a, b) => a.rank - b.rank || a.s.name.localeCompare(b.s.name, undefined, { numeric: true, sensitivity: 'base' }));
  return scored.slice(0, MAX_SUGGESTIONS).map(x => x.s);
}

const baseName = (p: string) => p.split('/').filter(Boolean).pop() ?? '/';
const parentOf = (p: string) => p.replace(/\/[^/]+\/?$/, '') || '/';

/** Places (sidebar, recent folders) whose name matches a bare word. */
export function suggestPlaces(query: string, places: string[], home: string): PathSuggestion[] {
  const q = query.trim();
  if (!q) return [];
  const seen = new Set<string>();
  const scored: { s: PathSuggestion; rank: number; order: number }[] = [];
  places.forEach((path, order) => {
    if (!path || seen.has(path)) return;
    seen.add(path);
    const name = baseName(path);
    const m = matchRank(name, q);
    if (!m) return;
    const display = home && (path === home || path.startsWith(home + '/')) ? '~' + path.slice(home.length) : path;
    const parent = parentOf(display);
    scored.push({
      s: { path, display: display || '~', name, match: [m.at, m.at + q.length], hint: parent === display ? undefined : parent },
      rank: m.rank,
      order,
    });
  });
  scored.sort((a, b) => a.rank - b.rank || a.order - b.order);
  return scored.slice(0, MAX_SUGGESTIONS).map(x => x.s);
}
