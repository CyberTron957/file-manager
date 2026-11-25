import { invoke } from '@tauri-apps/api/core';
import { marked } from 'marked';
import DOMPurify from 'dompurify';

export const isMarkdown = (p: string) => /\.(md|markdown|mdown|mkd)$/i.test(p);

/** A Markdown file rendered to HTML, minus anything that has no place in a document (scripts, frames, styles). */
export async function markdownHtml(path: string): Promise<string> {
  const source = await invoke<string>('document_text', { path });
  const raw = await marked.parse(source, { gfm: true });
  return DOMPurify.sanitize(raw, { FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'style', 'link', 'meta', 'base'] });
}

export interface ConvertOutcome { source: string; output: string | null; warning: string | null; error: string | null }

/**
 * convert_to_pdf, except Markdown is rendered first so headings, lists and
 * code come out formatted rather than as "# Title" text. Same order as `paths`.
 */
export async function convertToPdf(paths: string[]): Promise<ConvertOutcome[]> {
  const rest = paths.filter(p => !isMarkdown(p));
  const others = rest.length ? await invoke<ConvertOutcome[]>('convert_to_pdf', { paths: rest }) : [];
  let k = 0;
  const out: ConvertOutcome[] = [];
  for (const p of paths) {
    if (!isMarkdown(p)) { out.push(others[k++]); continue; }
    try {
      const html = await markdownHtml(p);
      out.push({ source: p, output: await invoke<string>('markdown_export', { path: p, html, to: 'pdf' }), warning: null, error: null });
    } catch (e) {
      out.push({ source: p, output: null, warning: null, error: String(e) });
    }
  }
  return out;
}
