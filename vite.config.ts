import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;
// @ts-expect-error process is a nodejs global
const bridgeEnv = process.env.FILES_BROWSER_BRIDGE;
const bridgePort = /^\d{2,5}$/.test(bridgeEnv ?? "") && bridgeEnv !== "1" ? bridgeEnv : "1430";

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [react()],

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
    // 4. browser mode: forward the shim's calls to the backend's dev HTTP
    //    bridge (src-tauri/src/browser_bridge.rs, started by `npm run dev:browser`)
    proxy: {
      "/__bridge": {
        target: `http://127.0.0.1:${bridgePort}`,
        changeOrigin: true,
        rewrite: (p: string) => p.replace(/^\/__bridge/, ""),
      },
    },
  },
}));
