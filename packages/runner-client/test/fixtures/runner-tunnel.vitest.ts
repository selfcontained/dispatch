import { defineConfig } from "vitest/config";

// Standalone Stage 0 entry: no application database or server startup.
// The same spec remains included by the ordinary test:native configuration.
export default defineConfig({
  test: {
    include: ["test/runner-tunnel.native.test.ts"],
    maxWorkers: 1,
    fileParallelism: false,
  },
});
