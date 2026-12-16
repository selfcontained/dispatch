import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: [
      "scripts/test-support/preview-transport/preview-transport.native.test.ts",
    ],
    maxWorkers: 1,
    fileParallelism: false,
    testTimeout: 600_000,
  },
});
