import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, "**/*.native.test.ts"],
    testTimeout: 5_000,
    setupFiles: ["../../scripts/test-support/isolated-git.mjs"],
  },
});
