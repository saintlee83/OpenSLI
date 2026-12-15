import { defineConfig } from "vite";

// /v1/* goes to a local OpenSLI server (server/README.md), so the page and the API share an origin.
export default defineConfig({
  resolve: { conditions: ["development"] },
  server: {
    port: 5180,
    proxy: { "/v1": process.env.OPENSLI_SERVER ?? "http://127.0.0.1:8200" },
  },
});
