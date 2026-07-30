import { useMemo } from 'react';
import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { renderMarkdown } from '../preview/markdown';

function parentDir(path: string): string {
  const i = path.lastIndexOf('/');
  return i > 0 ? path.slice(0, i) : '/';
}

function toAssetUrl(path: string): string | null {
  try {
    return convertFileSrc(path);
  } catch {
    return null;
  }
}

/**
 * Rendered Markdown.
 *
 * The HTML is sanitized in `renderMarkdown` before it gets here; this component
 * only owns layout and the link-click policy.
 */
export function MarkdownView({ content, path }: { content: string; path: string }) {
  const html = useMemo(
    () => renderMarkdown(content, { baseDir: parentDir(path), toAssetUrl }),
    [content, path]
  );

  /**
   * Links carry their target on `data-external` rather than `href`, so a click
   * cannot navigate the app. Anything that is not an http(s) link is inert.
   */
  const onClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const anchor = (e.target as HTMLElement).closest('a[data-external]');
    if (!anchor) return;
    e.preventDefault();
    const url = anchor.getAttribute('data-external');
    if (url) void invoke('open_external', { url }).catch(() => {});
  };

  return (
    <div
      className="preview-markdown"
      onClick={onClick}
      // Sanitized above: scripts, handlers, and app-affecting tags are removed,
      // and every URL attribute was rewritten from a computed value.
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
