import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Adapter/host integration coverage retains the server suite's time budget.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
