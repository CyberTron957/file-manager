/**
 * Focus rings only for people moving focus with the keyboard.
 *
 * WebKit's own `:focus-visible` guess turns rings on after almost any key —
 * arrows in the file list, Space for Quick Look, ⌘-shortcuts — and then
 * draws a blue box round whatever the app focuses next (a dialog's first
 * button, a header, the list). Here only Tab (and Shift-Tab) counts as
 * keyboard navigation; any pointer press switches the rings off again.
 *
 * `<html data-input="keyboard">` is what the CSS keys on (index.css,
 * "Focus rings").
 */
const root = document.documentElement;

function set(mode: 'pointer' | 'keyboard') {
  if (root.dataset.input !== mode) root.dataset.input = mode;
}

window.addEventListener('pointerdown', () => set('pointer'), true);
window.addEventListener('keydown', e => {
  if (e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.altKey) set('keyboard');
}, true);

set('pointer');

export {};
