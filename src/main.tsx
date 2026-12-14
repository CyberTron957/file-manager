// Before the shim, which would otherwise fake __TAURI_INTERNALS__.
import './glass';
// Focus rings only after Tab — sets <html data-input>.
import './inputModality';
// Must run before anything touches @tauri-apps/api (no-op inside Tauri).
import './dev/tauriBrowserShim';
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { QuickLookWindow } from './QuickLookWindow';
import { startToolWindow, ToolWindow } from './ToolWindow';
import { ErrorBoundary } from './components/ErrorBoundary';
// After App (which pulls in index.css): the glass layer overrides it.
import './styles/glass.css';
// After glass: the compact layout tightens its sizes.
import './styles/density.css';
// Last: Settings' interface size, spacing and corners adjust either layout.
import './styles/layout.css';

/*
 * Right-clicks the app doesn't answer with its own menu get nothing — not
 * WebKit's page menu (Reload, Back, …). Text fields and selected text keep
 * the system's Cut/Copy/Paste/Look Up menu.
 */
document.addEventListener('contextmenu', e => {
  if (e.defaultPrevented) return;
  const t = e.target as Element | null;
  if (t?.closest?.('input, textarea, [contenteditable=""], [contenteditable="true"], .cm-content')) return;
  if (window.getSelection()?.toString()) return;
  e.preventDefault();
});

/** Set in a Quick Look window: the label of the file window it belongs to. */
const qlParent = new URLSearchParams(location.search).get('quicklook');
/** Set in a tool window, which shows one tool dialog at a time. */
const toolWin = new URLSearchParams(location.search).has('toolwin');
if (toolWin) startToolWindow();

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      {toolWin ? <ToolWindow /> : qlParent ? <QuickLookWindow parent={qlParent} /> : <App />}
    </ErrorBoundary>
  </React.StrictMode>
);
