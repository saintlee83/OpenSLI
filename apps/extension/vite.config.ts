import { defineConfig } from "vite";

// The side panel page and the service worker. The content script is built on its own
// (vite.content.config.ts): it has to be one classic script with nothing to import.
export default defineConfig({
  resolve: { conditions: ["development"] },
  base: "./",
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "chrome116",
    rollupOptions: {
      input: { panel: "panel.html", background: "src/background.ts" },
      output: { entryFileNames: "[name].js", chunkFileNames: "chunks/[name]-[hash].js", assetFileNames: "assets/[name]-[hash][extname]" },
    },
  },
});
