import { defineConfig } from "vite";

export default defineConfig({
  resolve: { conditions: ["development"] },
  publicDir: false,
  build: {
    outDir: "dist",
    emptyOutDir: false,
    target: "chrome116",
    lib: { entry: "src/content.ts", formats: ["iife"], name: "opensliContent", fileName: () => "content.js" },
  },
});
