import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 5_000,
    setupFiles: ["../../scripts/test-support/isolated-git.mjs"],
  },
});
