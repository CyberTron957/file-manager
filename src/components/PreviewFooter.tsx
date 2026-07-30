import type { CursorInfo } from '../editor/CodeView';

export interface PreviewFooterProps {
  /**
   * Resolved language name, reported by the editor. Passed in rather than
   * looked up here so this component does not pull `@codemirror/language-data`
   * into the main bundle. Empty until the editor has mounted.
   */
  language: string;
  lineCount: number;
  cursor: CursorInfo | null;
  dirty: boolean;
  /** Read-only because the file was too large to load whole. */
  truncated: boolean;
  onFind: () => void;
  onGoToLine: () => void;
}

/**
 * Status strip under the editor: position, language, and the find affordances.
 *
 * The keyboard shortcuts here are CodeMirror's own (`searchKeymap`), so the
 * buttons and the titles cannot drift apart from what actually works.
 */
export function PreviewFooter({
  language, lineCount, cursor, dirty, truncated, onFind, onGoToLine,
}: PreviewFooterProps) {
  return (
    <div className="preview-footer">
      <button
        className="preview-footer-btn"
        onClick={onGoToLine}
        title="Go to line (⌘⌥G)"
      >
        {cursor
          ? `Ln ${cursor.line}, Col ${cursor.col}`
          : `${lineCount} line${lineCount === 1 ? '' : 's'}`}
      </button>

      {cursor && cursor.selected > 0 && (
        <span className="preview-footer-item">
          {cursor.selected} selected
        </span>
      )}

      <button className="preview-footer-btn" onClick={onFind} title="Find and replace (⌘F)">
        Find
      </button>

      <span className="preview-footer-spacer" />

      {dirty && <span className="preview-footer-badge">Modified</span>}
      {truncated && <span className="preview-footer-badge preview-footer-badge-warn">Partial</span>}

      <span className="preview-footer-item">{language}</span>
      {/* The reader decodes as UTF-8 with replacement characters, so this is a
          statement about how the bytes were interpreted, not a detection. */}
      <span className="preview-footer-item preview-footer-muted">UTF-8</span>
    </div>
  );
}
