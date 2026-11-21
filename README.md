# Tauri + React + Typescript

This template should help get you started developing with Tauri, React and Typescript in Vite.

## Recommended IDE Setup

- [VS Code](https://code.visualstudio.com/) + [Tauri](https://marketplace.visualstudio.com/items?itemName=tauri-apps.tauri-vscode) + [rust-analyzer](https://marketplace.visualstudio.com/items?itemName=rust-lang.rust-analyzer)

## Running in a browser (Playwright / UI automation)

```sh
npm run dev:browser        # tauri dev + the backend's localhost HTTP bridge
# then point any browser or Playwright at http://localhost:1420
```

The native window is hidden; the browser tab drives the real Rust backend
(real files, all commands, live `fs-changed` / transfer events, image and
video previews). Debug builds only — see `src-tauri/src/browser_bridge.rs`
and `src/dev/tauriBrowserShim.ts`. Set `FILES_BROWSER_BRIDGE_SHOW_WINDOW=1`
to keep the native window visible, or `FILES_BROWSER_BRIDGE=<port>` to move
the bridge off port 1430. In dev, `window.__appStore` exposes the Zustand
store for scripted navigation.

The backend has one directory watcher, so drive one browser tab at a time.
Window-level calls (close, destroy) are no-ops in the browser, and native
drag & drop isn't available there.

If you edit `vite.config.ts`, run `npx tsc -p tsconfig.node.json`. Vite loads
the compiled `vite.config.js` (git-ignored) ahead of the `.ts` file.
