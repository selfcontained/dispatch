import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: [
      "scripts/test-support/runner-tunnel/runner-port.test.ts",
      "scripts/test-support/runner-tunnel/preview-proxy.test.ts",
    ],
    maxWorkers: 1,
    testTimeout: 30_000,
  },
});
