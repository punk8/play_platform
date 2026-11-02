import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
export default defineConfig({
  plugins: [react()],
  base: "/cashpot/",
  build: { outDir: "../../public/cashpot", emptyOutDir: true },
  server: {
    proxy: {
      "/api/alm/v1/local/vaults": {
        target: "http://127.0.0.1:8787",
        rewrite: (path) => path.replace(/^\/api\/alm/, ""),
      },
      "/api/alm/v1/pool-candidates": {
        target: "http://127.0.0.1:8787",
        rewrite: (path) => path.replace(/^\/api\/alm/, ""),
      },
    },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test-setup.ts"],
    restoreMocks: true,
  },
});
