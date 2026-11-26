import { useEffect, useRef } from 'react';
import { EditorState, Compartment, Annotation, Prec } from '@codemirror/state';
import type { Extension } from '@codemirror/state';
import {
  EditorView, lineNumbers, highlightActiveLine, highlightActiveLineGutter,
  drawSelection, rectangularSelection, crosshairCursor, keymap,
} from '@codemirror/view';
import {
  bracketMatching, foldGutter, foldKeymap, indentOnInput, indentUnit,
} from '@codemirror/language';
import { history, historyKeymap, defaultKeymap, indentWithTab } from '@codemirror/commands';
import {
  highlightSelectionMatches, searchKeymap, search,
  openSearchPanel, gotoLine,
} from '@codemirror/search';
import { systemTheme } from './theme';
import { usePrefs, type Prefs } from '../prefs';
import { describeLanguage, loadLanguage } from './language';

type EditorPrefs = Pick<Prefs, 'editorFontSize' | 'editorWrap' | 'editorLineNumbers' | 'editorTabSize'>;

/** Settings → Editor: text size, wrapping, line numbers and tab width. */
function editorPrefs(p: EditorPrefs): Extension {
  return [
    p.editorLineNumbers ? lineNumbers() : [],
    p.editorWrap ? EditorView.lineWrapping : [],
    indentUnit.of(' '.repeat(p.editorTabSize)),
    EditorState.tabSize.of(p.editorTabSize),
    Prec.highest(EditorView.theme({ '&': { fontSize: `${p.editorFontSize}px` } })),
  ];
}

const sameEditorPrefs = (a: EditorPrefs, b: EditorPrefs) =>
  a.editorFontSize === b.editorFontSize && a.editorWrap === b.editorWrap
  && a.editorLineNumbers === b.editorLineNumbers && a.editorTabSize === b.editorTabSize;

/**
 * Marks a document replacement made by us rather than typed by the user, so the
 * change listener can ignore it. Without this, loading a file would immediately
 * report the buffer as modified.
 */
export const ExternalChange = Annotation.define<boolean>();

/**
 * Focus the editor first: both commands act on the focused view, and clicking a
 * footer button moves focus to the button. Without this the find panel opens
 * without its input focused, and go-to-line silently does nothing.
 */
export function runFind(view: EditorView | null): void {
  if (!view) return;
  view.focus();
  openSearchPanel(view);
}

export function runGoToLine(view: EditorView | null): void {
  if (!view) return;
  view.focus();
  gotoLine(view);
}

export interface CursorInfo {
  line: number;
  col: number;
  /** Number of selected characters; 0 when the selection is empty. */
  selected: number;
}

export interface CodeViewProps {
  /** Document text. Changing it replaces the document, not the whole editor. */
  content: string;
  /** Used to pick the grammar; pass the filename or full path. */
  filename: string;
  /** When false the document is read-only but still selectable and searchable. */
  editable?: boolean;
  /** Fires only for user edits, never for programmatic document swaps. */
  onChange?: (next: string) => void;
  /** ⌘S. Return true to mark the key as handled. */
  onSave?: () => boolean;
  /** Receives the live view so parents can run commands (find, go-to-line). */
  onViewReady?: (view: EditorView | null) => void;
  onCursorChange?: (info: CursorInfo) => void;
  /**
   * Reports the resolved language name for display.
   *
   * The footer gets it this way rather than calling `languageLabel` itself:
   * that would statically import `@codemirror/language-data` into the main
   * bundle and undo the point of loading the editor lazily.
   */
  onLanguageChange?: (name: string) => void;
}

/**
 * CodeMirror 6 wrapped for React.
 *
 * The view is created once and then reconfigured through compartments.
 * Recreating it per prop change would be simpler but would discard scroll
 * position, selection and undo history every time — exactly the state a
 * preview panel needs to keep while someone is working in it.
 */
export function CodeView({
  content, filename, editable = false,
  onChange, onSave, onViewReady, onCursorChange, onLanguageChange,
}: CodeViewProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);

  // Compartments let a single extension slot be swapped without rebuilding
  // the rest of the configuration.
  const langCompartment = useRef(new Compartment());
  const editableCompartment = useRef(new Compartment());
  const themeCompartment = useRef(new Compartment());
  const prefsCompartment = useRef(new Compartment());

  // Callbacks live in a ref so changing them never rebuilds the editor.
  const callbacks = useRef({ onChange, onSave, onCursorChange, onViewReady, onLanguageChange });
  callbacks.current = { onChange, onSave, onCursorChange, onViewReady, onLanguageChange };

  // ── Create once ──────────────────────────────────────────
  useEffect(() => {
    if (!host.current) return;

    const saveKeymap = keymap.of([{
      key: 'Mod-s',
      preventDefault: true,
      run: () => callbacks.current.onSave?.() ?? false,
    }]);

    const listener = EditorView.updateListener.of(update => {
      const external = update.transactions.some(tr => tr.annotation(ExternalChange));
      if (update.docChanged && !external) {
        callbacks.current.onChange?.(update.state.doc.toString());
      }
      if (update.docChanged || update.selectionSet) {
        const head = update.state.selection.main;
        const line = update.state.doc.lineAt(head.head);
        callbacks.current.onCursorChange?.({
          line: line.number,
          col: head.head - line.from + 1,
          selected: Math.abs(head.to - head.from),
        });
      }
    });

    const state = EditorState.create({
      doc: content,
      extensions: [
        prefsCompartment.current.of(editorPrefs(usePrefs.getState())),
        foldGutter(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        highlightSelectionMatches(),
        drawSelection(),
        rectangularSelection(),
        crosshairCursor(),
        bracketMatching(),
        indentOnInput(),
        history(),
        EditorState.allowMultipleSelections.of(true),
        // `searchKeymap` only supplies commands; the panel itself comes from
        // `search()`. Docked at the top so it does not cover the last lines.
        search({ top: true }),
        keymap.of([
          ...defaultKeymap, ...historyKeymap, ...searchKeymap, ...foldKeymap, indentWithTab,
        ]),
        saveKeymap,
        langCompartment.current.of([]),
        editableCompartment.current.of(EditorView.editable.of(editable)),
        themeCompartment.current.of(systemTheme()),
        listener,
      ],
    });

    const instance = new EditorView({ state, parent: host.current });
    view.current = instance;
    callbacks.current.onViewReady?.(instance);

    return () => {
      callbacks.current.onViewReady?.(null);
      instance.destroy();
      view.current = null;
    };
  }, []);

  // ── Replace the document when the file or its content changes ──
  useEffect(() => {
    const v = view.current;
    if (!v) return;
    if (v.state.doc.toString() === content) return;

    v.dispatch({
      changes: { from: 0, to: v.state.doc.length, insert: content },
      // Collapse to the start rather than preserving a position that may not
      // exist in the new document.
      selection: { anchor: 0 },
      annotations: [ExternalChange.of(true)],
    });
    v.scrollDOM.scrollTop = 0;
  }, [content, filename]);

  // ── Load the grammar for the current filename ────────────
  useEffect(() => {
    // Resolving the descriptor does not load the grammar, so the label can be
    // reported immediately rather than waiting on a network/chunk fetch.
    callbacks.current.onLanguageChange?.(describeLanguage(filename)?.name ?? 'Plain Text');

    let cancelled = false;
    loadLanguage(filename).then(support => {
      // The user may have moved on while the grammar chunk was fetching.
      if (cancelled || !view.current) return;
      view.current.dispatch({
        effects: langCompartment.current.reconfigure((support ?? []) as Extension),
      });
    });
    return () => { cancelled = true; };
  }, [filename]);

  // ── Follow the OS light/dark appearance live ─────────────
  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-color-scheme: light)');
    if (!mq) return;
    const onChange = () => view.current?.dispatch({
      effects: themeCompartment.current.reconfigure(systemTheme()),
    });
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // ── Follow Settings → Editor live ────────────────────────
  useEffect(() => usePrefs.subscribe((p, prev) => {
    if (sameEditorPrefs(p, prev)) return;
    view.current?.dispatch({ effects: prefsCompartment.current.reconfigure(editorPrefs(p)) });
  }), []);

  // ── Toggle editability in place ──────────────────────────
  useEffect(() => {
    const v = view.current;
    if (!v) return;
    v.dispatch({
      effects: editableCompartment.current.reconfigure(EditorView.editable.of(editable)),
    });
  }, [editable]);

  return <div className="cm-host" ref={host} />;
}
