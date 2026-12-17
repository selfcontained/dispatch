import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: [
      "scripts/test-support/runner-tunnel/runner-port.test.ts",
      "scripts/test-support/runner-tunnel/preview-proxy.test.ts",
    ],
    maxWorkers: 1,
    // Real /proc ownership scans: a cold scan beside fd-heavy processes takes
    // over a second, and a loaded CI lane stacks several.
    testTimeout: 30_000,
  },
});
