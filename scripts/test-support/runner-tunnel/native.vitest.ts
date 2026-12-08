import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: [
      "scripts/test-support/runner-tunnel/runner-service.native.test.ts",
    ],
    maxWorkers: 1,
    fileParallelism: false,
  },
});
