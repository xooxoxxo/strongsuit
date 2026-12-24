/// <reference types="vitest/config" />
import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  // css.test.ts reads the sheet's text; without this the tests get it empty.
  test: { css: { include: [/app\.css/] } },
  // The app's CSP allows no `data:` URLs, so fonts stay as files.
  build: { assetsInlineLimit: 0 },
  server: { port: 5173, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
});
