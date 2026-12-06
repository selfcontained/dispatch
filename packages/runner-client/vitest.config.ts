import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { setupFiles: ["../../scripts/test-support/isolated-git.mjs"] },
});
