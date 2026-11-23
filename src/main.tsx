// Before the shim, which would otherwise fake __TAURI_INTERNALS__.
import './glass';
// Must run before anything touches @tauri-apps/api (no-op inside Tauri).
import './dev/tauriBrowserShim';
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
// After App (which pulls in index.css): the glass layer overrides it.
import './styles/glass.css';
// After glass: the compact layout tightens its sizes.
import './styles/density.css';

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
