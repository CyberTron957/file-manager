import { marked } from 'marked';
import DOMPurify from 'dompurify';

export interface MarkdownRenderOptions {
  /** Directory holding the markdown file, for resolving relative image paths. */
  baseDir: string;
  /** Converts an absolute filesystem path into a URL the WebView can load. */
  toAssetUrl: (path: string) => string | null;
}

/**
 * Tags that have no place in a document preview. DOMPurify already strips
 * `script` and every `on*` handler; the rest are listed because they can load
 * or execute content, submit data, or restyle the surrounding app.
 */
const FORBID_TAGS = [
  'script', 'style', 'iframe', 'object', 'embed', 'form',
  'input', 'button', 'textarea', 'select', 'link', 'meta', 'base',
];

const FORBID_ATTR = ['style', 'srcset', 'ping', 'formaction'];

/** Collapses `a/b/../c` to `a/c` so a relative image path cannot escape upward. */
function normalizeSegments(path: string): string {
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return '/' + out.join('/');
}

/** Resolves a relative markdown reference against the file's own directory. */
export function resolveRelative(baseDir: string, ref: string): string {
  if (ref.startsWith('/')) return normalizeSegments(ref);
  return normalizeSegments(`${baseDir}/${ref}`);
}

function isWebUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

/**
 * Renders Markdown to sanitized HTML.
 *
 * Order is deliberate: parse, then sanitize, then rewrite URLs. Sanitizing
 * before the rewrite means the tree being walked is already free of scripts and
 * event handlers, and the only attributes written afterwards are ones computed
 * here — so nothing from the file can reach `src` or `href` unchecked.
 *
 * Remote images are left in place, because badges and hosted screenshots are
 * ubiquitous in real READMEs and every familiar Markdown viewer loads them.
 * Without scripting they cannot read anything local; the cost is that opening a
 * file reveals to that host that it was opened.
 */
export function renderMarkdown(source: string, opts: MarkdownRenderOptions): string {
  const parsed = marked.parse(source, {
    gfm: true,
    breaks: false,
    async: false,
  }) as string;

  const fragment = DOMPurify.sanitize(parsed, {
    FORBID_TAGS,
    FORBID_ATTR,
    RETURN_DOM_FRAGMENT: true,
  });

  const holder = document.createElement('div');
  holder.appendChild(fragment);

  for (const img of Array.from(holder.querySelectorAll('img'))) {
    const src = img.getAttribute('src') ?? '';
    if (isWebUrl(src)) continue; // left as-is, loaded by the WebView
    if (!src || src.startsWith('data:')) {
      // Inline data images carry no benefit here and bloat the DOM.
      img.removeAttribute('src');
      continue;
    }
    const url = opts.toAssetUrl(resolveRelative(opts.baseDir, src));
    if (url) img.setAttribute('src', url);
    else img.removeAttribute('src');
  }

  for (const anchor of Array.from(holder.querySelectorAll('a'))) {
    const href = anchor.getAttribute('href') ?? '';
    anchor.removeAttribute('target');
    anchor.removeAttribute('href');
    // Kept on a data attribute so nothing in the document can navigate the app
    // away — not on click, not on middle-click, not on ⌘-click. The panel's
    // click handler is the only thing that acts on it.
    if (isWebUrl(href)) anchor.setAttribute('data-external', href);
  }

  // Task lists render as checkboxes, which are inputs we strip; mark them
  // instead so they can be styled as glyphs.
  for (const li of Array.from(holder.querySelectorAll('li'))) {
    if (li.textContent?.startsWith('[ ]') || li.textContent?.startsWith('[x]')) {
      li.classList.add('md-task');
    }
  }

  return holder.innerHTML;
}
