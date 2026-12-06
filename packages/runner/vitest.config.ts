import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { configDefaults, defineConfig } from "vitest/config";

// Moved suites retain their isolated CLI history; never inspect the developer's rollouts.
const codexHome = mkdtempSync(path.join(os.tmpdir(), "runner-tests-codex-"));
process.on("exit", () => rmSync(codexHome, { recursive: true, force: true }));

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, "**/*.native.test.ts"],
    reporters: process.env.CI
      ? ["default", "../../scripts/test-support/slow-tests-reporter.mjs"]
      : ["default"],
    env: { CODEX_HOME: codexHome },
    setupFiles: [
      "../../scripts/test-support/isolated-git.mjs",
      "./test/setup-isolated-state.ts",
    ],
    // Adapter/host integration coverage retains the server suite's time budget.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
