import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  // The app's CSP allows no `data:` URLs, so fonts stay as files.
  build: { assetsInlineLimit: 0 },
  server: { port: 5173, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
});
