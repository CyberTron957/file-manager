/**
 * Marks the document when native window vibrancy sits behind the webview,
 * so glass.css can let it show through. Only the macOS app window is
 * transparent with a sidebar-material effect (see window.rs); in a plain
 * browser a transparent page would just be white, so the CSS keeps an
 * opaque backdrop there.
 *
 * Must be imported before the dev browser shim: at that point
 * `__TAURI_INTERNALS__` exists only when Tauri itself injected it.
 */
const inTauri = '__TAURI_INTERNALS__' in window;
const onMac = /Mac/.test(navigator.platform);
if (inTauri && onMac) document.documentElement.classList.add('native-glass');

export {};
