import { EditorView } from '@codemirror/view';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import type { Extension } from '@codemirror/state';

/**
 * CodeMirror cannot resolve `var(--token)` for its own layout maths, and the
 * highlight style is compiled into a stylesheet once rather than per render.
 * So the palette is mirrored here from the `:root` block in
 * `src/styles/index.css` instead of being read from the cascade.
 *
 * These values must stay in step with that file. The semantic file-type colors
 * are reused deliberately: a string literal is the same green as an image
 * file in the listing, which keeps the whole window feeling like one product.
 */
const dark = {
  bgBase: '#0C0D12',
  bgSurface: '#13141C',
  bgOverlay: '#1A1B27',
  bgRaised: '#21222E',
  bgSelected: 'rgba(124, 106, 247, 0.18)',
  border: 'rgba(255, 255, 255, 0.055)',
  textPrimary: '#E2E4EF',
  textSecondary: '#8B8FA8',
  textMuted: '#50536B',
  accent: '#7C6AF7',
  accentDim: 'rgba(124, 106, 247, 0.15)',
  // Semantic colors, shared with FileIcon.
  code: '#5B9EF7',
  image: '#34C77B',
  video: '#F56565',
  audio: '#A78BFA',
  doc: '#4A9EFF',
  pdf: '#FC8181',
  zip: '#F6AD55',
  config: '#9F7AEA',
  folder: '#F0A500',
  activeLine: 'rgba(255, 255, 255, 0.028)',
  selectionMatch: 'rgba(124, 106, 247, 0.14)',
};

type Palette = typeof dark;

/**
 * Light mode: same roles, darker hues so tokens keep their contrast on a
 * white page (the dark palette's pastels wash out there).
 */
const light: Palette = {
  bgBase: '#F5F5F7',
  bgSurface: '#FFFFFF',
  bgOverlay: '#F2F2F4',
  bgRaised: '#E5E5EA',
  bgSelected: 'rgba(0, 122, 255, 0.18)',
  border: 'rgba(0, 0, 0, 0.08)',
  textPrimary: '#1D1D1F',
  textSecondary: '#5E5E66',
  textMuted: '#9A9AA2',
  accent: '#007AFF',
  accentDim: 'rgba(0, 122, 255, 0.12)',
  code: '#0B5FCC',
  image: '#1A7F37',
  video: '#C62828',
  audio: '#8E3FBF',
  doc: '#0063CC',
  pdf: '#B42318',
  zip: '#A35200',
  config: '#6F42C1',
  folder: '#8A5A00',
  activeLine: 'rgba(0, 0, 0, 0.035)',
  selectionMatch: 'rgba(0, 122, 255, 0.12)',
};

/** Layout, colors and scrollbars for the editor chrome. */
const editorTheme = (c: Palette, isDark: boolean) => EditorView.theme({
  '&': {
    height: '100%',
    fontSize: '12px',
    backgroundColor: c.bgSurface,
    color: c.textPrimary,
  },
  '.cm-scroller': {
    fontFamily: "'JetBrains Mono', 'SF Mono', 'Fira Code', monospace",
    lineHeight: '1.6',
    overflow: 'auto',
    scrollbarWidth: 'thin',
    scrollbarColor: `${c.bgRaised} transparent`,
  },
  '.cm-scroller::-webkit-scrollbar': { width: '8px', height: '8px' },
  '.cm-scroller::-webkit-scrollbar-thumb': {
    background: c.bgRaised,
    borderRadius: '4px',
  },
  '.cm-content': {
    padding: '8px 0',
    caretColor: c.accent,
  },
  '.cm-gutters': {
    backgroundColor: c.bgSurface,
    color: c.textMuted,
    border: 'none',
    borderRight: `1px solid ${c.border}`,
    paddingRight: '2px',
    userSelect: 'none',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    padding: '0 8px 0 12px',
    minWidth: '38px',
  },
  '.cm-activeLine': { backgroundColor: c.activeLine },
  '.cm-activeLineGutter': {
    backgroundColor: c.activeLine,
    color: c.textSecondary,
  },
  '&.cm-focused .cm-cursor': { borderLeftColor: c.accent, borderLeftWidth: '2px' },
  '.cm-selectionBackground, ::selection': { backgroundColor: c.bgSelected },
  '&.cm-focused .cm-selectionBackground, &.cm-focused ::selection': {
    backgroundColor: c.bgSelected,
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-selectionMatch': { backgroundColor: c.selectionMatch },
  '.cm-searchMatch': {
    backgroundColor: 'rgba(240, 165, 0, 0.22)',
    outline: `1px solid rgba(240, 165, 0, 0.5)`,
  },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'rgba(240, 165, 0, 0.45)',
  },
  '.cm-foldPlaceholder': {
    backgroundColor: c.bgRaised,
    border: 'none',
    color: c.textSecondary,
    padding: '0 6px',
    borderRadius: '3px',
  },
  '.cm-tooltip': {
    backgroundColor: c.bgRaised,
    border: `1px solid ${c.border}`,
    borderRadius: '7px',
    color: c.textPrimary,
  },
  '.cm-placeholder': { color: c.textMuted },

  // ── Find / replace and go-to-line panels ──────────────
  '.cm-panels': {
    backgroundColor: c.bgOverlay,
    color: c.textPrimary,
    fontFamily: "'Inter', -apple-system, system-ui, sans-serif",
    fontSize: '11.5px',
  },
  '.cm-panels-top': { borderBottom: `1px solid ${c.border}` },
  '.cm-panels-bottom': { borderTop: `1px solid ${c.border}` },
  '.cm-panel.cm-search': {
    padding: '7px 8px',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '5px',
  },
  '.cm-panel.cm-search label': {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    color: c.textSecondary,
    fontSize: '11px',
  },
  '.cm-textfield': {
    backgroundColor: c.bgBase,
    border: `1px solid ${c.border}`,
    borderRadius: '4px',
    color: c.textPrimary,
    padding: '4px 7px',
    fontSize: '11.5px',
    fontFamily: "'JetBrains Mono', 'SF Mono', monospace",
  },
  '.cm-textfield:focus': {
    outline: 'none',
    borderColor: c.accent,
  },
  '.cm-button': {
    backgroundColor: c.bgRaised,
    backgroundImage: 'none',
    border: `1px solid ${c.border}`,
    borderRadius: '4px',
    color: c.textPrimary,
    padding: '3px 9px',
    fontSize: '11px',
    cursor: 'pointer',
  },
  '.cm-button:hover': { backgroundColor: c.accentDim, borderColor: c.accent },
  '.cm-button:active': { backgroundColor: c.accentDim },
  '.cm-panel.cm-search [name=close]': {
    position: 'absolute',
    top: '4px',
    right: '7px',
    background: 'none',
    border: 'none',
    color: c.textMuted,
    cursor: 'pointer',
    fontSize: '15px',
    lineHeight: '1',
    padding: '2px 4px',
  },
  '.cm-panel.cm-search [name=close]:hover': { color: c.textPrimary },
  // Go-to-line uses CodeMirror's dialog API, not a panel of its own.
  '.cm-dialog': {
    backgroundColor: c.bgOverlay,
    padding: '7px 26px 7px 8px',
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
  },
  '.cm-dialog label': { color: c.textSecondary, fontSize: '11px' },
  '.cm-dialog-close': {
    background: 'none',
    border: 'none',
    color: c.textMuted,
    cursor: 'pointer',
    fontSize: '15px',
  },
  '.cm-dialog-close:hover': { color: c.textPrimary },
}, { dark: isDark });

/** Token colors. Grouped by role so related tags stay visually consistent. */
const highlightStyle = (c: Palette) => HighlightStyle.define([
  { tag: t.comment, color: c.textMuted, fontStyle: 'italic' },

  { tag: [t.keyword, t.moduleKeyword, t.controlKeyword], color: c.audio },
  { tag: [t.operatorKeyword, t.modifier, t.self, t.null], color: c.audio },

  { tag: [t.string, t.special(t.string), t.regexp], color: c.image },
  { tag: [t.escape, t.character], color: c.zip },

  { tag: [t.number, t.bool, t.atom], color: c.zip },

  { tag: [t.variableName, t.propertyName], color: c.textPrimary },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: c.code },
  { tag: [t.definition(t.variableName), t.definition(t.propertyName)], color: c.doc },

  { tag: [t.typeName, t.className, t.namespace], color: c.folder },
  { tag: [t.tagName, t.standard(t.tagName)], color: c.pdf },
  { tag: [t.attributeName], color: c.zip },
  { tag: [t.attributeValue], color: c.image },

  { tag: [t.operator, t.punctuation, t.separator, t.bracket], color: c.textSecondary },
  { tag: [t.meta, t.processingInstruction], color: c.config },
  { tag: t.invalid, color: c.video },

  // Markdown and other prose-ish grammars.
  { tag: t.heading, color: c.code, fontWeight: '600' },
  { tag: t.strong, color: c.textPrimary, fontWeight: '600' },
  { tag: t.emphasis, color: c.textPrimary, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: t.link, color: c.accent, textDecoration: 'underline' },
  { tag: t.monospace, color: c.image },
  { tag: t.quote, color: c.textSecondary, fontStyle: 'italic' },
  { tag: [t.inserted], color: c.image },
  { tag: [t.deleted], color: c.video },
  { tag: [t.changed], color: c.zip },
]);

/** The full visual bundle: chrome plus token colors. */
export const darkTheme: Extension = [editorTheme(dark, true), syntaxHighlighting(highlightStyle(dark))];
export const lightTheme: Extension = [editorTheme(light, false), syntaxHighlighting(highlightStyle(light))];
/** Kept for callers that predate light mode. */
export const appTheme: Extension = darkTheme;

/** The theme matching the OS appearance right now. */
export function systemTheme(): Extension {
  const prefersLight = typeof window !== 'undefined'
    && window.matchMedia?.('(prefers-color-scheme: light)').matches;
  return prefersLight ? lightTheme : darkTheme;
}
