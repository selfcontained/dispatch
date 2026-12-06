import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  define: {
    __DISPATCH_VERSION__: JSON.stringify("0.0.0-test"),
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    // Local worktrees and self-hosted CI share a machine. Bound worker count
    // and recycle vmThreads workers once RSS crosses 768 MB instead of paying
    // per-file jsdom/module startup across 200+ isolated forks.
    pool: "vmThreads",
    maxWorkers: 2,
    minWorkers: 1,
    fileParallelism: true,
    poolOptions: {
      vmThreads: {
        memoryLimit: "768MB",
      },
    },
    // Pre-bundle CJS packages that require() .mjs subpaths, which node:vm's
    // CJS loader rejects without optimization.
    deps: {
      optimizer: {
        web: {
          enabled: true,
          include: [
            "react-router",
            "react-router-dom",
            "recharts",
            "@reduxjs/toolkit",
          ],
        },
        ssr: {
          enabled: true,
          include: [
            "react-router",
            "react-router-dom",
            "recharts",
            "@reduxjs/toolkit",
          ],
        },
      },
    },
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "json-summary", "lcov"],
    },
  },
});
