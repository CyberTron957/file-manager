import { describe, it, expect, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { language } from '@codemirror/language';
import { searchPanelOpen } from '@codemirror/search';
import { CodeView, runFind, runGoToLine } from './CodeView';

/** Text of the rendered document, as CodeMirror's own state sees it. */
function docOf(view: EditorView | null): string {
  return view?.state.doc.toString() ?? '';
}

describe('CodeView', () => {
  it('renders the initial content', () => {
    let view: EditorView | null = null;
    render(<CodeView content={'one\ntwo\n'} filename="a.txt" onViewReady={v => { view = v; }} />);
    expect(docOf(view)).toBe('one\ntwo\n');
  });

  it('hands the live view to onViewReady and clears it on unmount', () => {
    const onViewReady = vi.fn();
    const { unmount } = render(
      <CodeView content="x" filename="a.txt" onViewReady={onViewReady} />
    );

    expect(onViewReady).toHaveBeenCalledTimes(1);
    expect(onViewReady.mock.calls[0][0]).not.toBeNull();

    unmount();
    expect(onViewReady).toHaveBeenLastCalledWith(null);
  });

  it('replaces the document when the content prop changes', () => {
    let view: EditorView | null = null;
    const { rerender } = render(
      <CodeView content="before" filename="a.txt" onViewReady={v => { view = v; }} />
    );

    rerender(<CodeView content="after" filename="a.txt" onViewReady={v => { view = v; }} />);
    expect(docOf(view)).toBe('after');
  });

  it('keeps the same editor instance across a document swap', () => {
    const seen: (EditorView | null)[] = [];
    const { rerender } = render(
      <CodeView content="before" filename="a.txt" onViewReady={v => seen.push(v)} />
    );
    rerender(<CodeView content="after" filename="b.txt" onViewReady={v => seen.push(v)} />);

    // Scroll position, selection and undo history all depend on this.
    const created = seen.filter(Boolean);
    expect(created).toHaveLength(1);
  });

  // The dirty-buffer flag in Task 6 depends on this distinction.
  it('does not report a programmatic document swap as a user change', () => {
    const onChange = vi.fn();
    let view: EditorView | null = null;
    const { rerender } = render(
      <CodeView
        content="before" filename="a.txt"
        onChange={onChange} onViewReady={v => { view = v; }}
      />
    );
    expect(onChange).not.toHaveBeenCalled();

    rerender(
      <CodeView
        content="after" filename="a.txt"
        onChange={onChange} onViewReady={v => { view = v; }}
      />
    );

    expect(docOf(view)).toBe('after');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('reports an edit made through the editor', () => {
    const onChange = vi.fn();
    let view: EditorView | null = null;
    render(
      <CodeView
        content="ab" filename="a.txt" editable
        onChange={onChange} onViewReady={v => { view = v; }}
      />
    );

    act(() => {
      view!.dispatch({ changes: { from: 2, insert: 'c' } });
    });

    expect(onChange).toHaveBeenCalledExactlyOnceWith('abc');
  });

  it('does not re-dispatch when the content prop already matches the document', () => {
    const onChange = vi.fn();
    let view: EditorView | null = null;
    const { rerender } = render(
      <CodeView
        content="ab" filename="a.txt" editable
        onChange={onChange} onViewReady={v => { view = v; }}
      />
    );

    // Simulates the parent echoing an edit back down as a prop.
    act(() => { view!.dispatch({ changes: { from: 2, insert: 'c' } }); });
    onChange.mockClear();
    rerender(
      <CodeView
        content="abc" filename="a.txt" editable
        onChange={onChange} onViewReady={v => { view = v; }}
      />
    );

    expect(docOf(view)).toBe('abc');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('reports cursor position and selection length', () => {
    const onCursorChange = vi.fn();
    let view: EditorView | null = null;
    render(
      <CodeView
        content={'one\ntwo\nthree'} filename="a.txt"
        onCursorChange={onCursorChange} onViewReady={v => { view = v; }}
      />
    );

    // Start of line 2 is offset 4.
    act(() => { view!.dispatch({ selection: { anchor: 5 } }); });
    expect(onCursorChange).toHaveBeenLastCalledWith({ line: 2, col: 2, selected: 0 });

    act(() => { view!.dispatch({ selection: { anchor: 4, head: 7 } }); });
    expect(onCursorChange).toHaveBeenLastCalledWith({ line: 2, col: 4, selected: 3 });
  });

  describe('editability', () => {
    // jsdom does not implement `isContentEditable`, so assert on the attribute
    // CodeMirror actually writes.
    const editableAttr = (view: EditorView) =>
      view.contentDOM.getAttribute('contenteditable');

    it('is read-only by default', () => {
      let view: EditorView | null = null;
      render(<CodeView content="x" filename="a.txt" onViewReady={v => { view = v; }} />);
      expect(editableAttr(view!)).toBe('false');
      expect(view!.state.facet(EditorView.editable)).toBe(false);
    });

    it('becomes editable without rebuilding the editor', () => {
      const seen: (EditorView | null)[] = [];
      const { rerender } = render(
        <CodeView content="x" filename="a.txt" onViewReady={v => seen.push(v)} />
      );
      const before = seen.find(Boolean)!;
      expect(editableAttr(before)).toBe('false');

      rerender(<CodeView content="x" filename="a.txt" editable onViewReady={v => seen.push(v)} />);

      expect(editableAttr(before)).toBe('true');
      // Reconfigured in place, not recreated.
      expect(seen.filter(Boolean)).toHaveLength(1);
    });
  });

  describe('grammar loading', () => {
    it('applies a grammar for a known filename', async () => {
      let view: EditorView | null = null;
      render(<CodeView content="const x = 1" filename="a.js" onViewReady={v => { view = v; }} />);
      expect(view!.state.facet(language)).toBeNull();

      // The grammar arrives via a dynamic import, so let it settle.
      await act(async () => { await new Promise(r => setTimeout(r, 0)); });

      expect(view!.state.facet(language)).not.toBeNull();
    });

    it('renders unknown file types without a grammar and without throwing', async () => {
      let view: EditorView | null = null;
      render(<CodeView content="?????" filename="x.qqq" onViewReady={v => { view = v; }} />);
      await act(async () => { await new Promise(r => setTimeout(r, 0)); });
      expect(docOf(view)).toBe('?????');
    });
  });

  describe('find and go-to-line', () => {
    it('starts with no search panel open', () => {
      let view: EditorView | null = null;
      render(<CodeView content="hello" filename="a.txt" onViewReady={v => { view = v; }} />);
      expect(searchPanelOpen(view!.state)).toBe(false);
    });

    // `searchKeymap` only supplies commands; without the `search()` extension
    // the panel has nowhere to mount and the shortcut silently does nothing.
    it('opens the search panel through runFind', () => {
      let view: EditorView | null = null;
      render(<CodeView content="hello" filename="a.txt" onViewReady={v => { view = v; }} />);

      act(() => { runFind(view); });
      expect(searchPanelOpen(view!.state)).toBe(true);
    });

    it('renders the find panel inside the editor', () => {
      let view: EditorView | null = null;
      const { container } = render(
        <CodeView content="hello" filename="a.txt" onViewReady={v => { view = v; }} />
      );

      act(() => { runFind(view); });
      expect(container.querySelector('.cm-panel.cm-search')).not.toBeNull();
      // Docked at the top so it never covers the last lines of a short file.
      expect(container.querySelector('.cm-panels-top')).not.toBeNull();
    });

    it('offers a replace field, not just find', () => {
      let view: EditorView | null = null;
      const { container } = render(
        <CodeView content="hello" filename="a.txt" editable onViewReady={v => { view = v; }} />
      );

      act(() => { runFind(view); });
      expect(container.querySelector('[name=search]')).not.toBeNull();
      expect(container.querySelector('[name=replace]')).not.toBeNull();
    });

    it('works on a read-only document, since finding is not editing', () => {
      let view: EditorView | null = null;
      render(<CodeView content="hello" filename="a.txt" onViewReady={v => { view = v; }} />);

      expect(view!.state.facet(EditorView.editable)).toBe(false);
      act(() => { runFind(view); });
      expect(searchPanelOpen(view!.state)).toBe(true);
    });

    // Go-to-line uses CodeMirror's dialog API rather than a named panel class.
    it('opens the go-to-line dialog through runGoToLine', () => {
      let view: EditorView | null = null;
      const { container } = render(
        <CodeView content={'a\nb\nc'} filename="a.txt" onViewReady={v => { view = v; }} />
      );

      act(() => { runGoToLine(view); });
      const dialog = container.querySelector('.cm-dialog');
      expect(dialog).not.toBeNull();
      expect(dialog!.querySelector('[name=line]')).not.toBeNull();
    });

    it('ignores a null view instead of throwing', () => {
      expect(() => runFind(null)).not.toThrow();
      expect(() => runGoToLine(null)).not.toThrow();
    });
  });

  describe('language reporting', () => {
    // The footer displays this rather than resolving it, so that
    // `@codemirror/language-data` stays out of the main bundle.
    it('reports the language name without waiting for the grammar', () => {
      const onLanguageChange = vi.fn();
      render(
        <CodeView content="fn main() {}" filename="main.rs" onLanguageChange={onLanguageChange} />
      );
      expect(onLanguageChange).toHaveBeenCalledWith('Rust');
    });

    it('reports Plain Text for an unknown type', () => {
      const onLanguageChange = vi.fn();
      render(<CodeView content="x" filename="LICENSE" onLanguageChange={onLanguageChange} />);
      expect(onLanguageChange).toHaveBeenCalledWith('Plain Text');
    });

    it('re-reports when the file changes', () => {
      const onLanguageChange = vi.fn();
      const { rerender } = render(
        <CodeView content="x" filename="a.rs" onLanguageChange={onLanguageChange} />
      );
      rerender(<CodeView content="x" filename="a.py" onLanguageChange={onLanguageChange} />);

      expect(onLanguageChange).toHaveBeenLastCalledWith('Python');
    });
  });
});
